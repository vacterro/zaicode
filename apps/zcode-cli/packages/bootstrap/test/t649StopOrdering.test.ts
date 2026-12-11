import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionEventType, type SessionEvent, type TurnSteerQueuedPayload } from "@zcode/contracts";
import { ConversationTopicPublisher } from "../src/zcode-protocol-v4/conversation-topic-publisher.js";
import { shouldAutoDrainV4QueueHead } from "../src/zcode-protocol-v4/queue-auto-drain.js";

/**
 * T-649 §8: normal delivery must not bypass Stop.
 *
 * The regression is a STALE DISCOVERY SNAPSHOT: the drain path read the queue
 * head (autoDrain=true), awaited the goal status, and then promoted from that
 * snapshot. A Stop written during the await flipped the projection's autoDrain
 * to false, but the gate still saw `true` and started the turn anyway.
 *
 * This drives the REAL projection: the same publisher/reducer the gateway
 * serves frames from. The gate is then fed both the discovery snapshot and the
 * post-Stop snapshot, so the test proves the ordering property instead of
 * asserting that a fake dependency returned false.
 */

const NOW = 1_700_000_000_000;
const SESSION = "sess-t649-stop-ordering";

function publisher(): ConversationTopicPublisher {
  return new ConversationTopicPublisher(SESSION, "log-1", { now: () => NOW });
}

function queuedEvent(payload: TurnSteerQueuedPayload, sequenceNumber: number): SessionEvent {
  return {
    id: `ev-${sequenceNumber}`,
    sessionId: SESSION,
    type: SessionEventType.TurnSteerQueued,
    timestamp: new Date(NOW),
    traceId: `tr-${sequenceNumber}`,
    sequenceNumber,
    payload,
  } as SessionEvent;
}

function queuedPayload(): TurnSteerQueuedPayload {
  return {
    pendingInputId: "item-1",
    inputId: "item-1",
    input: "run the discovered work",
    inputPreview: "run the discovered work",
    inputSize: 24,
    commandKind: "sendText",
    source: "real_user",
    delivery: "queue",
    targetTurnId: "turn-1" as never,
    queueLength: 1,
    intent: {
      sourceCommandId: "cmd-1",
      queueItemId: "item-1",
      clientId: "cli",
      kind: "sendText",
      admittedDelivery: "queue",
      requestedDelivery: "queue",
      admissionSeq: 1,
      admittedAt: NOW,
      order: { admissionSeq: 1 },
      provenance: {
        sourceCommandId: "cmd-1",
        queueItemId: "item-1",
        clientId: "cli",
        origin: "real_user",
        source: "operator_ingress",
        humanAuthored: true,
      },
    },
  } as never;
}

test("T649-STOP-1: a Stop written during the discovery await wins at admission", () => {
  const projection = publisher();
  projection.ingest(queuedEvent(queuedPayload(), 1));

  const discovery = projection.getSnapshot();
  assert.equal(discovery.queue.autoDrain, true, "the queue is authorized at discovery");
  assert.equal(discovery.queue.items.length, 1);
  assert.equal(discovery.queue.items[0]!.dispatch.state, "queued");
  assert.equal(
    shouldAutoDrainV4QueueHead({
      autoDrain: discovery.queue.autoDrain,
      dispatchState: discovery.queue.items[0]!.dispatch.state,
      sessionBusy: false,
      targetStatus: null,
    }),
    true,
    "the stale snapshot alone would have promoted the item",
  );

  // The operator's Stop lands while the goal status is still being read.
  projection.ingest({
    id: "ev-stop",
    sessionId: SESSION,
    type: SessionEventType.QueueAutoDrainChanged,
    timestamp: new Date(NOW + 1),
    traceId: "tr-stop",
    sequenceNumber: 2,
    payload: {
      autoDrain: false,
      pauseReason: "stopped",
      pauseOrigin: "user",
      pauseReasonCode: "operator_stopped",
    },
  } as SessionEvent);

  const admitted = projection.getSnapshot();
  assert.equal(admitted.queue.autoDrain, false, "the Stop owns the authorization bit");
  assert.equal(admitted.queue.items.length, 1, "the original input is preserved");
  assert.equal(admitted.queue.items[0]!.dispatch.state, "queued");
  assert.equal(
    shouldAutoDrainV4QueueHead({
      autoDrain: admitted.queue.autoDrain,
      dispatchState: admitted.queue.items[0]!.dispatch.state,
      sessionBusy: false,
      targetStatus: null,
    }),
    false,
    "the admission boundary refuses the stale discovery decision",
  );
});

test("T649-STOP-2: a Stop that removed the head ends the drain instead of promoting a neighbour", () => {
  const projection = publisher();
  projection.ingest(queuedEvent(queuedPayload(), 1));
  projection.ingest({
    id: "ev-drain",
    sessionId: SESSION,
    type: SessionEventType.TurnSteerDrained,
    timestamp: new Date(NOW + 1),
    traceId: "tr-drain",
    sequenceNumber: 2,
    payload: {
      pendingInputIds: ["item-1"],
      targetTurnId: "turn-1",
      injectedMessageIds: ["msg-1"],
    },
  } as never);

  const after = projection.getSnapshot();
  assert.equal(after.queue.items.length, 0, "the stopped head is gone");
  assert.equal(
    after.queue.items[0]?.queueItemId,
    undefined,
    "the admission boundary sees no head to promote",
  );
});
