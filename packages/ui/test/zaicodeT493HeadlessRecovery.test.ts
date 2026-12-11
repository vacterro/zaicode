import assert from "node:assert/strict";
import test from "node:test";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import type { ZaicodeSessionBrief } from "../src/zaicode/zaicodeSessionBrief.js";
import { createZaicodeContinueHandle } from "../src/zaicode/zaicodeContinueHost.js";
import { pickZaicodeBackgroundQueueRetrySessions } from "../src/zaicode/zaicodeQueueRetryWatch.js";
import {
  pickZaicodeBackgroundInvalidRequestSessions,
  zaicodeBackgroundInvalidRequestMayAct,
  zaicodeInvalidRequestFingerprint,
  zaicodeInvalidRequestVerdictFor,
} from "../src/zaicode/zaicodeInvalidRequestRecovery.js";

/**
 * T-493 (SAIHANDOFF 2026-11-04).
 *
 * Handoff 1 (TEST-20, TEST-13, TEST-15, TEST-25, TEST-27): headless auto-continue
 * used to work only after the session had been opened, because the background
 * picker enumerated `queueEpisodes` -- and only a pane ever wrote one.
 *
 * Handoff 2 (TEST-18, TEST-22, TEST-23, TEST-24): a non-retryable
 * `invalid_request` parked the work behind "Auto-retry is off." even when the
 * request shape was repairable or another route could take it.
 *
 * These tests are about enumeration and gate order -- who is even a candidate,
 * and who is never one. Both owners remain the ones that already exist.
 */

const brief = (over: Partial<ZaicodeSessionBrief>): ZaicodeSessionBrief => ({
  sessionId: "s1",
  title: "t",
  projectKey: "P",
  workspacePath: "V:/proj",
  running: false,
  waiting: false,
  failed: true,
  interrupted: false,
  manuallyStopped: false,
  crashCut: false,
  updatedAt: 1,
  model: null,
  unreadAt: null,
  goalStatus: null,
  goalObjective: null,
  ...over,
});

// The production shape: `onTurnError` pauses a held queue with pauseReason
// "error" and NO reason code, which is what makes it transient and recoverable.
const PAUSED_QUEUE = {
  autoDrain: false,
  itemCount: 2,
  headItemId: "head-1",
  pauseReason: "error",
  pauseOrigin: "system",
};

const queueOptions = (over: Record<string, unknown> = {}) => ({
  isLocal: () => false,
  isStopped: () => false,
  isProjectDisabled: () => false,
  isQuotaWall: () => false,
  maxAttempts: 3,
  mayAutoSend: () => true,
  ...over,
});

test("TEST-20: a hidden session with a newly paused queue and NO episode is a first-class candidate", () => {
  const sessions = [brief({ queue: PAUSED_QUEUE })];
  const picked = pickZaicodeBackgroundQueueRetrySessions({}, sessions, queueOptions());
  assert.equal(picked.length, 1, "discovery must not depend on a pane ever having been mounted");
  assert.equal(picked[0]!.sessionId, "s1");
  assert.equal(picked[0]!.discoveredFromBrief, true, "the brief, not an episode, named it");
  assert.equal(picked[0]!.queueHeadId, "head-1");
  assert.equal(picked[0]!.attempts, 0, "a fresh episode starts with a fresh budget");
});

test("an episode is the durable budget, not the discovery gate: a new head item restarts it", () => {
  const sessions = [brief({ queue: PAUSED_QUEUE })];
  const spent = { s1: { sessionId: "s1", projectKey: "P", queueHeadId: "head-1", attempts: 3, lastReasonCode: null } };
  assert.equal(
    pickZaicodeBackgroundQueueRetrySessions(spent, sessions, queueOptions()).length,
    0,
    "a spent budget for the same head item stops the sweep",
  );
  const nextHead = [brief({ queue: { ...PAUSED_QUEUE, headItemId: "head-2" } })];
  const restart = pickZaicodeBackgroundQueueRetrySessions(spent, nextHead, queueOptions());
  assert.equal(restart.length, 1, "a new head item is a new episode");
  assert.equal(restart[0]!.attempts, 0);
});

