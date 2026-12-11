// Native SAIPEN regression oracle for T-493's headless queue-resume CAS defect.
//
// The measured subject is `src/zaicode/zaicodeContinueHost.ts` and nothing else.
// Its five runtime imports are replaced with faithful stubs because the SAIPEN
// execution sandbox carries no node_modules; each replacement is anchored by an
// exact-match count so a future edit to the import block fails loudly instead of
// silently measuring a different module. Node builtins only.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const test = require("node:test");

const SUBJECT = path.resolve(__dirname, "../src/zaicode/zaicodeContinueHost.ts");

// The production CAS set, reduced to the one command this host sends. Mirrors
// COMMANDS_REQUIRING_BASE_REVISION (shared/zcode-protocol-v4/command.ts).
const CAS_COMMANDS = new Set(["setAutoDrain"]);
let commandSequence = 0;

const STUBS = {
  handshake: "const ensureAgentV4ConnectionHandshake = async () => undefined;",
  factory: `const createCommandEnvelope = (input) => {
    if (CAS_COMMANDS.has(input.type) && input.baseRevision === undefined) {
      throw new Error(\`command \${input.type} 是 CAS 命令，必须携带 baseRevision\`);
    }
    return {
      commandId: \`cmd-\${++commandSequence}\`,
      clientId: "oracle-client",
      sessionId: input.sessionId,
      ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
      type: input.type,
      payload: input.payload,
      issuedAt: Date.now(),
    };
  };`,
  registry: `const pendingCommandRegistry = { record() {}, settle() {}, applyAck() {} };`,
  continueHandle: "const zaicodeProjectContinueHandle = () => null;",
  homeFeed: "const readZaicodeLocalServices = () => null;",
};

const REPLACEMENTS = [
  [/^import \{ ensureAgentV4ConnectionHandshake \} from "@\/v4\/agentV4ConnectionHandshake\.js";\r?$/m, STUBS.handshake],
  [/^import \{ createCommandEnvelope \} from "@\/v4\/commandFactory\.js";\r?$/m, STUBS.factory],
  [/^import \{ pendingCommandRegistry \} from "@\/v4\/pendingCommandRegistry\.js";\r?$/m, STUBS.registry],
  [/^import \{ zaicodeProjectContinueHandle,[^}]*\} from "\.\/zaicodeContinue\.js";\r?$/m, STUBS.continueHandle],
  [/^import \{ readZaicodeLocalServices \} from "\.\/home\/zaicodeHomeFeed\.js";\r?$/m, STUBS.homeFeed],
];

function loadSubject() {
  let source = readFileSync(SUBJECT, "utf8");
  for (const [pattern, stub] of REPLACEMENTS) {
    const found = [...source.matchAll(new RegExp(pattern.source, pattern.flags + "g"))];
    assert.equal(found.length, 1, "the measured import block moved: " + pattern.source);
    source = source.replace(pattern, stub);
  }
  const code =
    `const CAS_COMMANDS = new Set(["setAutoDrain"]); let commandSequence = 0;\n` +
    stripTypeScriptTypes(source, { mode: "strip" });
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const subjectModule = loadSubject();

const handleOf = async (over) => {
  const { createZaicodeContinueHandle } = await subjectModule;
  const sent = [];
  const statuses = over.statuses ?? ["accepted"];
  const revisionFor =
    typeof over.revisionAtDecision === "function" ? over.revisionAtDecision : () => over.revisionAtDecision ?? 0;
  let attempt = 0;
  const handle = createZaicodeContinueHandle({
    workspacePath: "V:/proj",
    taskService: {
      resumeTask: async () => ({ workspacePath: "V:/proj" }),
      createTask: async () => ({ taskId: "new" }),
      setTaskUnread: async () => undefined,
    },
    agentService: {
      helloConversationV4: async () => ({
        kind: "hello",
        connectionId: "conn-1",
        clientMode: "desktop-continuous",
        deliveryProfile: "continuous",
        serverTime: Date.now(),
        capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" },
        auth: {},
      }),
      initializeConversationV4: async () => undefined,
      sendConversationCommandV4: async (input) => {
        sent.push({
          type: input.envelope.type,
          ...(input.envelope.baseRevision !== undefined ? { baseRevision: input.envelope.baseRevision } : {}),
        });
        const status = statuses[Math.min(attempt, statuses.length - 1)];
        attempt += 1;
        return {
          status,
          commandId: input.envelope.commandId,
          ...(status === "stale" ? { revisionAtDecision: revisionFor(attempt) } : {}),
        };
      },
    },
  });
  return { handle, sent };
};

test("TEST-26: a headless queue resume sends setAutoDrain WITH a baseRevision", async () => {
  const { handle, sent } = await handleOf({ revisionAtDecision: 0 });
  await handle.resumeQueue("s-queue");
  assert.equal(sent.length, 1, "the command actually reached the host");
  assert.equal(sent[0].type, "setAutoDrain");
  assert.equal(
    typeof sent[0].baseRevision,
    "number",
    "a CAS command without baseRevision throws in the envelope factory and never leaves the window",
  );
});

test("TEST-26: a stale revision converges on the host's own revisionAtDecision", async () => {
  const { handle, sent } = await handleOf({ statuses: ["stale", "stale", "accepted"], revisionAtDecision: (n) => n * 7 });
  await handle.resumeQueue("s-queue");
  assert.deepEqual(
    sent.map((entry) => entry.baseRevision),
    [0, 7, 14],
    "each stale ack re-aims the next attempt at the revision the host reported",
  );
});

test("TEST-26: a host that only ever answers stale is bounded, not retried forever", async () => {
  const { handle, sent } = await handleOf({ statuses: ["stale"], revisionAtDecision: () => 5 });
  await assert.rejects(() => handle.resumeQueue("s-queue"), /stale/);
  assert.equal(sent.length, 3, "the retry loop is bounded at three attempts");
});

test("TEST-26: a refusal from the host is surfaced, never swallowed as success", async () => {
  const { handle } = await handleOf({ statuses: ["rejected"] });
  await assert.rejects(() => handle.resumeQueue("s-queue"), /rejected|reasonCode/);
});
