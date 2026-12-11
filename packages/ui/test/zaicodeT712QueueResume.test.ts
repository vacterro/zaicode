// T-712: the paused-queue Continue must always finish and must recover from a
// stale local revision, instead of leaving the button disabled and the send
// error standing.
//
// Run: node --import tsx --test test/zaicodeT712QueueResume.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeZaicodeQueueManualResume } from "../src/zaicode/zaicodeQueueAutoResume.js";

const SESSION = "sess-t712";

function dispatcher(acks: Array<{ status: string; reasonCode?: string; revisionAtDecision?: number; message?: string }>) {
  const calls: Array<{ revision?: number }> = [];
  return {
    calls,
    dispatchCommand: (
      _type: "setAutoDrain",
      _payload: { autoDrain: boolean },
      _sessionId: string,
      revision?: number,
    ) => {
      calls.push({ revision });
      const next = acks.shift() ?? { status: "accepted" };
      return Promise.resolve(next);
    },
  };
}

test("T-712 Q1: an accepted resume needs one dispatch and reports accepted", async () => {
  const { calls, dispatchCommand } = dispatcher([{ status: "accepted" }]);
  const ack = await executeZaicodeQueueManualResume({ sessionId: SESSION, revision: 4, dispatchCommand });
  assert.equal(ack.status, "accepted");
  assert.deepEqual(calls, [{ revision: 4 }]);
});

test("T-712 Q2: a stale resume retries against the Host's own revision", async () => {
  const { calls, dispatchCommand } = dispatcher([
    { status: "stale", revisionAtDecision: 9 },
    { status: "accepted" },
  ]);
  const ack = await executeZaicodeQueueManualResume({ sessionId: SESSION, revision: 4, dispatchCommand });
  assert.equal(ack.status, "accepted");
  assert.deepEqual(calls, [{ revision: 4 }, { revision: 9 }], "the retry uses revisionAtDecision");
});

test("T-712 Q3: a guard refusal is final for that click, never retried", async () => {
  const { calls, dispatchCommand } = dispatcher([
    { status: "stale", reasonCode: "guard.recognizedContinueAuthorizationExpired", revisionAtDecision: 9 },
  ]);
  const ack = await executeZaicodeQueueManualResume({ sessionId: SESSION, revision: 4, dispatchCommand });
  assert.equal(ack.status, "stale");
  assert.equal(ack.reasonCode, "guard.recognizedContinueAuthorizationExpired");
  assert.equal(calls.length, 1, "an authority-stale ack has no safe retry base");
});

test("T-712 Q4: a Host that never answers yields an explicit timeout ack", async () => {
  const { dispatchCommand } = dispatcher([]);
  const ack = await executeZaicodeQueueManualResume({
    sessionId: SESSION,
    revision: 4,
    timeoutMs: 20,
    dispatchCommand: () => new Promise(() => undefined),
  });
  assert.equal(ack.status, "timeout");
  assert.equal(ack.reasonCode, "queue.resume.timeout");
});

test("T-712 Q5: repeated stale acks stop at the bounded attempt count and surface the last ack", async () => {
  const { calls, dispatchCommand } = dispatcher([
    { status: "stale", revisionAtDecision: 10 },
    { status: "stale", revisionAtDecision: 11 },
    { status: "stale", revisionAtDecision: 12 },
    { status: "accepted" },
  ]);
  const ack = await executeZaicodeQueueManualResume({
    sessionId: SESSION,
    revision: 4,
    attempts: 3,
    dispatchCommand,
  });
  assert.equal(ack.status, "stale");
  assert.equal(ack.revisionAtDecision, 12);
  assert.equal(calls.length, 3, "never loops forever on a moving revision");
});