test("a queue the projection stopped reporting cannot be resumed -- waiting beats resuming blind", () => {
  const spent = { s1: { sessionId: "s1", projectKey: "P", queueHeadId: "head-1", attempts: 0, lastReasonCode: null } };
  assert.equal(pickZaicodeBackgroundQueueRetrySessions(spent, [], queueOptions()).length, 0);
  // A draining queue is not a pause either.
  const draining = [brief({ queue: { ...PAUSED_QUEUE, autoDrain: true } })];
  assert.equal(pickZaicodeBackgroundQueueRetrySessions({}, draining, queueOptions()).length, 0);
});

test("TEST-13: a live turn owns the queue; the current turn must settle first", () => {
  for (const over of [{ running: true }, { waiting: true }, { manuallyStopped: true }]) {
    const sessions = [brief({ queue: PAUSED_QUEUE, ...over })];
    assert.equal(
      pickZaicodeBackgroundQueueRetrySessions({}, sessions, queueOptions()).length,
      0,
      `no promotion while ${JSON.stringify(over)}`,
    );
  }
});

test("TEST-15: stale eligibility cannot dispatch -- every gate is re-asked at pick time", () => {
  const sessions = [brief({ queue: PAUSED_QUEUE })];
  const refusals: Record<string, Record<string, unknown>> = {
    local: { isLocal: () => true },
    stopped: { isStopped: () => true },
    "project disabled": { isProjectDisabled: () => true },
    "quota wall": { isQuotaWall: () => true },
    "auto-retry off": { mayAutoSend: () => false },
  };
  for (const [label, over] of Object.entries(refusals)) {
    assert.equal(
      pickZaicodeBackgroundQueueRetrySessions({}, sessions, queueOptions(over)).length,
      0,
      `refused by: ${label}`,
    );
  }
});

test("TEST-25: a session whose workspace this window cannot name fails closed", () => {
  const noPath = [brief({ queue: PAUSED_QUEUE, workspacePath: "" })];
  assert.equal(pickZaicodeBackgroundQueueRetrySessions({}, noPath, queueOptions()).length, 0);
  const noProject = [brief({ queue: PAUSED_QUEUE, projectKey: "" })];
  assert.equal(pickZaicodeBackgroundQueueRetrySessions({}, noProject, queueOptions()).length, 0);
});

test("TEST-27: an operator stop is not resurrected by the background sweep", () => {
  const stopped = [brief({ queue: { ...PAUSED_QUEUE, pauseReason: "stopped", pauseOrigin: "user" } })];
  assert.equal(
    pickZaicodeBackgroundQueueRetrySessions({}, stopped, queueOptions()).length,
    0,
    "a user stop is not a transient pause",
  );
});

// ---------------------------------------------------------------- handoff 2

const REJECTED = {
  autoDrain: false,
  itemCount: 1,
  headItemId: "q1",
  pauseReason: "error",
  pauseOrigin: "system",
};

const invalidRequestOptions = (over: Record<string, unknown> = {}) => ({
  isLocal: () => false,
  isProjectDisabled: () => false,
  isStopped: () => false,
  isQuotaWall: () => false,
  attemptsOf: () => 0,
  maxAttempts: 3,
  mayAutoSend: () => true,
  ...over,
});

test("TEST-18: a hidden session's non-retryable invalid_request reaches the existing owner, no navigation", () => {
  const sessions = [
    brief({
      queue: REJECTED,
      failure: {
        code: "invalid_model_request",
        reason: "invalid_request",
        providerErrorCode: "invalid_request",
        providerErrorMessage: "unsupported parameter: temperature is not supported for this model",
        providerId: "new-provider",
        modelId: "SAIFREN",
        statusCode: 400,
        retryable: false,
        at: 7,
      },
    }),
  ];
  const picked = pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions());
  assert.equal(picked.length, 1, "the repairable rejection is the owner's business");
  assert.equal(picked[0]!.verdict.mayAct, true);
  assert.notEqual(picked[0]!.verdict.classification.decision, "RETRY_IDENTICAL_TRANSIENT");
  assert.match(picked[0]!.verdict.status, /new-provider\/SAIFREN/);
});

