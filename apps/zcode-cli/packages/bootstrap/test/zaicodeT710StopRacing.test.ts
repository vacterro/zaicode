// T-710: an operator Stop that races a newly started execution must still
// stick. The renderer sends the execution id it saw; when an automatic
// continuation/retry already started the next one, the old code threw
// guard.stopTargetChanged and did nothing at all -- so the goal stayed open and
// the very next continuation started immediately, which looked like "Stop does
// not stop".
//
// Run: node --import tsx --test test/zaicodeT710StopRacing.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { preemptActiveTurnAndWait } from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";

const SESSION = "s-stop-race";

interface QueueFact {
  autoDrain: boolean;
  options?: { pauseReason?: string; pauseOrigin?: string; pauseReasonCode?: string };
}

function racingStopFixture(
  queueFacts: QueueFact[] = [],
  targetWrites: Array<{ status: string; origin?: string }> = [],
  queueHead: any = null,
): any {
  const runtimeStopCalls: any[] = [];
  const record: any = {
    app: {
      sessionId: SESSION,
      runtime: {
        // The execution the renderer saw (fg-1) is gone; a continuation runs fg-2.
        stopActiveForegroundExecution: (options: any) => {
          runtimeStopCalls.push(options);
          return { kind: "mismatch", activeForegroundExecutionId: "fg-2" };
        },
        getActiveTurnInfo: () => ({ kind: "prompt" }),
      },
      getQueueLength: () => 1,
      setQueueAutoDrain: async (autoDrain: boolean, options: any) => {
        queueFacts.push({ autoDrain, options });
      },
      readTarget: async () => ({ status: "active", targetId: "target-1" }),
      updateTargetStatus: async (status: string, origin?: string) => {
        targetWrites.push({ status, origin });
        return { status, origin };
      },
    },
    activeAbortController: { abort: () => undefined },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-stop-race" },
  };
  return {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueLength: () => 1,
    listQueueItems: () => (queueHead ? [queueHead] : []),
    getQueueItem: () => null,
    logger: { info: () => undefined, warn: () => undefined },
    afterLegacyStateMutation: async () => undefined,
    runtimeStopCalls,
  };
}

const stopEnvelope = (expectedForegroundExecutionId?: string) =>
  ({
    commandId: "cmd-stop-t710",
    clientId: "c",
    sessionId: SESSION,
    type: "stop",
    issuedAt: 1,
    payload: expectedForegroundExecutionId ? { expectedForegroundExecutionId } : {},
  }) as any;

test("T-710 S1: a Stop that races a new execution still holds the queue and pauses the goal", async () => {
  const queueFacts: QueueFact[] = [];
  const targetWrites: Array<{ status: string; origin?: string }> = [];
  const host = racingStopFixture(queueFacts, targetWrites);
  await assert.rejects(
    () => Promise.resolve(NATIVE_HANDLERS.stop(host, stopEnvelope("fg-1"))),
    (error: any) => error?.code === "guard.stopTargetChanged" || /stopTargetChanged/.test(String(error?.message ?? error)),
  );
  assert.equal(queueFacts.length, 1, "the operator's Stop closed the queue gate");
  assert.equal(queueFacts[0]!.autoDrain, false);
  assert.equal(queueFacts[0]!.options?.pauseOrigin, "user");
  assert.equal(queueFacts[0]!.options?.pauseReasonCode, "operator_stopped");
  assert.deepEqual(targetWrites, [{ status: "paused", origin: "operator" }], "the durable goal was paused");
});

test("T-710 S2: without an expected execution id the legacy path still aborts and stops", async () => {
  const queueFacts: QueueFact[] = [];
  const targetWrites: Array<{ status: string; origin?: string }> = [];
  const host = racingStopFixture(queueFacts, targetWrites);
  await NATIVE_HANDLERS.stop(host, stopEnvelope());
  assert.deepEqual(targetWrites[0], { status: "paused", origin: "operator" });
});

