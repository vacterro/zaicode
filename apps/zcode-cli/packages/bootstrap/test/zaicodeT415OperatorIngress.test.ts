// T-415: the operator ingress acceptance suite.
//
// The operator's own `cc` and a model's `cc` are the same bytes. What tells
// them apart is the origin: SAIPEN grants operator authority only for a host
// ingress envelope the authority broker sealed for THIS session. These tests
// drive the product's own code (the envelope builder, the launch carrier, the
// refusal classification) and then let the REAL engine answer.
//
// The positive case runs against the installed SAIPEN engine through a
// test-only fixture with a disposable native host identity. It is skipped
// when no SAIPEN installation is present.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OPERATOR_INGRESS_HOST_ID,
  attemptOperatorIngress,
  buildOperatorIngressEnvelope,
  buildOperatorIngressEvent,
  isOperatorIngressSubmission,
  operatorIngressDigest,
  operatorIngressStateForCode,
  resolveOperatorIngressHook,
} from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import { buildSaipenContinueChildEnv } from "../src/zcode-protocol-v4/commands/continue-carrier.js";
import { runOperatorIngressHookProcess } from "../src/zcode-protocol-v4/commands/operator-ingress-process.js";
import { saipenRefusalCode } from "../src/zcode-protocol-v4/commands/continue-diagnostics.js";
import { admittedInputProvenance } from "../src/zcode-protocol-v4/commands/input-intent.js";
import {
  ZAICODE_OPERATOR_INGRESS_STATES,
  zaicodeOperatorIngressStateForReasonCode,
} from "@zcode/shared/zaicode-operator-ingress";
import {
  isRecognizedContinueCommand,
  RECOGNIZED_CONTINUE_TOKENS,
} from "@zcode/shared/zcode-protocol-v4";
import { normalizeOperatorTaskText } from "@zcode/shared";
import { operatorTaskCarrierPath } from "../src/zcode-protocol-v4/commands/operator-task-carrier.js";
import type { SaipenContinueAnswer } from "../src/zcode-protocol-v4/commands/continue-owner.js";

const FIXTURE = fileURLToPath(new URL("./saipen-operator-ingress-fixture.py", import.meta.url));

