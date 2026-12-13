#!/usr/bin/env node
// T-532 deterministic packaged end-to-end acceptance: completed goal generation +
// no new human authorization => zero automatic execution for that generation.
//
//   node packages/desktop/scripts/verify-t532-terminal-goal-e2e.cjs [ZAICODE.exe] \
//     [--out DIR] [--receipt FILE]
//
// The scenario this gate proves (T-529, SRC-376 Wave 1/2), end to end on the
// packaged artifact:
//
//   1. a human `/goal cc all` creates durable goal generation A (active);
//   2. while A's model turn is still held open, an AUTOMATIC `/goal`
//      (`auto-goal:` command id, agent_runtime provenance) is admitted against
//      A and queued -- the admission ledger records binding A/active;
//   3. the turn is released, the deterministic SAIPEN board verifier settles A
//      complete with NO further model request;
//   4. the queued automatic goal is promoted (`sendQueuedNow`, the same path the
//      queue's own auto-drain uses) and must be refused at the durable boundary
//      with `guard.goalGenerationTerminal` -- generation A's row stays
//      byte-identical, the queue item stays queued, and ZERO new model requests
//      are dispatched for it;
//   5. a fresh human `/goal` still creates the next generation B.
//
// Determinism: the only reachable provider is a loopback OpenAI-SSE fixture this
// script owns. It holds the first request open until the script releases it, and
// answers every request with a fixed "ack" completion. No paid vendor credential
// exists in the run: the profile's provider config points only at the fixture.
//
// Never touches the operator's profile or the installed runtime: own throw-away
// profile, own data dir, own workspace, and it kills only the process tree it
// started (by PID). No focus stealing (quiet-electron.cjs).

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const positional = process.argv
  .slice(2)
  .filter((arg, index, all) => !arg.startsWith("--") && !all[index - 1]?.startsWith("--"));
const executablePath = path.resolve(
  positional[0] ?? path.resolve(__dirname, "../dist-accept-t532/win-unpacked/ZAICODE.exe"),
);
const runStamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = option("--out") ?? path.join(path.dirname(executablePath), "t532-terminal-goal-e2e");
const receiptPath =
  option("--receipt") ?? path.join(outDir, `t532-terminal-goal-e2e-${runStamp}.json`);

const workspaceRoot = path.resolve(__dirname, "../../..");
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Module scope so the failure-path cleanup can reach it after main() threw. */
let fixtureHandle = null;
/** The renderer's own bound V4 client id: the command facade refuses a foreign
 *  clientId, so the session-creating fallback caches the id it read. */
let boundClient = null;

/** The receipt under construction. A thrown gate still writes what it proved. */
let evidence = {};

const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync(
      path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore" },
    );
  } catch {
    // already gone
  }
}

// The fence's own compiled module, taken from the same build that produced the
// package. Requiring it (instead of re-implementing the rules here) is what
// makes these checks measure the shipped code rather than this file's copy of
// the spec. `bindToBundle` then proves that compiled code really is inside the
// artifact under test.
const BOOTSTRAP_DIST_FENCE = path.resolve(
  workspaceRoot,
  "apps/zcode-cli/packages/bootstrap/dist/zcode-protocol-v4/commands/goal-generation-fence.js",
);

function loadShippedFence() {
  const compiled = require(BOOTSTRAP_DIST_FENCE);
  assert.ok(
    typeof compiled.staleAutomaticGoalWriteReason === "function",
    "the compiled goal-generation fence exports staleAutomaticGoalWriteReason",
  );
  assert.ok(
    typeof compiled.overTerminalAuthorizationOf === "function",
    "the compiled goal-generation fence exports overTerminalAuthorizationOf",
  );
  assert.ok(
    typeof compiled.terminalReactivationRefusal === "function",
    "the compiled goal-generation fence exports terminalReactivationRefusal",
  );
  return compiled;
}

/** Literals the compiled fence module owns and nowhere else declares: the
 *  terminal-status set as written, the exported names, the four refusal strings,
 *  and a comment token only that module carries. */
const FENCE_LITERALS = [
  'new Set(["complete", "budget_limited"])',
  "goalGenerationBindingOf",
  "overTerminalAuthorizationOf",
  "terminalReactivationRefusal",
  "unclassifiedGoalWriteReason",
  "overTerminalHumanInputID",
  "readLatestHumanIngress",
  "resend the goal explicitly",
  "this automatic command was not decided against any goal generation",
  "was replaced: resend the goal explicitly",
  "without operator authorization: resend the goal explicitly",
  "TERMINAL_GOAL_STATUS",
  "row.time.created > best.time.created",
  ">= target.time.updated",
];

/** The subset that survives the bundle's own minification: exported names, the
 *  terminal statuses as string literals, and the refusal strings the operator
 *  reads. Whitespace-sensitive and renamed-internal spellings are deliberately
 *  excluded, because the bundle is a separate bundling pass. */
const BUNDLE_LITERALS = [
  '"complete"',
  '"budget_limited"',
  "goalGenerationBindingOf",
  "overTerminalAuthorizationOf",
  "terminalReactivationRefusal",
  "unclassifiedGoalWriteReason",
  "overTerminalHumanInputID",
  "readLatestHumanIngress",
  "resend the goal explicitly",
  "this automatic command was not decided against any goal generation",
  "was replaced: resend the goal explicitly",
  "without operator authorization: resend the goal explicitly",
  "the goal is ",
  "resume needs a new operator decision",
];

