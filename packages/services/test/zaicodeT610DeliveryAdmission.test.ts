import assert from "node:assert/strict";
import test from "node:test";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import {
  classifyDirectorCommandAck,
  createDirectorHostPost,
  directorDeliveryCommandId,
} from "../src/zaicode/zaicodeDirectorDeliveryAdmission.js";
import {
  buildDirectorSessionMessage,
  ZAICODE_DIRECTOR_ORIGIN,
} from "../src/zaicode/zaicodeDirectorSessionMessage.js";

const finding = {
  goalIdentity: "goal-1",
  checkedSummary: "Independent audit found a verified defect.",
  findings: [{
    severity: "P1",
    title: "Off-by-one in sum",
    evidence: ["sum.test.ts:12 returns 3 for 1+1"],
    affectedFiles: ["src/sum.ts"],
    reproduction: ["sum(1,1) -> 3"],
  }],
  requiredFixes: ["Return a+b"],
  acceptanceTests: ["sum.test.ts green"],
  linkedWork: "T-500",
  fullReportRef: "a3/report-1.md",
};

function ack(status: CommandAck["status"], extra: Partial<CommandAck> = {}): CommandAck {
  return {
    commandId: "cmd-1",
    status,
    revisionAtDecision: 1,
    ...extra,
  };
}

test("D2 GREEN: rejected / failed / stale ACK are never reported as queued", () => {
  for (const status of ["rejected", "failed", "stale"] as const) {
    const verdict = classifyDirectorCommandAck(ack(status, { reasonCode: "NO_CAPACITY" }));
    assert.equal(verdict.admitted, false, status);
    assert.equal(verdict.state, "REJECTED", status);
    assert.equal(verdict.reasonCode, "NO_CAPACITY", status);
  }
});

test("D2 GREEN: accepted is admitted but not yet delivered; noop never counts", () => {
  const accepted = classifyDirectorCommandAck(ack("accepted"));
  assert.equal(accepted.admitted, true);
  assert.equal(accepted.state, "ADMITTED");
  assert.equal(accepted.deliveredToModel, false);
  const noop = classifyDirectorCommandAck(ack("noop", { reasonCode: "ALREADY_SETTLED" }));
  assert.equal(noop.admitted, false);
  assert.equal(noop.state, "NOOP");
});

test("D2 GREEN: duplicate reconciliation keeps the authoritative command identity", () => {
  const verdict = classifyDirectorCommandAck(ack("duplicate", { commandId: "cmd-original" }));
  assert.equal(verdict.admitted, true);
  assert.equal(verdict.state, "DUPLICATE");
  assert.equal(verdict.authoritativeCommandId, "cmd-original");
});

test("D3 GREEN: one Director delivery always maps to one stable command id", () => {
  const message = buildDirectorSessionMessage({
    finding,
    workspaceKey: "wk",
    workspacePath: "/repo",
    sessionId: "sess-1",
    directorCampaignId: "camp-1",
    auditCampaignId: "audit-1",
    auditRunId: "run-1",
    sourceIdentity: "git:head-2",
    modelIdentity: "provider/model",
  });
  const a = directorDeliveryCommandId(message);
  const b = directorDeliveryCommandId(message);
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(
    a,
    directorDeliveryCommandId({ ...message, workspaceKey: "wk", text: "changed prose" }),
    "same logical delivery keeps its identity across text edits",
  );
});

test("D5 GREEN: Director provenance uses the canonical agent_runtime origin", () => {
  assert.equal(ZAICODE_DIRECTOR_ORIGIN, "agent_runtime");
});

const hostMessage = {
  workspaceKey: "wk",
  workspacePath: "/repo",
  sessionId: "sess-1",
  inputId: "director-delivery:run-1",
  deliveryId: "director-delivery:run-1",
  text: "AI Director · Independent Audit\nfinding",
  provenance: { origin: ZAICODE_DIRECTOR_ORIGIN, source: "background_automation", producerId: "ai-director" },
};

test("integration GREEN: every real V4 ACK status maps to a truthful result", async () => {
  const cases: [CommandAck["status"], boolean, string | undefined][] = [
    ["accepted", true, "ADMITTED"],
    ["duplicate", true, "DUPLICATE"],
    ["rejected", false, "REJECTED"],
    ["failed", false, "REJECTED"],
    ["stale", false, "REJECTED"],
    ["noop", false, "NOOP"],
  ];
  for (const [status, admitted, state] of cases) {
    const post = createDirectorHostPost(async () => ack(status, { reasonCode: "CASE_REASON" }));
    const result = await post(hostMessage);
    assert.equal(result.queued, admitted, status);
    assert.equal(result.admissionState, state, status);
    if (!admitted) assert.match(result.reason ?? "", /CASE_REASON/, status);
  }
});

test("integration GREEN: lost ACK retry keeps one command identity across windows", async () => {
  const seen: string[] = [];
  let attempt = 0;
  const post = createDirectorHostPost(async ({ envelope }) => {
    seen.push(envelope.commandId);
    attempt += 1;
    if (attempt === 1) throw new Error("ACK lost after host admitted");
    return ack("duplicate", { commandId: envelope.commandId });
  });
  await assert.rejects(() => post(hostMessage), /ACK lost/);
  const result = await post(hostMessage);
  assert.equal(result.admitted !== undefined, false, "result uses queued, not admitted");
  assert.equal(result.queued, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1], "retry reuses the exact same command id");
});

test("integration GREEN: provenance travels in the supported sendText payload", async () => {
  let payload: Record<string, unknown> | null = null;
  const post = createDirectorHostPost(async ({ envelope }) => {
    payload = envelope.payload as Record<string, unknown>;
    return ack("accepted");
  });
  await post(hostMessage);
  assert.deepEqual(payload?.inputProvenance, hostMessage.provenance);
  assert.equal("inputId" in (payload ?? {}), false, "unsupported inputId is not sent on the wire");
  assert.equal(payload?.requestedDelivery, "queue");
});

test("integration GREEN: a held (error-paused) executor queue never blocks the handoff", async () => {
  // Live incident (run 4): the executor session was born with an error-held
  // queue (autoDrain=false, promotion race at session birth). Every Director
  // handoff delivery was refused with heldQueueDispositionRequired and the
  // campaign parked in retry forever. Unattended provenance must state the
  // same disposition the legacy session/send bridge uses: deliver, keep the
  // operator's queued inputs untouched.
  let payload: Record<string, unknown> | null = null;
  const post = createDirectorHostPost(async ({ envelope }) => {
    payload = envelope.payload as Record<string, unknown>;
    return ack("accepted");
  });
  const result = await post(hostMessage);
  assert.equal(result.queued, true);
  assert.equal(payload?.heldQueueDisposition, "keepQueueAndSend");
  assert.equal(
    payload?.requestedDelivery,
    "queue",
    "the disposition only states the queue ruling; the delivery lane is unchanged",
  );
});