function resolveSaipenHome(): string | null {
  const declared = process.env.SAIPEN_HOME?.trim();
  if (declared && existsSync(path.join(declared, "tools", "saipen_engine"))) return declared;
  let dir = path.resolve(fileURLToPath(new URL(".", import.meta.url)));
  for (let depth = 0; depth < 10; depth += 1) {
    const state = path.join(dir, ".saipen", "STATE.md");
    if (existsSync(state)) {
      const match = readFileSync(state, "utf8").match(/^saipen_home:\s*"?([^"\n]+)"?\s*$/m);
      if (match?.[1]?.trim()) return match[1].trim().replace(/\\/g, "/");
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const SAIPEN_HOME = resolveSaipenHome();
const SKIP = SAIPEN_HOME ? false : "no SAIPEN installation (SAIPEN_HOME) for the engine cases";

test("T-415: hook lookup uses the real user home after a ZAICODE restart", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "zaicode-ingress-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, "user");
  const isolatedHome = path.join(root, "isolated");
  const hook = path.join(userHome, ".zcode", "hooks", "saipen-guard.py");
  mkdirSync(path.dirname(hook), { recursive: true });
  mkdirSync(isolatedHome);
  writeFileSync(hook, "# installed hook\n", "utf8");

  assert.equal(
    resolveOperatorIngressHook({ ZAICODE_HOME: isolatedHome, USERPROFILE: userHome, HOME: "" }),
    hook,
  );
  assert.equal(
    resolveOperatorIngressHook({ ZAICODE_HOME: isolatedHome, USERPROFILE: userHome, HOME: isolatedHome }),
    hook,
  );
  assert.equal(
    resolveOperatorIngressHook({
      SAIPEN_INGRESS_HOOK: path.join(root, "stale-hook.py"),
      ZAICODE_HOME: isolatedHome,
      USERPROFILE: userHome,
      HOME: "",
    }),
    hook,
  );
});

function makeProject(): string {
  const root = mkdtempSync(path.join(tmpdir(), "zaicode-t415-"));
  const memory = path.join(root, ".saipen");
  mkdirSync(path.join(memory, "intake"), { recursive: true });
  writeFileSync(
    path.join(memory, "IDENTITY.md"),
    "---\nproject_lineage: lineage-0123456789abcdef0123456789abcdef\n---\n",
    "utf8",
  );
  writeFileSync(
    path.join(memory, "STATE.md"),
    '---\nphase: BUILD\ntask: T-1\nnext_action: "PHASE BUILD T-1"\nblocker: none\n' +
      "transition_from: SCOUT\nsaipen_version: 8\nschema_version: 3\nlast_event: 4\n" +
      "style_contract: ded-069a4c52\nagent: saipen-cli\nmode: full\n" +
      'updated: "2026-10-17T00:00:00Z"\nexecution_intent: goal\ngoal_waves: 3\n' +
      "goal_tickets: 22\ncontinuation_authority: operator_required\nauthority_source: E-4\n" +
      "authority_until: budget\nsafety_valve_mode: hard_wait\n---\n",
    "utf8",
  );
  writeFileSync(
    path.join(memory, "BOARD.md"),
    "## DOING\n- [/] T-1 [P2] active task | verify: test verify | owner: saipen-cli | claim_time: 2026-10-17T00:00:00Z\n" +
      "## TODO\n## BLOCKED\n## DONE\n",
    "utf8",
  );
  writeFileSync(path.join(memory, "LOG.md"), "# Log\n", "utf8");
  writeFileSync(
    path.join(memory, "intake", "index.json"),
    JSON.stringify({ schema_version: 1, next_id: 1, active: {}, tombstones: {} }),
    "utf8",
  );
  return root;
}

interface EngineAnswer {
  admit: { ok?: boolean; code?: string | null; detail?: string | null };
  provenance: {
    witness?: string;
    code?: string;
    detail?: string;
    canonical_next_command?: string | null;
    operator_text_reachable?: boolean;
  };
  authority: { witness?: string; user_explicit?: boolean; preempt_active_work?: boolean; reset_bounded_authority?: boolean };
  fresh: { witness?: string } | null;
  engine_digest: string;
}

function askEngine(input: {
  root: string;
  session: string;
  text: string;
  envelope: Record<string, unknown>;
  env: Record<string, string>;
  origin: "real" | "forged" | "none";
  action?: "continue" | "start";
  deliveringSession?: string;
}): EngineAnswer {
  const payload = {
    saipen_home: SAIPEN_HOME,
    root: input.root,
    session: input.session,
    text: input.text,
    action: input.action ?? "continue",
    envelope: input.envelope,
    env: input.env,
    origin: input.origin,
  };
  const run = spawnSync("python", [FIXTURE], {
    windowsHide: true,
    input: JSON.stringify(payload),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(run.status, 0, `the engine fixture failed: ${run.stderr}`);
  return JSON.parse(run.stdout) as EngineAnswer;
}

test("T-415: the envelope carries the operator's bytes as SAIPEN digests them", () => {
  const envelope = buildOperatorIngressEnvelope({
    text: "  cc\r\n",
    messageId: "m-1",
    sessionId: "session-A",
  });
  assert.equal(envelope.request_text, "cc");
  assert.equal(envelope.request_digest, operatorIngressDigest("cc"));
  assert.equal(envelope.session_id, "session-A");
  assert.equal(envelope.message_id, "m-1");
});

test("T-774: the hook child is told to decode its UTF-8 stdin payload as UTF-8", async () => {
  // Python decodes `sys.stdin` with the process locale. On a non-UTF-8 Windows
  // code page the operator's own Cyrillic bytes arrived mojibake'd, the hook's
  // request_digest check failed, and a valid prompt was refused as
  // INGRESS_TASK_MISMATCH. The product owns its child's contract: it writes
  // UTF-8, so it must say so.
  const outcome = await runOperatorIngressHookProcess(
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify({ utf8: process.env.PYTHONUTF8, io: process.env.PYTHONIOENCODING, payload: JSON.parse(require('node:fs').readFileSync(0, 'utf8')).text }))"] ,
    JSON.stringify({ text: "Продолжи •" }),
    process.cwd(),
    { ...process.env, PYTHONUTF8: undefined, PYTHONIOENCODING: undefined },
    20_000,
  );
  assert.equal(outcome.error, null, outcome.error ?? "");
  const seen = JSON.parse(outcome.stdout) as { utf8?: string; io?: string; payload?: string };
  assert.equal(seen.utf8, "1");
  assert.equal(seen.io, "utf-8");
  assert.equal(seen.payload, "Продолжи •");
});

test("T-415: the event names the host and carries the envelope", () => {
  const envelope = buildOperatorIngressEnvelope({
    text: "cc",
    messageId: "m-1",
    sessionId: "session-A",
  });
  const event = buildOperatorIngressEvent(envelope, {
    cwd: "/tmp/project",
    sessionId: "session-A",
  });
  assert.equal(event.host, OPERATOR_INGRESS_HOST_ID);
  assert.equal(event.session_id, "session-A");
  assert.deepEqual(event.host_ingress, envelope);
});

test("T-415: only the operator's own submission may become an ingress", () => {
  assert.equal(isOperatorIngressSubmission({ origin: "real_user", humanAuthored: true }), true);
  for (const origin of ["agent_runtime", "import", "system", "unknown"]) {
    assert.equal(isOperatorIngressSubmission({ origin, humanAuthored: false }), false, origin);
  }
  // A wire claim of `real_user` is demoted at the ingress: the model may
  // write it, the ingress may not believe it.
  const spoof = admittedInputProvenance({
    commandId: "cmd-1",
    sourceCommandId: "src-1",
    declared: { origin: "real_user" },
  });
  assert.equal(spoof.origin, "unknown");
  assert.equal(spoof.humanAuthored, false);
  assert.equal(isOperatorIngressSubmission(spoof), false);
});

test("T-415: the state vocabulary is closed and each code names one state", () => {
  assert.equal(ZAICODE_OPERATOR_INGRESS_STATES.length, 7);
  assert.equal(
    zaicodeOperatorIngressStateForReasonCode("guard.recognizedContinueBrokerUnhealthy"),
    "broker-unhealthy",
  );
  assert.equal(
    zaicodeOperatorIngressStateForReasonCode("guard.recognizedContinueRuntimeStale"),
    "runtime-stale",
  );
  assert.equal(
    zaicodeOperatorIngressStateForReasonCode("guard.recognizedContinueTrustedIngressUnavailable"),
    "trusted-ingress-unavailable",
  );
  assert.equal(
    zaicodeOperatorIngressStateForReasonCode("guard.recognizedContinueSaipenOperator"),
    "operator-authorization-required",
  );
  assert.equal(zaicodeOperatorIngressStateForReasonCode("guard.recognizedContinueSaipenValve"), null);
});

test("T-415: a failed ingress names the boundary that failed", () => {
  assert.equal(operatorIngressStateForCode("SAIPEN_RUNTIME_STALE"), "runtime-stale");
  assert.equal(operatorIngressStateForCode("HOOK_STALE"), "trusted-ingress-unavailable");
  assert.equal(operatorIngressStateForCode("BROKER_UNAVAILABLE"), "broker-unhealthy");
});

test("T-417: a refusal that proves something about the event is not a sick broker", () => {
  // These answers come FROM a working broker. Reporting them as an unhealthy
  // service would send the operator to restart something that just spoke.
  for (const code of [
    "BROKER_CAPABILITY_REPLAY",
    "BROKER_CAPABILITY_EXPIRED",
    "BROKER_BINDING_MISMATCH",
    "CAPABILITY_FORGED",
    "BROKER_CLIENT_NOT_AUTHENTICATED",
    "HOST_PROVENANCE_UNAVAILABLE",
    "HOST_UNREGISTERED",
  ]) {
    assert.equal(operatorIngressStateForCode(code), "operator-authorization-required", code);
  }
  // A missing boundary is not a refusal either: nothing is installed to ask.
  for (const code of ["PROJECT_UNBOUND", "HOOK_UNOBSERVABLE"]) {
    assert.equal(operatorIngressStateForCode(code), "trusted-ingress-unavailable", code);
  }
  // An unreachable or faulty broker keeps its own state.
  for (const code of ["BROKER_UNREACHABLE", "BROKER_BAD_REQUEST", "ENGINE_UNREACHABLE"]) {
    assert.equal(operatorIngressStateForCode(code), "broker-unhealthy", code);
  }
});

test("T-548: a host-identity verdict is a boundary answer, not a sick broker", () => {
  // SRC-390: the broker answers NOT_HOST_DESCENDANT when the caller did not
  // descend from the registered host image. The service is working; there is
  // simply no trusted ingress for this caller. Reporting it as `broker-unhealthy`
  // told the operator to restart a broker that had just answered and routed the
  // live cc down the broker-recovery path.
  for (const code of [
    "NOT_HOST_DESCENDANT",
    "HOST_NOT_DESCENDANT",
    "HOOK_NOT_FOUND",
    "HOST_IMAGE_UNVERIFIED",
  ]) {
    assert.equal(operatorIngressStateForCode(code), "trusted-ingress-unavailable", code);
    assert.equal(operatorIngressStateForCode(code.toLowerCase()), "trusted-ingress-unavailable", code);
    assert.equal(operatorIngressStateForCode(` ${code} `), "trusted-ingress-unavailable", code);
  }
  // The service's own faults keep their state.
  assert.equal(operatorIngressStateForCode("IDENTITY_UNAVAILABLE"), "broker-unhealthy");
  assert.equal(operatorIngressStateForCode("ORIGIN_SERVICE_UNAVAILABLE"), "broker-unhealthy");
});

test("T-417: a hook that writes an envelope without a seal is not an admitted ingress", async (t) => {
  // The installer's hook answers `ok` in two shapes: the broker sealed an
  // operator origin, or it did not and only the envelope was written. Only the
  // first is operator authority. A script standing in for the hook lets this
  // case prove the product's own classification without a live broker.
  const root = mkdtempSync(path.join(tmpdir(), "zaicode-t417-unsealed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hook = path.join(root, "hook.py");
  const answer = '{"ok": true, "ingress_id": "ing-unsealed", "destination_op": "continue", "sealed": false}';
  writeFileSync(
    hook,
    `import sys\nsys.stdin.read()\nprint(${JSON.stringify(answer)})\n`,
    "utf8",
  );
  const attempt = await attemptOperatorIngress({
    text: "cc",
    messageId: "m-unsealed",
    sessionId: "session-A",
    projectPath: root,
    env: { SAIPEN_INGRESS_HOOK: hook, USERPROFILE: root, HOME: "" },
    timeoutMs: 15_000,
  });
  assert.equal(attempt.delivered, true, "the envelope reached the hook");
  assert.equal(attempt.sealed, false);
  assert.equal(attempt.state, "operator-authorization-required");
  assert.match(attempt.detail ?? "", /did not seal an operator origin/);
});

test("T-417: a hook that seals an origin reports the admitted state", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "zaicode-t417-sealed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hook = path.join(root, "hook.py");
  const answer = '{"ok": true, "ingress_id": "ing-sealed", "sealed": true, "operator_origin": {"kind": "operator-origin"}}';
  writeFileSync(hook, `import sys\nsys.stdin.read()\nprint(${JSON.stringify(answer)})\n`, "utf8");
  const attempt = await attemptOperatorIngress({
    text: "cc",
    messageId: "m-sealed",
    sessionId: "session-A",
    projectPath: root,
    env: { SAIPEN_INGRESS_HOOK: hook, USERPROFILE: root, HOME: "" },
    timeoutMs: 15_000,
  });
  assert.equal(attempt.delivered, true);
  assert.equal(attempt.sealed, true);
  assert.equal(attempt.state, "command-admitted");
  assert.equal(attempt.ingressId, "ing-sealed");
});

test("T-415: a refused continuation names the trust boundary that failed", () => {
  const base: SaipenContinueAnswer = {
    ok: false,
    receipt: "refused",
    action: null,
    ticket: null,
    detail: "refused",
    code: null,
    remediation: null,
    nextAction: null,
    operatorActionDue: false,
    safetyValveTripped: false,
    canonicalNextCommand: null,
    exitStatus: 1,
    ingressState: null,
    ingressDetail: null,
    ingressSealed: false,
    ingressDelivered: false,
  };
  assert.equal(
    saipenRefusalCode({ ...base, ingressState: "broker-unhealthy" }),
    "guard.recognizedContinueBrokerUnhealthy",
  );
  assert.equal(
    saipenRefusalCode({ ...base, ingressState: "runtime-stale" }),
    "guard.recognizedContinueRuntimeStale",
  );
  assert.equal(
    saipenRefusalCode({ ...base, ingressState: "trusted-ingress-unavailable" }),
    "guard.recognizedContinueTrustedIngressUnavailable",
  );
  // A refusal that crossed the ingress is still the launcher's own verdict.
  assert.equal(
    saipenRefusalCode({
      ...base,
      ingressState: "broker-unhealthy",
      ingressDelivered: true,
      operatorActionDue: true,
    }),
    "guard.recognizedContinueSaipenOperator",
  );
  // T-417: an envelope the hook WROTE but the broker did NOT seal is not
  // delivered operator authority. The operator must be told which boundary
  // failed, not merely that bytes arrived.
  assert.equal(
    saipenRefusalCode({
      ...base,
      ingressState: "operator-authorization-required",
      ingressDelivered: true,
      ingressSealed: false,
    }),
    "guard.recognizedContinueOperatorAuthorizationRequired",
  );
  // A sealed, delivered ingress adds no trust-side refusal: the launcher's own
  // verdict remains the answer.
  assert.equal(
    saipenRefusalCode({
      ...base,
      ingressState: "command-admitted",
      ingressDelivered: true,
      ingressSealed: true,
    }),
    "guard.recognizedContinueSaipenRefused",
  );
});

test("T-415: the operator's own cc reaches SAIPEN with verified provenance", { skip: SKIP }, async () => {
  const root = makeProject();
  const text = "cc";
  const session = "session-A";
  const env = await buildSaipenContinueChildEnv({}, root, text, session);
  assert.equal(env.SAIPEN_HOST_SESSION, session);
  assert.ok(env.SAIPEN_TASK_FILE, "the operator's bytes travel as a carrier");
  const envelope = buildOperatorIngressEnvelope({
    text,
    messageId: "m-positive",
    sessionId: session,
  });
  const answer = askEngine({
    root,
    session,
    text,
    envelope: { ...envelope },
    env: { SAIPEN_TASK_FILE: env.SAIPEN_TASK_FILE, SAIPEN_HOST_SESSION: session },
    origin: "real",
  });
  // The product's digest must be the engine's digest, or nothing matches.
  assert.equal(answer.engine_digest, envelope.request_digest);
  assert.equal(answer.provenance.witness, "operator_carrier");
  assert.equal(answer.authority.user_explicit, true);
  // A fresh operator cc reauthorizes the bounded continuation.
  assert.equal(answer.authority.reset_bounded_authority, true);
  assert.equal(answer.fresh?.witness, "operator_carrier");
});

test("T-415: an ordinary operator task has start authority without a synthetic cc", { skip: SKIP }, async () => {
  const root = makeProject();
  const text = "P1 durable queue and attachment recovery across application restarts";
  const session = "session-A";
  const env = await buildSaipenContinueChildEnv({}, root, text, session);
  const envelope = buildOperatorIngressEnvelope({ text, messageId: "m-task", sessionId: session });
  const answer = askEngine({
    root,
    session,
    text,
    envelope: { ...envelope },
    env: { SAIPEN_TASK_FILE: env.SAIPEN_TASK_FILE, SAIPEN_HOST_SESSION: session },
    origin: "real",
    action: "start",
  });
  assert.equal(answer.provenance.witness, "operator_carrier");
  assert.equal(answer.authority.user_explicit, true);
  assert.equal(answer.authority.preempt_active_work, true);
  assert.equal(answer.authority.reset_bounded_authority, false);
  assert.equal(answer.fresh, null);
});

test("T-415: a model-issued envelope never carries operator authority", { skip: SKIP }, async () => {
  const root = makeProject();
  const text = "cc";
  const session = "session-A";
  const env = await buildSaipenContinueChildEnv({}, root, text, session);
  const envelope = buildOperatorIngressEnvelope({
    text,
    messageId: "m-model",
    sessionId: session,
  });
  const answer = askEngine({
    root,
    session,
    text,
    envelope: { ...envelope },
    env: { SAIPEN_TASK_FILE: env.SAIPEN_TASK_FILE, SAIPEN_HOST_SESSION: session },
    origin: "none",
  });
  assert.equal(answer.provenance.witness, "model_supplied");
  assert.equal(answer.authority.user_explicit, false);
  assert.equal(answer.authority.reset_bounded_authority, false);
  assert.equal(answer.fresh, null);
});

test("T-749: a Host carrier in the envelope grants start authority for the EXACT file", { skip: SKIP }, async () => {
  const text = "• Нужно сделать AltToSpace плагин\n\nДефолт Alt. \n\nНапиши плагин и закинь его в plugins.";
  const session = "session-A";

  // Case 1 (own project: the fixture's disposable broker identity is per run):
  // a paraphrase is refused WITH the exact file route.
  const refusalRoot = makeProject();
  const refusalCarrier = operatorTaskCarrierPath(refusalRoot, "queue_t749");
  mkdirSync(path.dirname(refusalCarrier), { recursive: true });
  writeFileSync(refusalCarrier, normalizeOperatorTaskText(text), "utf8");
  const refusalEnvelope = buildOperatorIngressEnvelope({
    text,
    messageId: "queue_t749",
    sessionId: session,
    carrierPath: refusalCarrier,
  });
  assert.equal(refusalEnvelope.file_path, refusalCarrier);
  const early = askEngine({
    root: refusalRoot,
    session,
    text: "Add an AltToSpace plugin to Cinema 4D",
    envelope: { ...refusalEnvelope },
    env: { SAIPEN_TASK_FILE: refusalCarrier, SAIPEN_HOST_SESSION: session },
    origin: "real",
    action: "start",
  });
  assert.equal(early.provenance.code, "INGRESS_TASK_MISMATCH");
  assert.equal(early.provenance.canonical_next_command, `saipen start --file "${refusalCarrier}"`);
  assert.equal(early.provenance.operator_text_reachable, true);

  // Case 2 (fresh project/identity): the exact bytes with the same carrier
  // path admitted in THIS run carry operator authority.
  const authRoot = makeProject();
  const carrier = operatorTaskCarrierPath(authRoot, "queue_t749");
  mkdirSync(path.dirname(carrier), { recursive: true });
  writeFileSync(carrier, normalizeOperatorTaskText(text), "utf8");
  const envelope = buildOperatorIngressEnvelope({
    text,
    messageId: "queue_t749",
    sessionId: session,
    carrierPath: carrier,
  });
  const answer = askEngine({
    root: authRoot,
    session,
    text,
    envelope: { ...envelope },
    env: { SAIPEN_TASK_FILE: carrier, SAIPEN_HOST_SESSION: session },
    origin: "real",
    action: "start",
  });
  assert.equal(answer.engine_digest, envelope.request_digest);
  assert.equal(answer.provenance.witness, "operator_carrier");
  assert.equal(answer.authority.user_explicit, true);
});

test("T-415: a forged origin is refused and its envelope is not consumed", { skip: SKIP }, async () => {
  const root = makeProject();
  const text = "cc";
  const session = "session-A";
  const env = await buildSaipenContinueChildEnv({}, root, text, session);
  const envelope = buildOperatorIngressEnvelope({
    text,
    messageId: "m-forged",
    sessionId: session,
  });
  const answer = askEngine({
    root,
    session,
    text,
    envelope: { ...envelope },
    env: { SAIPEN_TASK_FILE: env.SAIPEN_TASK_FILE, SAIPEN_HOST_SESSION: session },
    origin: "forged",
  });
  assert.equal(answer.provenance.code, "HOST_PROVENANCE_UNAVAILABLE");
  assert.equal(answer.authority.user_explicit, false);
  assert.equal(answer.fresh, null);
});

test("T-415: another session's envelope cannot be replayed here", { skip: SKIP }, async () => {
  const root = makeProject();
  const text = "cc";
  const session = "session-A";
  const env = await buildSaipenContinueChildEnv({}, root, text, session);
  const envelope = buildOperatorIngressEnvelope({
    text,
    messageId: "m-replay",
    sessionId: session,
  });
  const answer = askEngine({
    root,
    session,
    text,
    envelope: { ...envelope },
    env: { SAIPEN_TASK_FILE: env.SAIPEN_TASK_FILE, SAIPEN_HOST_SESSION: "session-B" },
    origin: "real",
  });
  assert.equal(answer.provenance.code, "HOST_PROVENANCE_UNAVAILABLE");
  assert.equal(answer.authority.user_explicit, false);
  assert.equal(answer.fresh, null);
});

test("T-442: isRecognizedContinueCommand recognizes all protocol continuation forms", () => {
  assert.equal(RECOGNIZED_CONTINUE_TOKENS.has("cc"), true);
  assert.equal(RECOGNIZED_CONTINUE_TOKENS.has("сс"), true);
  assert.equal(RECOGNIZED_CONTINUE_TOKENS.has("ccc"), true);
  assert.equal(RECOGNIZED_CONTINUE_TOKENS.has("ссс"), true);
  assert.equal(RECOGNIZED_CONTINUE_TOKENS.has("saipen"), true);
  assert.equal(RECOGNIZED_CONTINUE_TOKENS.has("saipen continue"), true);

  for (const token of ["cc", "сс", "ccc", "ссс", "saipen", "saipen continue"]) {
    assert.equal(isRecognizedContinueCommand(token), true, token);
    assert.equal(isRecognizedContinueCommand(`  ${token.toUpperCase()}  \r\n`), true, token);
    assert.equal(isRecognizedContinueCommand(token, ["attachment"]), false, `${token} with attachment`);
  }

  for (const prose of [
    "cc me the file",
    "/cc",
    "ccc all",
    "saipen start",
    "saipen status",
    "hello saipen",
  ]) {
    assert.equal(isRecognizedContinueCommand(prose), false, prose);
  }
});

test("T-442: an unsealed broker response surfaces exact stage and failure code", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "zaicode-t442-stage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hook = path.join(root, "hook.py");
  const answer = {
    ok: true,
    ingress_id: "ing-t442-stage",
    sealed: false,
    seal: {
      ok: false,
      stage: "issue-origin",
      code: "ORIGIN_SERVICE_UNAVAILABLE",
      category: "unavailable",
      detail: "no host-authority broker answered",
    },
  };
  writeFileSync(hook, `import sys\nsys.stdin.read()\nprint(${JSON.stringify(JSON.stringify(answer))})\n`, "utf8");
  const attempt = await attemptOperatorIngress({
    text: "cc",
    messageId: "m-t442-stage",
    sessionId: "session-A",
    projectPath: root,
    env: { SAIPEN_INGRESS_HOOK: hook, USERPROFILE: root, HOME: "" },
    timeoutMs: 15_000,
  });
  assert.equal(attempt.delivered, true);
  assert.equal(attempt.sealed, false);
  assert.equal(attempt.state, "broker-unhealthy");
  assert.equal(attempt.sealStage, "issue-origin");
  assert.equal(attempt.sealCode, "ORIGIN_SERVICE_UNAVAILABLE");
  assert.match(attempt.detail ?? "", /\[stage: issue-origin, code: ORIGIN_SERVICE_UNAVAILABLE\]/);
  assert.match(attempt.detail ?? "", /no host-authority broker answered/);
});

test("T-442: untrusted broker endpoint (impostor) refuses and does not attempt restart", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "zaicode-t442-untrusted-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hook = path.join(root, "hook.py");
  const answer = {
    ok: true,
    ingress_id: "ing-t442-untrusted",
    sealed: false,
    seal: {
      ok: false,
      stage: "issue-origin",
      code: "ORIGIN_ENDPOINT_UNTRUSTED",
      category: "untrusted",
      detail: "broker verification failed: endpoint untrusted",
    },
  };
  writeFileSync(hook, `import sys\nsys.stdin.read()\nprint(${JSON.stringify(JSON.stringify(answer))})\n`, "utf8");
  const attempt = await attemptOperatorIngress({
    text: "cc",
    messageId: "m-t442-untrusted",
    sessionId: "session-A",
    projectPath: root,
    env: { SAIPEN_INGRESS_HOOK: hook, USERPROFILE: root, HOME: "" },
    timeoutMs: 15_000,
  });
  assert.equal(attempt.delivered, true);
  assert.equal(attempt.sealed, false);
  assert.equal(attempt.state, "operator-authorization-required");
  assert.equal(attempt.sealStage, "issue-origin");
  assert.equal(attempt.sealCode, "ORIGIN_ENDPOINT_UNTRUSTED");
  assert.match(attempt.detail ?? "", /\[stage: issue-origin, code: ORIGIN_ENDPOINT_UNTRUSTED\]/);
});

test("T-442: bounded recovery auto-recovers unavailable broker and readmits command", async (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = path.join(root, "tools");
  mkdirSync(tools, { recursive: true });
  const serviceScript = path.join(tools, "authority_service.py");
  writeFileSync(serviceScript, "print('{\"ok\": true, \"started\": true}')\n", "utf8");

  const hook = path.join(root, "hook.py");
  const countFile = path.join(root, "runs.txt");
  writeFileSync(
    hook,
    `import sys, pathlib
sys.stdin.read()
cf = pathlib.Path("${countFile.split(path.sep).join('/')}")
runs = int(cf.read_text('utf-8')) if cf.is_file() else 0
cf.write_text(str(runs + 1), encoding='utf-8')
if runs == 0:
    print('{"ok": true, "sealed": false, "ingress_id": "ing-1", "seal": {"ok": false, "stage": "issue-origin", "code": "ORIGIN_SERVICE_UNAVAILABLE", "category": "unavailable", "detail": "broker unavailable"}}')
else:
    print('{"ok": true, "sealed": true, "ingress_id": "ing-recovered", "operator_origin": {"kind": "proof"}}')
`,
    "utf8",
  );

  const attempt = await attemptOperatorIngress({
    text: "cc",
    messageId: "m-t442-recovery",
    sessionId: "session-A",
    projectPath: root,
    saipenRoot: root,
    env: { SAIPEN_INGRESS_HOOK: hook, USERPROFILE: root, HOME: "" },
    timeoutMs: 15_000,
  });
  assert.equal(attempt.delivered, true);
  assert.equal(attempt.sealed, true);
  assert.equal(attempt.state, "command-admitted");
  assert.equal(attempt.ingressId, "ing-recovered");
});

test("SAIPEN 8.x retired: a missing ingress hook is reported, never installed into the global home", async (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true });
  // The legacy installer wrote ~/.zcode/hooks/saipen-guard.py; the product used to run it.
  const tools = path.join(root, "tools");
  mkdirSync(tools, { recursive: true });
  const marker = path.join(root, "guard-installed.txt");
  writeFileSync(
    path.join(tools, "install_host_guard.py"),
    `import pathlib\npathlib.Path("${marker.split(path.sep).join("/")}").write_text("installed", encoding="utf-8")\n`,
    "utf8",
  );

  // os.homedir() is the last hook candidate: point it away from this machine's real home.
  const realProfile = process.env.USERPROFILE;
  const realHome = process.env.HOME;
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  t.after(() => {
    if (realProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = realProfile;
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
  });
  const attempt = await attemptOperatorIngress({
    text: "cc",
    messageId: "m-8x-retired-hook",
    sessionId: "session-A",
    projectPath: root,
    saipenRoot: root,
    env: { USERPROFILE: home, HOME: home },
    timeoutMs: 15_000,
  });
  assert.equal(attempt.delivered, false);
  assert.equal(attempt.state, "trusted-ingress-unavailable");
  assert.equal(attempt.sealCode, "HOOK_NOT_INSTALLED");
  assert.equal(existsSync(marker), false, "install_host_guard.py must not run");
  assert.equal(existsSync(path.join(home, ".zcode", "hooks", "saipen-guard.py")), false);
});