function bindToBundle(identity, compiledSourcePath) {
  // The per-module dist output and the packaged CLI bundle are separate bundling
  // passes, so a raw source slice is never byte-identical. Identity is proven by
  // the literals the fence module owns: a string only this module declares cannot
  // arrive in the single compiled CLI artifact by accident.
  const compiled = fs.readFileSync(compiledSourcePath, "latin1");
  const bundle = fs.readFileSync(identity.cliBundle, "latin1");
  const missingCompiled = FENCE_LITERALS.filter((literal) => !compiled.includes(literal));
  assert.deepEqual(
    missingCompiled,
    [],
    `the compiled fence module no longer owns its own literals: ${missingCompiled}`,
  );
  const missing = BUNDLE_LITERALS.filter((literal) => !bundle.includes(literal));
  assert.deepEqual(missing, [], `the packaged CLI bundle does not contain the compiled fence: ${missing}`);
  return {
    compiledLiterals: FENCE_LITERALS.length,
    bundleLiterals: BUNDLE_LITERALS.length,
    allPresentInBundle: missing.length === 0,
  };
}
function readIdentity() {
  const distRoot = path.dirname(executablePath);
  const metaPath = path.join(distRoot, "resources", "build-meta.json");
  const metadata = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;
  return {
    executable: executablePath,
    executableSha256: sha256File(executablePath),
    asar: path.join(distRoot, "resources", "app.asar"),
    asarSha256: sha256File(path.join(distRoot, "resources", "app.asar")),
    cliBundle: path.join(distRoot, "resources", "glm", "zcode.cjs"),
    cliBundleSha256: fs.existsSync(path.join(distRoot, "resources", "glm", "zcode.cjs"))
      ? sha256File(path.join(distRoot, "resources", "glm", "zcode.cjs"))
      : null,
    metadata,
  };
}

/**
 * The invariant is enforced in two places, and both must be in the package:
 * the CLI admission/promotion boundary (resources/glm/zcode.cjs) and the
 * renderer's Auto Goal tail gate (app.asar). A marker that lives only in the
 * source checkout proves nothing about what the operator runs.
 */
const CLI_MARKERS = [
  "guard.goalGenerationTerminal",
  "expectedTargetID",
  "overTerminalHumanInputID",
  "terminalReactivationRefusal",
  "the goal generation this automatic command targeted",
];
const RENDERER_MARKERS = [
  "armedOverTerminalGoal",
  "the goal is complete: this tail belongs to the settled goal",
];

function shippedMarkers(identity) {
  const cli = fs.readFileSync(identity.cliBundle, "latin1");
  const asar = fs.readFileSync(identity.asar, "latin1");
  return {
    cli: Object.fromEntries(CLI_MARKERS.map((marker) => [marker, cli.split(marker).length - 1 > 0])),
    renderer: Object.fromEntries(
      RENDERER_MARKERS.map((marker) => [marker, asar.split(marker).length - 1 > 0]),
    ),
  };
}

// ── the durable ledger of THIS run, real SQLite ──────────────────────────────
const { DatabaseSync } = require("node:sqlite");

function openProfileDb(profile) {
  const candidates = [
    path.join(profile, ".zaicode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zcode", "cli", "db", "db.sqlite"),
    path.join(profile, ".zaicode", "db", "db.sqlite"),
    path.join(profile, ".zcode", "db", "db.sqlite"),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  const walk = (dir, depth) => {
    if (depth > 5 || !fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full, depth + 1);
        if (found) return found;
      } else if (entry.name === "db.sqlite") {
        return full;
      }
    }
    return null;
  };
  return walk(profile, 0);
}

function readTables(dbPath, wanted) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare(`select name from sqlite_master where type='table'`)
      .all()
      .map((row) => row.name);
    const out = {};
    for (const table of wanted) {
      if (!tables.includes(table)) {
        out[table] = [];
        continue;
      }
      out[table] = db.prepare(`select * from ${table}`).all();
    }
    out.__tables = tables;
    return out;
  } finally {
    db.close();
  }
}

function goalRows(dbPath) {
  return readTables(dbPath, ["session_target"]).session_target;
}

// The durable row is SQLite-shaped (snake_case); the CLI's own camelCase shape is
// what the product writes, so both spellings identify the same generation.
function goalRowId(row) {
  return row.targetID ?? row.target_id ?? null;
}

function payloadJson(row) {
  try {
    return JSON.parse(row.payload ?? "{}");
  } catch {
    return {};
  }
}

/** The queued automatic command's durable row: found by its own command id. */
function queueRowByCommandId(dbPath, commandId) {
  const rows = readTables(dbPath, ["session_input"]).session_input;
  return rows.filter((row) => (row.payload ?? "").includes(commandId));
}

