import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { startManualCompact } from "../src/zcode-protocol-v4/commands/handlers/goal-compact.js";

// T-559 (SAIHANDOFF MODE 2, problem B): "the queue is paused" is not one state.
//
// Three producers closed the queue gate without saying who did it:
//   * `stop`            -- an operator gesture, written with no reason at all;
//   * a background compact interrupted mid-flight -- a runtime fact, written
//     with no reason at all;
//   * TurnComplete(cancelled) -- written as `pauseReason: "stopped"` with no
//     origin, so an app exit or a session teardown was displayed as "you
//     stopped the current response" and classified as a permanent decision.
//
// The projection then defaulted every one of them to `manual`/`user`, which is
// the operator-attribution the handoff forbids: the banner cannot say why the
// queue is waiting, and the recovery policy is handed a verdict nobody made.

const SESSION = "s-pause";

function pauseFactsRecorder(): {
  calls: Array<{ autoDrain: boolean; options: any }>;
  app: any;
} {
  const calls: Array<{ autoDrain: boolean; options: any }> = [];
  return { calls, app: {} };
}

function stopFixture(
  calls: Array<{ autoDrain: boolean; options: any }>,
  stopCalls: any[] = [],
): any {
  const record: any = {
    app: {
      sessionId: SESSION,
      runtime: {
        stopActiveForegroundExecution: (options: any) => {
          stopCalls.push(options);
          return { kind: "stopped", foregroundExecutionId: "fg-1" };
        },
        getActiveTurnInfo: () => ({ kind: "prompt" }),
      },
      getQueueLength: () => 1,
      setQueueAutoDrain: async (autoDrain: boolean, options: any) => {
        calls.push({ autoDrain, options });
      },
      readTarget: async () => null,
      updateTargetStatus: async () => null,
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-pause" },
  };
  return {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueLength: () => 1,
    getQueueItem: () => null,
    logger: { info: () => undefined, warn: () => undefined },
    afterLegacyStateMutation: async () => undefined,
  };
}

test("T-559: an operator Stop states that the operator stopped it", async () => {
  const { calls } = pauseFactsRecorder();
  const stopCalls: any[] = [];
  const host = stopFixture(calls, stopCalls);
  await NATIVE_HANDLERS.stop(host, {
    commandId: "cmd-stop",
    clientId: "c",
    sessionId: SESSION,
    type: "stop",
    issuedAt: 1,
    payload: {},
  } as any);
  assert.equal(stopCalls[0]?.operatorStop, true, "the runtime knows this was the operator's Stop");
  assert.equal(calls.length, 1, "the queue gate was closed once");
  assert.equal(calls[0]!.autoDrain, false);
  assert.equal(calls[0]!.options?.pauseReason, "stopped");
  assert.equal(calls[0]!.options?.pauseOrigin, "user");
  assert.equal(calls[0]!.options?.pauseReasonCode, "operator_stopped");
});

test("T-559: an interrupted background compact is a runtime pause, not an operator one", async () => {
  const calls: Array<{ autoDrain: boolean; options: any }> = [];
  const record: any = {
    app: {
      sessionId: SESSION,
      submitPrompt: async () => {
        throw new Error("compact interrupted");
      },
      readTarget: async () => null,
      updateTargetStatus: async () => null,
      getQueueLength: () => 2,
      setQueueAutoDrain: async (autoDrain: boolean, options: any) => {
        calls.push({ autoDrain, options });
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-pause" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueLength: () => 2,
    logger: { info: () => undefined, warn: () => undefined },
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
  };
  await startManualCompact(host, record as any, "cmd-compact");
  for (let i = 0; i < 200 && calls.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(calls.length, 1, "the failed compact closed the gate");
  assert.equal(calls[0]!.options?.pauseOrigin, "system");
  assert.equal(calls[0]!.options?.pauseReason, "system_error");
});

const NOW = 1_700_000_000_000;

/** Admission-shaped queue fact, the same one the CLI really publishes. */
function queuedItemEvent(sessionId: string): SessionEvent {
  return {
    id: "evt-queue-1",
    sessionId,
    type: SessionEventType.TurnSteerQueued,
    timestamp: new Date(NOW),
    sequenceNumber: 1,
    payload: {
      pendingInputId: "qi-1",
      inputId: "input-1",
      queryId: "query-1",
      input: "next task",
      inputPreview: "next task",
      inputSize: 9,
      commandKind: "sendText",
      source: "real_user",
      delivery: "queue",
      targetTurnId: "turn-1",
      queueLength: 1,
      intent: {
        sourceCommandId: "cmd-1",
        queueItemId: "qi-1",
        clientId: "cli",
        kind: "sendText",
        admittedDelivery: "queue",
        requestedDelivery: "queue",
        admissionSeq: 1,
        queuePosition: 0,
        admittedAt: NOW,
        attachmentRefs: [],
        provenance: { sourceCommandId: "cmd-1", queueItemId: "qi-1", clientId: "cli" },
      },
    },
  } as unknown as SessionEvent;
}

function cancelledTurnEvent(sessionId: string, initiator?: "operator"): SessionEvent {
  return {
    id: "evt-turn-cancelled",
    sessionId,
    type: SessionEventType.TurnComplete,
    timestamp: new Date(NOW + 1000),
    sequenceNumber: 5,
    payload: {
      resultType: "cancelled",
      ...(initiator ? { cancellation: { initiator, reason: "operator Stop" } } : {}),
      preserveQueueAutoDrainOnCancel: false,
      pauseReasonCode: "turn_cancelled",
      duration: 10,
    },
  } as unknown as SessionEvent;
}

test("T-559: a cancel that no operator asked for is not attributed to the operator", () => {
  const projection = new ProductProjection(SESSION, "epoch-1");
  // A queued item exists; the turn is cancelled by something that is not a
  // proven operator gesture (app exit / session teardown / system preemption).
  projection.applyEvent(queuedItemEvent(SESSION));
  projection.applyEvent(cancelledTurnEvent(SESSION));
  const queue = projection.getSnapshot().queue;
  assert.equal(queue.autoDrain, false, "the following queue is still held");
  assert.equal(queue.pauseOrigin, "system", "not the operator's decision");
  assert.equal(queue.pauseReason, "error", "a recoverable interruption, not a stop");
  assert.equal(queue.pauseReasonCode, "turn_cancelled", "the pause names its cause");
});

test("T-559: a proven operator Stop is never rewritten into a system pause", () => {
  const projection = new ProductProjection(SESSION, "epoch-1");
  projection.applyEvent(queuedItemEvent(SESSION));
  projection.applyEvent({
    id: "evt-pause-1",
    sessionId: SESSION,
    type: SessionEventType.QueueAutoDrainChanged,
    timestamp: new Date(NOW + 10),
    sequenceNumber: 2,
    payload: {
      autoDrain: false,
      pauseReason: "stopped",
      pauseOrigin: "user",
      pauseReasonCode: "operator_stopped",
    },
  } as SessionEvent);
  projection.applyEvent(cancelledTurnEvent(SESSION));
  const queue = projection.getSnapshot().queue;
  assert.equal(queue.pauseOrigin, "user");
  assert.equal(queue.pauseReason, "stopped");
  assert.equal(queue.pauseReasonCode, "operator_stopped");
});

// SAIHANDOFF MODE-2-3 D1/D2: attribution must describe THIS cancellation.

function activeGoalEvent(sessionId: string): SessionEvent {
  return {
    id: "evt-goal-1",
    sessionId,
    type: SessionEventType.TargetChanged,
    timestamp: new Date(NOW + 5),
    sequenceNumber: 3,
    payload: {
      action: "set",
      target: {
        targetID: "goal-1",
        objective: "ship it",
        summaryTitle: "ship it",
        timeUsedSeconds: 1,
        status: "active",
      },
    },
  } as unknown as SessionEvent;
}

test("T645: a technical cancellation keeps an active goal alive", () => {
  const projection = new ProductProjection(SESSION, "epoch-1");
  projection.applyEvent(activeGoalEvent(SESSION));
  projection.applyEvent(queuedItemEvent(SESSION));
  projection.applyEvent(cancelledTurnEvent(SESSION));
  // SAIHANDOFF MODE-2-3 §12.3: a cancelled turn is not an operator decision,
  // so the objective it was working on must not be reclassified as paused.
  assert.equal(projection.getSnapshot().goal?.status, "active");
});

test("T645: a stale user origin from an earlier episode cannot claim this cancellation", () => {
  const projection = new ProductProjection(SESSION, "epoch-1");
  projection.applyEvent(queuedItemEvent(SESSION));
  // An older episode paused the queue as the operator. The operator then
  // resumed it (autoDrain back on) and a later cancellation arrives for an
  // unrelated technical reason.
  projection.applyEvent({
    id: "evt-pause-old",
    sessionId: SESSION,
    type: SessionEventType.QueueAutoDrainChanged,
    timestamp: new Date(NOW + 10),
    sequenceNumber: 2,
    payload: {
      autoDrain: true,
      pauseReason: "error",
      pauseOrigin: "user",
      pauseReasonCode: "turn_cancelled",
    },
  } as SessionEvent);
  projection.applyEvent(cancelledTurnEvent(SESSION));
  const queue = projection.getSnapshot().queue;
  assert.equal(queue.pauseOrigin, "system", "the stale user origin is not current evidence");
  assert.equal(queue.pauseReason, "error");
  assert.equal(queue.pauseReasonCode, "turn_cancelled");
});

test("T645: the operator's own Stop still pauses the goal it stopped", () => {
  const projection = new ProductProjection(SESSION, "epoch-1");
  projection.applyEvent(activeGoalEvent(SESSION));
  projection.applyEvent(queuedItemEvent(SESSION));
  projection.applyEvent({
    id: "evt-pause-now",
    sessionId: SESSION,
    type: SessionEventType.QueueAutoDrainChanged,
    timestamp: new Date(NOW + 10),
    sequenceNumber: 2,
    payload: {
      autoDrain: false,
      pauseReason: "stopped",
      pauseOrigin: "user",
      pauseReasonCode: "operator_stopped",
    },
  } as SessionEvent);
  projection.applyEvent(cancelledTurnEvent(SESSION, "operator"));
  assert.equal(projection.getSnapshot().goal?.status, "paused");
  // The queue side says "user"; the protocol goal schema (snapshot.ts) uses
  // "operator" for the same attribution. The projection maps between them.
  assert.equal(projection.getSnapshot().goal?.pauseOrigin, "operator");
});
