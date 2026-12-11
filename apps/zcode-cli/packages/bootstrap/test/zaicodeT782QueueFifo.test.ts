import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionEventType, type SessionEvent, type TurnSteerQueuedPayload } from "@zcode/contracts";
import { ConversationTopicPublisher } from "../src/zcode-protocol-v4/conversation-topic-publisher.js";

/**
 * T-782: the live projection must keep FIFO when admission payloads carry a
 * stale/duplicate `queueLength`. The captured queue had two operator items
 * admitted 9s apart, both reporting queueLength 1, and both projected
 * `queuePosition: 0`; the later item could then be promoted ahead of the
 * earlier one. A missing explicit position belongs at the tail, and the
 * admission sequence breaks the tie (the durable seed already says this).
 */

const NOW = 1_700_000_000_000;
const SESSION = "sess-t782-queue-fifo";

function publisher(): ConversationTopicPublisher {
  return new ConversationTopicPublisher(SESSION, "log-1", { now: () => NOW });
}

function queuedEvent(payload: TurnSteerQueuedPayload, sequenceNumber: number): SessionEvent {
  return {
    id: `ev-${sequenceNumber}`,
    sessionId: SESSION,
    type: SessionEventType.TurnSteerQueued,
    timestamp: new Date(NOW + sequenceNumber),
    traceId: `tr-${sequenceNumber}`,
    sequenceNumber,
    payload,
  } as SessionEvent;
}

function queuedPayload(
  queueItemId: string,
  admissionSeq: number,
  queueLength: number,
): TurnSteerQueuedPayload {
  return {
    pendingInputId: queueItemId,
    inputId: queueItemId,
    input: `prompt ${queueItemId}`,
    inputPreview: `prompt ${queueItemId}`,
    inputSize: 12,
    commandKind: "sendText",
    source: "real_user",
    delivery: "queue",
    targetTurnId: "turn-1" as never,
    queueLength,
    intent: {
      sourceCommandId: `cmd-${queueItemId}`,
      queueItemId,
      clientId: "cli",
      kind: "sendText",
      admittedDelivery: "queue",
      requestedDelivery: "queue",
      admissionSeq,
      admittedAt: NOW,
      order: { admissionSeq },
      provenance: {
        sourceCommandId: `cmd-${queueItemId}`,
        queueItemId,
        clientId: "cli",
        origin: "real_user",
        source: "operator_ingress",
        humanAuthored: true,
      },
    },
  } as never;
}

test("T-782: two admissions with the same stale queueLength keep FIFO positions", () => {
  const projection = publisher();
  projection.ingest(queuedEvent(queuedPayload("item-a", 1, 1), 1));
  projection.ingest(queuedEvent(queuedPayload("item-b", 2, 1), 2));

  const items = projection.getSnapshot().queue.items;
  assert.equal(items.length, 2);
  assert.equal(items[0]!.queueItemId, "item-a");
  assert.equal(items[1]!.queueItemId, "item-b");
  assert.equal(items[0]!.order.queuePosition, 0);
  assert.equal(
    items[1]!.order.queuePosition,
    1,
    "the later admission belongs at the tail even when the payload queueLength is stale",
  );
});