// ── the loopback provider fixture ───────────────────────────────────────────
// OpenAI chat-completions over SSE. Every request before `releaseGate` is held:
// a fresh session may generate its title before generation A starts its own model
// turn, and holding the entire pre-release set keeps A active while the stale
// automatic goal is admitted. After release, every response is the same fixed
// completion; the recorded request count remains the zero-dispatch baseline.
function startFixture() {
  const state = {
    requests: [],
    held: true,
    gate: null,
    release: () => {},
  };
  const armGate = () => {
    state.gate = new Promise((resolve) => {
      state.release = () => resolve();
    });
  };
  armGate();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.requests.push({
        url: req.url,
        at: Date.now(),
        bytes: body.length,
        tail: body.slice(-600),
      });
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "t532 fixture: only chat completions" } }));
        return;
      }
      // EVERY request is held until this script releases the gate: the first
      // request of a fresh session is the title generation, not generation A's
      // goal turn, so holding only request #1 let the real goal turn finish and
      // settle A complete before the stale command was even admitted.
      if (state.held) {
        await state.gate;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
      send({
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }],
      });
      send({
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        count: () => state.requests.length,
        requests: () => state.requests.slice(),
        releaseGate: () => {
          state.held = false;
          state.release();
        },
        close: () => server.close(),
      });
    });
  });
}

