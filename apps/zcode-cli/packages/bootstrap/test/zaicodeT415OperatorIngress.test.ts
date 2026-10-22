// T-415: the operator ingress acceptance suite.
//
// The operator's own `cc` and a model's `cc` are the same bytes. What tells
// them apart is the origin: SAIPEN grants operator authority only for a host
// ingress envelope the authority broker sealed for THIS session. These tests
// drive the product's own code (the envelope builder, the launch carrier, the
// refusal classification) and then let the REAL engine answer.
//
// The positive case runs against the installed SAIPEN engine through a
// test-only fixture that plays the part of the host hook (the hook that mints
// the broker seal does not exist yet -- SAIPEN-side obligation). It is skipped
// when no SAIPEN installation is present.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OPERATOR_INGRESS_HOST_ID,
  buildOperatorIngressEnvelope,
  buildOperatorIngressEvent,
  isOperatorIngressSubmission,
  operatorIngressDigest,
  operatorIngressStateForCode,
} from "../src/zcode-protocol-v4/commands/operator-ingress.js";
import { buildSaipenContinueChildEnv } from "../src/zcode-protocol-v4/commands/continue-carrier.js";
import { saipenRefusalCode } from "../src/zcode-protocol-v4/commands/continue-diagnostics.js";
import { admittedInputProvenance } from "../src/zcode-protocol-v4/commands/input-intent.js";
import {
  ZAICODE_OPERATOR_INGRESS_STATES,
  zaicodeOperatorIngressStateForReasonCode,
} from "@zcode/shared/zaicode-operator-ingress";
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
  provenance: { witness?: string; code?: string; detail?: string };
  authority: { witness?: string; user_explicit?: boolean; reset_bounded_authority?: boolean };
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
  deliveringSession?: string;
}): EngineAnswer {
  const payload = {
    saipen_home: SAIPEN_HOME,
    root: input.root,
    session: input.session,
    text: input.text,
    action: "continue",
    envelope: input.envelope,
    env: input.env,
    origin: input.origin,
  };
  const run = spawnSync("python", [FIXTURE], {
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