test("an attempt-scoped Stop has no effects on a newer foreground execution", async () => {
  const queueFacts: QueueFact[] = [];
  const targetWrites: Array<{ status: string; origin?: string }> = [];
  const host = racingStopFixture(queueFacts, targetWrites);
  const envelope = stopEnvelope("fg-1");
  envelope.payload.onlyIfCurrent = true;
  await assert.rejects(() => Promise.resolve(NATIVE_HANDLERS.stop(host, envelope)), /stopTargetChanged/);
  assert.deepEqual(queueFacts, []);
  assert.deepEqual(targetWrites, []);
});

test("legacy Stop aborts before slow goal storage completes", async () => {
  const host = racingStopFixture();
  const record = host.getRecord(SESSION);
  const controller = new AbortController();
  record.activeAbortController = controller;
  const goal = Promise.withResolvers<{ status: "active"; targetId: string }>();
  record.app.readTarget = () => goal.promise;
  const result = NATIVE_HANDLERS.stop(host, stopEnvelope());
  try {
    assert.equal(controller.signal.aborted, true);
  } finally {
    goal.resolve({ status: "active", targetId: "target-1" });
    await result;
  }
});

test("T-805 S1: Stop holds the operator's own queued prompt instead of sending it next", async () => {
  const queueFacts: QueueFact[] = [];
  const targetWrites: Array<{ status: string; origin?: string }> = [];
  const host = racingStopFixture(queueFacts, targetWrites, {
    queueItemId: "q-user",
    kind: "sendText",
    provenance: { origin: "real_user", source: "operator_ingress", humanAuthored: true },
  });
  await NATIVE_HANDLERS.stop(host, stopEnvelope());
  assert.equal(queueFacts.length, 1, "Stop pauses the queue, the operator's own prompt included");
  assert.equal(
    host.runtimeStopCalls[0]?.preserveQueueAutoDrainOnCancel,
    false,
    "TurnComplete(cancelled) must not keep the queue draining after Stop",
  );
  assert.equal(queueFacts[0]!.autoDrain, false);
  assert.equal(queueFacts[0]!.options?.pauseReason, "stopped");
  assert.equal(queueFacts[0]!.options?.pauseReasonCode, "operator_stopped");
  assert.deepEqual(targetWrites, [{ status: "paused", origin: "operator" }]);
});

test("T-776 S2 / T-805: Stop still holds an automation-class queue head", async () => {
  const queueFacts: QueueFact[] = [];
  const targetWrites: Array<{ status: string; origin?: string }> = [];
  const host = racingStopFixture(queueFacts, targetWrites, {
    queueItemId: "q-auto",
    kind: "sendGoalCommand",
    provenance: { origin: "agent_runtime", source: "goal_autocontinuation" },
  });
  await NATIVE_HANDLERS.stop(host, stopEnvelope());
  assert.equal(queueFacts.length, 1, "automation must stay held by an operator Stop");
  assert.equal(
    host.runtimeStopCalls[0]?.preserveQueueAutoDrainOnCancel,
    false,
    "automation keeps the queue gate closed",
  );
  assert.equal(queueFacts[0]!.autoDrain, false);
  assert.equal(queueFacts[0]!.options?.pauseReasonCode, "operator_stopped");
  assert.deepEqual(targetWrites, [{ status: "paused", origin: "operator" }]);
});

test("T-780: an aborted bootstrap controller does not hold Suuna once the core is idle", async () => {
  const controller = new AbortController();
  controller.abort();
  const record: any = {
    activeAbortController: controller,
    app: {
      sessionId: SESSION,
      runtime: {
        getActiveForegroundExecutionId: () => undefined,
        stopActiveForegroundExecution: () => ({ kind: "idle" }),
      },
    },
    traceContext: { traceId: "trace-t780" },
  };
  const host: any = {
    getRecord: () => record,
    logger: { info: () => undefined, warn: () => undefined },
  };
  const started = Date.now();
  await preemptActiveTurnAndWait(host, record, {
    abortMessage: "v4 sendQueuedNow preempts active turn",
  });
  assert.equal(record.activeAbortController, undefined);
  assert.ok(
    Date.now() - started < 1_000,
    "the aborted bootstrap lock is cleared before the 5s idle deadline",
  );
});