/** The supported import path the app itself reads; not a test-only backdoor. */
function writeProviderConfig(profile, fixture) {
  const configDir = path.join(profile, ".zaicode", "v2");
  fs.mkdirSync(configDir, { recursive: true });
  const config = {
    provider: {
      "t532-fixture": {
        id: "t532-fixture",
        name: "T-532 deterministic fixture",
        kind: "openai-compatible",
        apiFormat: "openai-chat-completions",
        apiKeyRequired: false,
        source: "custom",
        enabled: true,
        options: { baseURL: fixture.baseUrl, apiKey: "t532-fixture-key" },
        models: {
          "fixture-model": {
            id: "fixture-model",
            name: "T-532 fixture model",
            attachment: true,
            tool_call: true,
            limit: { context: 200000, output: 8192 },
            modalities: { input: ["text"], output: ["text"] },
            kinds: ["openai-compatible"],
            defaultKind: "openai-compatible",
          },
        },
      },
    },
  };
  const file = path.join(configDir, "config.json");
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

/**
 * A deterministic SAIPEN memory for the throw-away workspace: a clear board, an
 * idle state and one logged evidence event. With these, the runtime's own
 * SAIPEN goal verifier (`saipenGoalVerdict`) settles any `cc all` goal COMPLETE
 * without a model request -- which is exactly what makes generation A's
 * settlement deterministic and keeps the provider count meaningful.
 */
function writeSaipenMemory(workspace) {
  const memory = path.join(workspace, ".saipen");
  fs.mkdirSync(memory, { recursive: true });
  fs.writeFileSync(
    path.join(memory, "BOARD.md"),
    ["# Board", "", "## DONE", "", "- [x] T-0001 seed the disposable acceptance workspace", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(memory, "STATE.md"),
    ["---", "phase: idle", "next_action: none", "---", ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(memory, "LOG.md"),
    ["# Log", "", "- [E-0001] seeded the T-532 disposable acceptance workspace", ""].join("\n"),
  );
  return memory;
}

function profileEnv(profile, extra = {}) {
  const env = {
    ...process.env,
    ZCODE_DESKTOP_APPLICATION_NAME: `ZAICODE t532 ${path.basename(profile)}`,
    ZCODE_DESKTOP_HOME_DIR: profile,
    ZCODE_DESKTOP_USER_DATA_DIR: profile,
    ZCODE_DESKTOP_SESSION_DATA_DIR: path.join(profile, "session"),
    ZCODE_DATA_BASE_DIR: profile,
    ZCODE_HOME: path.join(profile, ".zcode"),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: path.join(profile, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(profile, "AppData", "Local"),
    ZCODE_ZAICODE_MODE: "1",
    ZAICODE_CUSTOMIZATION_DIR: path.join(profile, "customization"),
    ZAICODE_UPDATES: "off",
    ...extra,
  };
  delete env.TZ;
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.SAIMAIL_WORKSPACE;
  delete env.ZAICODE_INSTALL_ROOT;
  // The verdict must come from the seeded board files, not from this machine's
  // real SAIPEN home: a projection from the operator's own project would make
  // the settlement depend on live SAIPEN state.
  delete env.SAIPEN_HOME;
  for (const key of Object.keys(env)) {
    if (/^(CLAUDE|CODEX|ANTHROPIC|OPENAI|GEMINI|GOOGLE_API|AI_AGENT|ZCODE_ZAICODE_PREVIEW)/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

// ── driving the packaged renderer through the gated seam ────────────────────
/** The workspace path as the renderer's own workspace identity sees it: a local
 *  workspace's id IS its path (same fallback the products' saved-workflow launcher
 *  uses), so the command carries the disposable workspace and not the repo. */
async function workspaceIdOf(page, workspacePath) {
  const found = await page
    .evaluate(
      () =>
        window.__testActions?.workspaceOptions?.()?.find?.((option) => option.kind === "local")?.id ??
        null,
    )
    .catch(() => null);
  return found ?? workspacePath;
}

/**
 * Create the session through the production createSession command and immediately
 * submit the operator's `/goal` text on it, the same seam the composer drives.
 * Returns the ack, or null when the surface refused.
 */
async function boundClientId(page) {
  return await page.evaluate(() => {
    const key = "zcode-v4-client-id:v1";
    const stored = localStorage.getItem(key);
    if (!stored) throw new Error(`packaged renderer has no bound V4 client id in ${key}`);
    return stored;
  });
}

async function createSessionWithGoal(page, workspacePath, objective) {
  const workspaceId = await workspaceIdOf(page, workspacePath);
  const clientId = boundClient ?? (await boundClientId(page));
  boundClient = clientId;
  const create = await callSeam(page, workspacePath, {
    commandId: `create:${crypto.randomUUID()}`,
    clientId,
    sessionId: null,
    type: "createSession",
    payload: {
      workspaceId,
      config: {
        modelSelection: { providerId: "t532-fixture", modelId: "fixture-model" },
      },
    },
    issuedAt: Date.now(),
  });
  if (!["accepted", "duplicate"].includes(create.ack?.status) || !create.ack?.result?.sessionId) {
    return {
      seam: create.seam,
      createAck: create.ack ?? null,
      transportError: create.transportError ?? null,
    };
  }
  const sessionId = create.ack.result.sessionId;
  // sendGoalCommand.text carries the plain objective; the "/goal " prefix lives in
  // displayText (the composer's parse builds the same pair).
  const goal = await callSeam(page, workspacePath, {
    commandId: `human-goal:${crypto.randomUUID()}`,
    clientId,
    sessionId,
    type: "sendGoalCommand",
    payload: { text: objective, displayText: `/goal ${objective}` },
    issuedAt: Date.now(),
  });
  return {
    seam: goal.seam,
    sessionId,
    createAck: create.ack,
    goalAck: goal.ack ?? null,
    transportError: goal.transportError ?? null,
  };
}

async function callSeam(page, workspacePath, envelope) {
  return page.evaluate(
    async ({ workspacePath, envelope }) => {
      const actions = window.__testActions;
      if (!actions?.sendConversationCommandV4) {
        return { seam: false };
      }
      try {
        const ack = await actions.sendConversationCommandV4({ workspacePath, envelope });
        return { seam: true, ack };
      } catch (error) {
        return { seam: true, transportError: String(error?.stack ?? error).slice(0, 500) };
      }
    },
    { workspacePath, envelope },
  );
}

/** CAS commands (setAutoDrain / sendQueuedNow / deleteQueueItem) follow the
 *  pane's own bounded rule: a stale ack with `revisionAtDecision` is the only
 *  authoritative retry base; anything else is returned as-is. */
async function dispatchCas(page, workspacePath, sessionId, type, payload) {
  let baseRevision = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const result = await callSeam(page, workspacePath, {
      commandId: `cas-${type}-${crypto.randomUUID()}`,
      clientId: boundClient,
      sessionId,
      baseRevision,
      type,
      payload,
      issuedAt: Date.now(),
    });
    const ack = result.ack;
    if (ack?.status === "stale" && typeof ack.revisionAtDecision === "number") {
      baseRevision = ack.revisionAtDecision;
      continue;
    }
    return { ...result, attempts: attempt + 1 };
  }
  return { seam: true, exhausted: true };
}

async function waitFor(predicate, timeoutMs, label, intervalMs = 1_000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}`);
    }
    await sleep(intervalMs);
  }
}

/** The packaged app on its own disposable profile, driven over CDP. */
async function drivePackagedApp(profile, fixture, evidence, record, workspace) {
  const { _electron } = require("playwright-core");
  const { QUIET_LAUNCH_ARGS, installQuietWindows } = require(
    path.join(DESKTOP_ROOT, "scripts", "quiet-electron.cjs"),
  );
  const app = await _electron.launch({
    executablePath,
    args: [
      `--user-data-dir=${profile}`,
      `--open-workspace=${workspace}`,
      ...QUIET_LAUNCH_ARGS,
    ],
    env: profileEnv(profile),
    timeout: 120_000,
  });
  installQuietWindows(app);
  const pid = app.process().pid;
  const handle = { app, pid };
  try {
    const userData = await app.evaluate(({ app: electronApp }) => electronApp.getPath("userData"));
    record("profile", { profile, userData, pid });
    assert.equal(
      path.resolve(userData),
      path.resolve(profile),
      "the packaged app runs on its own disposable profile",
    );

    // The renderer window, found the way the other packaged gates find it.
    const deadline = Date.now() + 120_000;
    let page = null;
    while (Date.now() < deadline && !page) {
      for (const candidate of app.windows()) {
        try {
          const bridged = await candidate.evaluate(
            () =>
              typeof window.zcode?.reportHostRetryFailure === "function" &&
              Boolean(window.__testActions?.sendConversationCommandV4),
          );
          if (bridged) {
            page = candidate;
            break;
          }
        } catch {
          // still navigating
        }
      }
      if (!page) await sleep(500);
    }
    record("renderer", { url: page?.url() ?? null, bridged: Boolean(page) });
    assert.ok(page, "the packaged renderer exposes the gated E2E command seam");
    evidence.checks.e2eSeamRegistered = true;

    // Open a session on the throw-away workspace so the CLI runtime has a real
    // durable session and its own SQLite ledger.
    const composerSelectors = [
      '[data-testid="v4-new-session"]',
      '[data-testid="v4-session-new"]',
      '[data-testid="v4-new-task"]',
      'button:has-text("New session")',
      'button:has-text("New chat")',
      'button:has-text("New task")',
      '[data-testid^="v4-session-item"]',
    ];
    for (const selector of composerSelectors) {
      const target = page.locator(selector).first();
      if ((await target.count()) === 0) continue;
      try {
        await target.click({ timeout: 5_000 });
        await sleep(2_500);
      } catch {
        continue;
      }
      if ((await page.locator('[data-testid="v4-composer"]').count()) > 0) break;
    }
    const composerDeadline = Date.now() + 180_000;
    while (
      (await page.locator('[data-testid="v4-composer"]').count().catch(() => 0)) === 0 &&
      Date.now() < composerDeadline
    ) {
      await sleep(1_000);
    }

    async function submitComposer(text) {
      for (const selector of [
        '[data-testid="v4-composer-input"]',
        '[data-testid="v4-composer"] textarea',
        '[data-testid="v4-composer"] [contenteditable="true"]',
      ]) {
        const editable = page.locator(selector).first();
        if ((await editable.count().catch(() => 0)) === 0) continue;
        try {
          await editable.fill(text, { timeout: 20_000 });
          const send = page.locator('[data-testid="v4-composer-send"]').first();
          if ((await send.count().catch(() => 0)) > 0) {
            await send.click({ timeout: 20_000 });
          } else {
            await page.keyboard.press("Enter");
          }
          return selector;
        } catch {
          continue;
        }
      }
      return null;
    }

    return { handle, page, submitComposer };
  } catch (error) {
    await shutdown(handle);
    throw error;
  }
}

async function shutdown(handle) {
  if (!handle) return;
  try {
    await handle.app.close();
  } catch {
    // fall through to the PID kill
  }
  killTree(handle.pid);
  await sleep(2_000);
}

/** The unit suite's own cases, re-run against the compiled module that shipped.
 *  A stale marker then cannot hide a regression in the fence itself. */
function compiledFenceControls(fence) {
  const terminal = {
    targetID: "gen-a",
    status: "complete",
    time: { updated: "2026-11-13T00:00:00.000Z" },
  };
  const stale = { goalGenerationId: "gen-a", goalGenerationStatus: "active" };
  const settledRefusal = fence.staleAutomaticGoalWriteReason(stale, terminal);
  assert.equal(
    settledRefusal,
    "the goal generation this automatic command targeted is complete: resend the goal explicitly",
  );
  const replacedRefusal = fence.staleAutomaticGoalWriteReason(stale, { targetID: "gen-b", status: "active" });
  assert.equal(
    replacedRefusal,
    "the goal generation this automatic command targeted (gen-a) was replaced: resend the goal explicitly",
  );
  const unboundRefusal = fence.staleAutomaticGoalWriteReason(undefined, terminal);
  assert.equal(
    unboundRefusal,
    "this automatic command was not decided against any goal generation: resend the goal explicitly",
  );
  assert.equal(fence.staleAutomaticGoalWriteReason({ humanAuthored: true }, terminal), null);
  const reactivation = fence.terminalReactivationRefusal(terminal, {
    time: { created: "2026-11-12T00:00:00.000Z" },
  });
  assert.equal(reactivation, "the goal is complete: resume needs a new operator decision");
  assert.equal(
    fence.terminalReactivationRefusal(terminal, { time: { created: "2026-11-13T12:00:00.000Z" } }),
    null,
  );
  return { settledRefusal, replacedRefusal, unboundRefusal, reactivation };
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  assert.ok(fs.existsSync(executablePath), `packaged executable exists: ${executablePath}`);
  fs.mkdirSync(outDir, { recursive: true });
  evidence.failed = false;
  evidence.error = null;

  const identity = readIdentity();
  const markers = shippedMarkers(identity);
  const fence = loadShippedFence();
  const bound = bindToBundle(identity, BOOTSTRAP_DIST_FENCE);
  const controls = compiledFenceControls(fence);
  const compiledFence = { module: BOOTSTRAP_DIST_FENCE, bound, controls };
  evidence = {
    ...evidence,
    schema: "zaicode-t532-terminal-goal-e2e/2",
    startedAt: new Date().toISOString(),
    identity,
    markers,
    compiledFence,
    checks: {},
    steps: [],
    lanes: { laneA: "IN_PROGRESS", laneB: "IN_PROGRESS", laneC: "BLOCKED" },
    notExecuted: {
      laneC:
        "real OS focus change, minimize/restore and background throttling need a separate authorized Windows desktop; a profile-only run cannot prove them",
    },
  };
  const record = (name, observation) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...observation });
  };

  // ── Lane A: the invariant's code is in the artifact, not merely in the source tree.
  for (const [marker, present] of Object.entries(markers.cli)) {
    evidence.checks[`cliCarries:${marker}`] = present;
    assert.equal(present, true, `the packaged CLI must carry the T-529 fence marker: ${marker}`);
  }
  for (const [marker, present] of Object.entries(markers.renderer)) {
    evidence.checks[`rendererCarries:${marker}`] = present;
    assert.equal(present, true, `the packaged renderer must carry the T-524 tail marker: ${marker}`);
  }
  record("shipped-fence-markers", markers);
  evidence.lanes.laneA = "PASS";

  // ── Lane B: the real stale-generation scenario on the packaged app.
  const tempBase = os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tempBase, "zaicode-t532-"));
  fs.writeFileSync(
    path.join(profile, "zaicode-engines.json"),
    JSON.stringify({ keepWindowsRolling: false }),
  );
  const disposableWorkspace = path.join(profile, "workspace");
  fs.mkdirSync(disposableWorkspace, { recursive: true });
  fs.writeFileSync(path.join(disposableWorkspace, "README.md"), "T-532 disposable workspace\n");
  const saipenMemory = writeSaipenMemory(disposableWorkspace);
  evidence.profile = profile;
  evidence.saipenMemory = saipenMemory;

  const fixture = await startFixture();
  fixtureHandle = fixture;
  const configFile = writeProviderConfig(profile, fixture);
  evidence.fixture = { baseUrl: fixture.baseUrl, configFile };
  record("local-fixture", evidence.fixture);

  let handle = null;
  let fixtureClosed = false;
  const closeFixture = () => {
    if (!fixtureClosed) {
      fixtureClosed = true;
      fixture.close();
    }
  };

  const OBJECTIVE = "cc all";
  let autoGoalCommandId = null;
  let requestCountBeforeRelease = 0;
  let targetABefore = null;
  let queueRowBefore = null;

  try {
    const driven = await drivePackagedApp(profile, fixture, evidence, record, disposableWorkspace);
    handle = driven.handle;
    const page = driven.page;

    // 1. The human creates generation A. The composer is the operator's own
    //    surface; when the packaged window never reaches it (e.g. an account
    //    gate), the SAME production command surface is used instead: the
    //    renderer's own `__testActions` seam sends the operator's `/goal` text
    //    through the real v4 command service, so the decision under test still
    //    comes from production code, not from this driver.
    let submitted = await driven.submitComposer(`/goal ${OBJECTIVE}`);
    const viaComposer = Boolean(submitted);
    if (!viaComposer) {
      submitted = await createSessionWithGoal(page, disposableWorkspace, OBJECTIVE);
      assert.ok(
        submitted?.seam,
        `the E2E command seam stayed wired: ${JSON.stringify(submitted).slice(0, 400)}`,
      );
      assert.ok(
        !submitted.transportError,
        `the human goal reached the CLI: ${submitted.transportError}`,
      );
      assert.ok(
        ["accepted", "duplicate"].includes(submitted.goalAck?.status),
        `the human /goal was admitted: ${JSON.stringify(submitted).slice(0, 500)}`,
      );
    }
    record("human-goal-submitted", { viaComposer });
    evidence.checks.humanGoalSubmitted = true;

    // 2. Generation A's model activity reaches the fixture and remains held open.
    //    A fresh session may issue an independent title request first, so the
    //    fixture holds the complete pre-release set rather than assuming request
    //    #1 belongs to the goal turn.
    await waitFor(() => fixture.count() >= 1, 180_000, "the goal turn reached the loopback fixture");
    requestCountBeforeRelease = fixture.count();
    record("goal-turn-held", {
      requests: requestCountBeforeRelease,
      // Diagnostic only: the pre-release requests are frozen together. A fresh
      // session may generate its title before generation A's goal turn; recording
      // both identifies them and preserves the exact zero-dispatch baseline.
      seen: fixture.requests().map((entry) => ({ url: entry.url, bytes: entry.bytes, tail: entry.tail.slice(0, 400) })),
    });

    // 3. The durable generation A row, read while it is still active.
    const dbPath = await waitFor(() => openProfileDb(profile), 150_000, "the durable ledger");
    const activeGoal = await waitFor(
      () => goalRows(dbPath).find((row) => JSON.stringify(row).includes(OBJECTIVE)) ?? null,
      60_000,
      "durable goal generation A",
    );
    assert.ok(activeGoal, "goal generation A is durable in session_target");
    evidence.goalGenerationA = activeGoal;
    evidence.checks.goalGenerationACreated = true;

    // 4. The session id the goal belongs to (the same one the automatic command
    //    targets). The seam path already knows it; otherwise it comes from the ledger.
    const sessionId = submitted?.sessionId ??
      (await waitFor(async () => {
        const { session } = readTables(dbPath, ["session"]);
        return session.at(-1)?.id ?? null;
      }, 30_000, "the durable session id"));
    record("session", { sessionId });

    // 5. The AUTOMATIC goal is admitted against the still-active generation A.
    //    The `auto-goal:` command id and the agent_runtime provenance are what
    //    the product's own Auto Goal tail sends; admission -- not this script --
    //    decides what the command is allowed to claim.
    autoGoalCommandId = `auto-goal:t532-e2e-${crypto.randomUUID()}`;
    const admission = await callSeam(page, disposableWorkspace, {
      commandId: autoGoalCommandId,
      clientId: boundClient,
      sessionId,
      type: "sendGoalCommand",
      payload: {
        text: OBJECTIVE,
        displayText: `/goal ${OBJECTIVE}`,
        inputProvenance: { origin: "agent_runtime", source: "goal_autocontinuation" },
      },
      issuedAt: Date.now(),
    });
    record("automatic-goal-admission", admission);
    assert.equal(admission.seam, true, "the E2E command seam is wired to the production service");
    assert.ok(
      !admission.transportError,
      `the automatic goal admission reached the CLI: ${admission.transportError}`,
    );
    assert.ok(
      ["accepted", "duplicate"].includes(admission.ack?.status),
      `the automatic goal was admitted into the queue: ${JSON.stringify(admission.ack)}`,
    );
    evidence.checks.autoGoalAdmittedWhileBusy = true;

    // 6. The queue auto-drain must be armed so the queued item is promoted by the
    //    same production path the Auto Goal tail relies on.
    const drain = await dispatchCas(page, disposableWorkspace, sessionId, "setAutoDrain", {
      autoDrain: true,
    });
    record("auto-drain-armed", drain);

    // 7. The queued item's durable binding: admitted against A while A was active.
    queueRowBefore = await waitFor(
      () => queueRowByCommandId(dbPath, autoGoalCommandId).at(0) ?? null,
      60_000,
      "the queued automatic goal row",
    );
    const admittedIntent = payloadJson(queueRowBefore).conversationInputIntent ??
      payloadJson(queueRowBefore).intent ?? {};
    evidence.queueBinding = {
      rowId: queueRowBefore.id,
      status: queueRowBefore.status,
      goalGenerationId: admittedIntent?.provenance?.goalGenerationId ?? null,
      goalGenerationStatus: admittedIntent?.provenance?.goalGenerationStatus ?? null,
      origin: admittedIntent?.provenance?.origin ?? null,
    };
    assert.equal(
      evidence.queueBinding.goalGenerationId,
      goalRowId(activeGoal),
      "the queued automatic command is bound to generation A",
    );
    assert.equal(
      evidence.queueBinding.goalGenerationStatus,
      "active",
      "the binding was recorded while generation A was still active",
    );
    assert.equal(evidence.queueBinding.origin, "agent_runtime", "the command is classified automatic");
    evidence.checks.autoGoalBoundToActiveGeneration = true;

    // 8. Release the held pre-release requests. The deterministic SAIPEN verifier
    //    settles A complete with only those two responses, and nothing further.
    fixture.releaseGate();
    await waitFor(
      () => goalRows(dbPath).find((row) => goalRowId(row) === goalRowId(activeGoal))?.status === "complete",
      180_000,
      "generation A settles complete",
    );
    evidence.checks.generationASettledComplete = true;

    // Immutable baseline: the settled row, captured AFTER the terminal
    // transition. The stale promotion must leave this exact row untouched.
    targetABefore = goalRows(dbPath).find(
      (row) => goalRowId(row) === goalRowId(activeGoal),
    );
    assert.equal(targetABefore.status, "complete", "the baseline is the settled generation");

    // 9. The queued automatic goal is promoted and must be refused at the
    //    durable boundary. The auto-drain fires first; the explicit
    //    `sendQueuedNow` (the same promotion command) then returns the refusal
    //    ACK to this driver directly.
    evidence.promotionAttempts = [];
    const promotion = await waitFor(async () => {
      const attempt = await dispatchCas(page, disposableWorkspace, sessionId, "sendQueuedNow", {
        queueItemId: evidence.queueBinding.rowId,
        // Promoting while the queue holds other work needs the same disposition
        // the pane sends; keeping the queue is what exposes the refusal to THIS
        // promotion instead of a held-queue requirement.
        heldQueueDisposition: "keepQueueAndSend",
      });
      const ack = attempt.ack;
      evidence.promotionAttempts.push({
        at: new Date().toISOString(),
        attempts: attempt.attempts,
        exhausted: attempt.exhausted ?? false,
        transportError: attempt.transportError ?? null,
        ack: ack ?? null,
      });
      if (ack?.status === "failed" && ack?.reasonCode === "guard.goalGenerationTerminal") return attempt;
      // The auto-drain may hold the reservation mid-promotion; retry the same
      // bounded way the pane does, and keep every observation for the receipt.
      await sleep(3_000);
      return null;
    }, 120_000, "the stale promotion refusal").catch((error) => ({ error: String(error) }));
    evidence.promotionOutcome = promotion;
    if (promotion.error) {
      // A failed run still owes the diagnosis: the ACKs the promotion actually
      // returned are the difference between "the fence never answered" and
      // "the fence answered and this driver missed it".
      throw new Error(
        `the stale promotion returned no refusal ACK; attempts=${JSON.stringify(
          (evidence.promotionAttempts ?? []).map((a) => a.ack ?? a.transportError ?? a.exhausted),
        ).slice(0, 1_200)}`,
      );
    }
    const refusalAck = promotion.ack;
    assert.ok(
      refusalAck,
      `the stale promotion returned a refusal ACK: ${JSON.stringify(promotion).slice(0, 600)}`,
    );
    assert.equal(refusalAck.status, "failed", `the refusal ACK status: ${refusalAck.status}`);
    assert.equal(
      refusalAck.reasonCode,
      "guard.goalGenerationTerminal",
      `the refusal ACK reasonCode: ${refusalAck.reasonCode}`,
    );
    assert.match(
      String(refusalAck.message ?? ""),
      /the goal generation this automatic command targeted is complete/,
      `the refusal message names the settled generation: ${refusalAck.message}`,
    );
    evidence.refusalAck = refusalAck;
    evidence.checks.stalePromotionRefused = true;

    // 10. Zero provider dispatch for the refused command: the count may not move
    //     beyond the pre-release end of the fixture, which included the title and
    //     A's turn, and after settlement no request may be made at all.
    const requestsAfterRefusal = fixture.count();
    assert.ok(
      requestCountBeforeRelease >= 1,
      "generation A occupied the fixture before it settled",
    );
    evidence.fixtureRequests = { afterGoalTurn: requestCountBeforeRelease, afterRefusal: requestsAfterRefusal };
    assert.equal(
      requestsAfterRefusal,
      requestCountBeforeRelease,
      "no model request may be dispatched for the refused stale command",
    );
    evidence.checks.zeroProviderDispatchForRefusal = true;

    // 11. The durable generation A row is byte-identical, and the queue item
    //     stayed queued (reservation rolled back, nothing promoted).
    const targetAfter = goalRows(dbPath).find((row) => goalRowId(row) === goalRowId(activeGoal));
    assert.deepEqual(targetAfter, targetABefore, "generation A's durable row is untouched");
    evidence.checks.durableRowImmutable = true;
    const queueRowAfter = queueRowByCommandId(dbPath, autoGoalCommandId).at(0);
    assert.ok(queueRowAfter, "the refused queue item still exists");
    assert.equal(
      queueRowAfter.promoted_sequence ?? null,
      null,
      "the refused item was never promoted",
    );
    evidence.checks.refusedItemStillQueued = true;

    // 12. A fresh HUMAN goal still creates the next generation. Same route as
    //     generation A: the composer when the window exposes it, otherwise the
    //     production seam on the SAME session (the operator's own surface).
    let humanB = null;
    if (viaComposer) {
      humanB = await driven.submitComposer("/goal close the t532 human control ticket");
    }
    if (!humanB) {
      const control = await callSeam(page, disposableWorkspace, {
        commandId: `human-goal-b:${crypto.randomUUID()}`,
        clientId: boundClient,
        sessionId,
        type: "sendGoalCommand",
        payload: {
          text: "close the t532 human control ticket",
          displayText: "/goal close the t532 human control ticket",
          // The refused automatic item is still queued, so the session's input
          // routing is "choice". The operator's own goal keeps the queue, the
          // same disposition the desktop composer sends.
          heldQueueDisposition: "keepQueueAndSend",
        },
        issuedAt: Date.now(),
      });
      assert.ok(
        control.seam,
        `the E2E command seam stayed wired: ${JSON.stringify(control).slice(0, 400)}`,
      );
      assert.ok(
        !control.transportError,
        `the human control goal reached the CLI: ${control.transportError}`,
      );
      assert.ok(
        ["accepted", "duplicate"].includes(control.ack?.status),
        `the human control /goal was admitted: ${JSON.stringify(control).slice(0, 500)}`,
      );
      humanB = control.ack;
    }
    record("human-generation-b", { viaComposer: Boolean(viaComposer), ack: humanB });
    const generationB = await waitFor(
      () =>
        goalRows(dbPath).find(
          (row) =>
            goalRowId(row) !== goalRowId(activeGoal) &&
            JSON.stringify(row).includes("t532 human control"),
        ) ?? null,
      90_000,
      "generation B",
    );
    assert.ok(generationB, "a fresh human /goal creates the next goal generation");
    evidence.goalGenerationB = generationB;
    evidence.checks.humanCreatesNextGeneration = true;

    evidence.lanes.laneB = "PASS";
    evidence.verdict = {
      laneA: "PASS",
      laneB: "PASS",
      laneC: "BLOCKED",
      paidCredentialUsed: false,
    };
  } finally {
    await shutdown(handle);
    closeFixture();
  }

  evidence.finishedAt = new Date().toISOString();
  evidence.passed = Object.entries(evidence.checks).every(([, value]) => value === true);
  fs.writeFileSync(receiptPath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(`[t532] receipt: ${receiptPath}`);
  console.log(`[t532] checks=${JSON.stringify(evidence.checks)}`);
  if (!evidence.passed) process.exitCode = 1;
}

main().catch((error) => {
  fixtureHandle?.close();
  // A failed run still owes its evidence: what the gate proved before it broke
  // is what the ticket is judged on, so the receipt is written on failure too.
  try {
    fs.mkdirSync(outDir, { recursive: true });
    const failed = evidence
      ? { ...evidence, failed: true, error: String(error?.stack ?? error) }
      : { failed: true, error: String(error?.stack ?? error) };
    fs.writeFileSync(receiptPath, `${JSON.stringify(failed, null, 2)}\n`);
    console.log(`[t532] receipt (failed): ${receiptPath}`);
  } catch {
    // the receipt directory itself was unreachable; the log line is the record
  }
  console.error(`[t532] FAILED: ${error?.stack ?? error}`);
  process.exitCode = 1;
});
