import assert from "node:assert/strict";
import test from "node:test";
import {
  appendTurnOutcomeEvent,
  createTurnAbortScope,
  createTurnFailureError,
  createTurnStopError,
} from "../src/runtime/helpers/turn-errors.js";
import {
  beginForegroundExecution,
  stopActiveForegroundExecution,
} from "../src/runtime/methods/runtime-command-queue.js";

// T-823: a cancelled turn used to say only "cancelled". The event and the log
// line now name who asked for it, why, when, and whether the queue goes on.

const trace = { traceId: "trace-t823", spanId: "span-t823" } as any;

async function outcome(abortReason: unknown, preserveQueueAutoDrainOnCancel = false) {
  const events: any[] = [];
  const logs: any[] = [];
  const controller = new AbortController();
  const scope = createTurnAbortScope(controller.signal);
  controller.abort(abortReason);
  const runtime: any = {
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async () => {},
    logger: { error: (_message: string, _error: unknown, context: unknown) => logs.push(context) },
  };
  await appendTurnOutcomeEvent(runtime, {
    coreError: createTurnFailureError(new Error("stream ended"), scope.signal, "Turn execution failed"),
    abortSignal: scope.signal,
    events,
    durationMs: 1,
    turnPhase: "model",
    traceContext: trace,
    fallbackMessage: "Turn execution failed",
    logEvent: "turn.failed",
    logLabel: "Turn",
    preserveQueueAutoDrainOnCancel,
  });
  return { payload: events[0].payload, log: logs[0] };
}

test("T-823: the cancelled turn records its initiator, reason and request time", async () => {
  const before = Date.now();
  const { payload, log } = await outcome(createTurnStopError("operator", "v4 session stopped"));
  assert.equal(payload.resultType, "cancelled");
  assert.equal(payload.cancellation.initiator, "operator");
  assert.equal(payload.cancellation.reason, "v4 session stopped");
  assert.ok(payload.cancellation.requestedAt >= before);
  assert.equal(log.cancelInitiator, "operator");
  assert.equal(log.queueContinues, false);
});

test("T-823: an unlabelled abort is never attributed to the operator", async () => {
  const stopped = await outcome(new Error("ZCode Protocol runtime stopping"));
  assert.deepEqual(stopped.payload.cancellation, {
    initiator: "host",
    reason: "ZCode Protocol runtime stopping",
  });
  const bare = await outcome("interrupted");
  assert.deepEqual(bare.payload.cancellation, { initiator: "host", reason: "unlabelled abort" });
});

test("T-823: the log line carries the queue's continuation decision", async () => {
  const { log } = await outcome(createTurnStopError("preemption", "send now"), true);
  assert.equal(log.cancelInitiator, "preemption");
  assert.equal(log.queueContinues, true);
});

test("T-823: the runtime stop funnel labels operator, preemption and host stops", () => {
  const initiatorOf = (options: object) => {
    const runtime: any = { logger: {}, sessionId: "sess_t823" };
    const state = beginForegroundExecution.call(runtime, {
      id: "cmd-1",
      mode: "prompt",
      traceContext: trace,
    } as any);
    stopActiveForegroundExecution.call(runtime, options);
    clearTimeout(state.abortReleaseTimer);
    return (state.controller.signal.reason as any).zcodeTurnStop.initiator;
  };
  assert.equal(initiatorOf({ operatorStop: true }), "operator");
  assert.equal(initiatorOf({ preemption: true }), "preemption");
  assert.equal(initiatorOf({ reason: "Protocol runtime stopping" }), "host");
});