test("the fixture with no actionable detail is reported, never dispatched", () => {
  const sessions = [brief({ failure: { code: "invalid_model_request", reason: "unknown", providerErrorCode: "invalid_request", providerId: "new-provider", modelId: "SAIFREN", retryable: false, at: 7 } })];
  const picked = pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions());
  assert.equal(picked.length, 0, "BLOCK_UNKNOWN never sends");
  assert.equal(zaicodeBackgroundInvalidRequestMayAct(sessions[0]!), false);
  const verdict = zaicodeInvalidRequestVerdictFor(sessions[0]!)!;
  assert.equal(verdict.classification.decision, "BLOCK_UNKNOWN");
  assert.equal(verdict.mayAct, false);
});

test("TEST-22: the operator's own decisions still veto, for this owner too", () => {
  const sessions = [
    brief({
      failure: { code: "invalid_model_request", reason: "invalid_request", providerErrorMessage: "context length exceeded", retryable: false, at: 7 },
    }),
  ];
  for (const [label, over] of Object.entries({
    local: { isLocal: () => true },
    "stopped for this error": { isStopped: () => true },
    "project disabled": { isProjectDisabled: () => true },
    "quota wall": { isQuotaWall: () => true },
    "auto retry off": { mayAutoSend: () => false },
  })) {
    assert.equal(
      pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions(over)).length,
      0,
      `refused by: ${label}`,
    );
  }
  const running = [brief({ running: true, failure: { code: "invalid_model_request", reason: "invalid_request", providerErrorMessage: "context length exceeded", retryable: false, at: 7 } })];
  assert.equal(pickZaicodeBackgroundInvalidRequestSessions(running, invalidRequestOptions()).length, 0);
});

test("TEST-23: a refusal or a rejected credential is never a route switch", () => {
  const refusal = [brief({ failure: { code: "invalid_model_request", reason: "invalid_request", providerErrorMessage: "blocked by the provider's content policy", retryable: false, at: 7 } })];
  const auth = [brief({ failure: { code: "invalid_model_request", reason: "invalid_request", statusCode: 401, retryable: false, at: 7 } })];
  for (const sessions of [refusal, auth]) {
    assert.equal(pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions()).length, 0);
    assert.equal(zaicodeBackgroundInvalidRequestMayAct(sessions[0]!), false);
  }
});

test("TEST-24: one blocked session does not stop an independent repairable one", () => {
  const sessions = [
    brief({ sessionId: "blocked", projectKey: "A", failure: { code: "invalid_model_request", reason: "invalid_request", retryable: false, at: 1 } }),
    brief({ sessionId: "repairable", projectKey: "B", updatedAt: 2, failure: { code: "invalid_model_request", reason: "invalid_request", providerErrorMessage: "model saifren-x does not exist", retryable: false, at: 2 } }),
  ];
  const picked = pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions());
  assert.deepEqual(picked.map((p) => p.brief.sessionId), ["repairable"]);
});

test("the persistence budget is keyed by request shape, not by session alone", () => {
  const first = brief({
    failure: {
      code: "invalid_model_request",
      reason: "invalid_request",
      providerErrorMessage: "unsupported parameter: temperature",
      providerId: "new-provider",
      modelId: "SAIFREN",
      statusCode: 400,
      retryable: false,
      at: 7,
    },
  });
  const other = brief({ failure: { ...first.failure!, modelId: "SAIOPP" } });
  const a = zaicodeInvalidRequestFingerprint(first, zaicodeInvalidRequestVerdictFor(first)!.classification);
  const b = zaicodeInvalidRequestFingerprint(other, zaicodeInvalidRequestVerdictFor(other)!.classification);
  assert.notEqual(a, b, "another route is another budget");
  assert.equal(a.includes("temperature"), false, "the fingerprint never carries request content");
});

test("an exhausted budget for this exact fingerprint stops the sweep", () => {
  const sessions = [brief({ failure: { code: "invalid_model_request", reason: "invalid_request", providerErrorMessage: "model saifren-x does not exist", retryable: false, at: 7 } })];
  const fingerprint = zaicodeInvalidRequestFingerprint(sessions[0]!, zaicodeInvalidRequestVerdictFor(sessions[0]!)!.classification);
  assert.equal(
    pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions({ attemptsOf: (_s: string, f: string) => (f === fingerprint ? 3 : 0) })).length,
    0,
  );
});

test("only a request-shaped failure enters this path: a transport drop belongs to its own owner", () => {
  for (const failure of [
    { code: "network_error", providerErrorMessage: "EPIPE", at: 1 },
    { code: "rate_limited", reason: "rate_limited", at: 1 },
  ]) {
    const sessions = [brief({ failure: failure as ZaicodeSessionBrief["failure"] })];
    assert.equal(
      pickZaicodeBackgroundInvalidRequestSessions(sessions, invalidRequestOptions()).length,
      0,
      `${failure.code} is not an invalid_request`,
    );
  }
});

// ------------------------------------------------------------ resumeQueue CAS

/**
 * RED: the headless resume sent `setAutoDrain` without a baseRevision. The
 * envelope factory throws on any CAS command that lacks one, so the command
 * died inside the renderer, `resumeQueue`'s promise rejected, and the episode
 * was recorded "rejected" -- a hidden session's queue could never be promoted.
 * Only the pane could resume a queue, which is the exact defect T-493 removes.
 */
function continueHandleWith(over: {
  revisionAtDecision?: number | ((attempt: number) => number);
  statuses?: string[];
}) {
  const sent: { type: string; baseRevision?: number }[] = [];
  const revisions: number[] = [];
  const statuses = over.statuses ?? ["accepted"];
  let attempt = 0;
  const revisionFor = typeof over.revisionAtDecision === "function" ? over.revisionAtDecision : () => over.revisionAtDecision ?? 0;
  const handle = createZaicodeContinueHandle({
    workspacePath: "V:/proj",
    taskService: {
      resumeTask: async () => ({ workspacePath: "V:/proj" }) as never,
      createTask: async () => ({ taskId: "new" }) as never,
      setTaskUnread: async () => undefined,
    },
    agentService: {
      helloConversationV4: async () => ({
        kind: "hello",
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: "conn-1",
        clientMode: "desktop-continuous",
        deliveryProfile: "continuous",
        serverTime: Date.now(),
        capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" },
        auth: {},
      }),
      initializeConversationV4: async () => undefined,
      sendConversationCommandV4: async (input: {
        envelope: { type: string; baseRevision?: number; commandId: string };
      }) => {
        sent.push({ type: input.envelope.type, ...(input.envelope.baseRevision !== undefined ? { baseRevision: input.envelope.baseRevision } : {}) });
        revisions.push(input.envelope.baseRevision ?? -1);
        const status = statuses[Math.min(attempt, statuses.length - 1)];
        attempt += 1;
        return {
          status,
          commandId: input.envelope.commandId,
          ...(status === "stale" ? { revisionAtDecision: revisionFor(attempt) } : {}),
        } as CommandAck;
      },
    },
  });
  return { handle, sent, revisions };
}

test("TEST-26: a headless queue resume sends setAutoDrain WITH a baseRevision (RED before T-493)", async () => {
  const { handle, sent } = continueHandleWith({ revisionAtDecision: 0 });
  await handle.resumeQueue!("s-queue");
  assert.equal(sent.length, 1, "the command actually reached the host");
  assert.equal(sent[0]!.type, "setAutoDrain");
  assert.equal(
    typeof sent[0]!.baseRevision,
    "number",
    "a CAS command without baseRevision throws in the envelope factory and never leaves the window",
  );
});

test("TEST-26: a stale revision converges on the host's own revisionAtDecision", async () => {
  const { handle, sent } = continueHandleWith({
    statuses: ["stale", "stale", "accepted"],
    revisionAtDecision: (n) => n * 7,
  });
  await handle.resumeQueue!("s-queue");
  assert.deepEqual(
    sent.map((s) => s.baseRevision),
    [0, 7, 14],
    "each stale ack re-aims the next attempt at the revision the host reported",
  );
});

test("TEST-26: a host that only ever answers stale is bounded, not retried forever", async () => {
  const { handle, sent } = continueHandleWith({ statuses: ["stale"], revisionAtDecision: () => 5 });
  await assert.rejects(() => handle.resumeQueue!("s-queue"), /stale/);
  assert.equal(sent.length, 3, "the retry loop is bounded at three attempts");
});

test("TEST-26: a refusal from the host is surfaced, never swallowed as success", async () => {
  const { handle } = continueHandleWith({ statuses: ["rejected"] });
  await assert.rejects(() => handle.resumeQueue!("s-queue"), /rejected|reasonCode/);
});
