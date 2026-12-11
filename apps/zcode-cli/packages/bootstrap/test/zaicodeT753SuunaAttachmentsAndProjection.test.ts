import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";

test("T-753: promoteQueueItemToGuide maps queue item attachments for cross-turn adoption", async () => {
  const captured: Array<{
    pendingInputId: string;
    delivery: string;
    options: Record<string, unknown>;
  }> = [];
  const host = {
    getRecord: () => ({
      traceContext: { traceId: "trace-t753" },
      app: {
        sessionId: "sess_t753",
        setQueueItemDelivery: async (
          pendingInputId: string,
          delivery: "guide" | "queue",
          options: Record<string, unknown>,
        ) => {
          captured.push({ pendingInputId, delivery, options });
          return "changed" as const;
        },
      },
    }),
    getQueueItem: () => ({
      queueItemId: "queue_att_1",
      kind: "sendText",
      text: "Еще забагован плеер.",
      dispatch: { state: "queued" },
      attachments: [
        {
          ref: "zcode-artifact://att-player-1",
          mime: "image/png",
          fileName: "player-bug.png",
          bytes: 128,
        },
      ],
    }),
  };

  const result = await NATIVE_HANDLERS.promoteQueueItemToGuide(
    host as never,
    {
      sessionId: "sess_t753",
      commandId: "cmd-suuna-att",
      type: "promoteQueueItemToGuide",
      payload: { queueItemId: "queue_att_1" },
    } as never,
  );

  assert.equal(result, undefined);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].pendingInputId, "queue_att_1");
  assert.equal(captured[0].delivery, "guide");
  const attachments = captured[0].options.attachments as Array<{
    type: string;
    filename?: string;
    content?: string;
  }>;
  assert.ok(Array.isArray(attachments) && attachments.length === 1);
  assert.equal(attachments[0].type, "image");
  assert.equal(attachments[0].filename, "player-bug.png");
  assert.equal(attachments[0].content, "zcode-artifact://att-player-1");
});

test("T-753: ProductProjection reflects guide promotion and guide.noActiveTurn fallback visibly", () => {
  const projection = new ProductProjection("sess_t753_proj", "epoch-1", () => 1_700_000_000_000);
  projection.applyEvent({
    id: "ev-1",
    sessionId: "sess_t753_proj",
    sequenceNumber: 1,
    timestamp: new Date(1_700_000_000_000),
    traceId: "trace-1",
    type: SessionEventType.TurnSteerQueued,
    payload: {
      pendingInputId: "queue_1",
      input: "Еще забагован плеер.",
      inputPreview: "Еще забагован плеер.",
      inputSize: 36,
      targetTurnId: "turn_old",
      queueLength: 1,
      delivery: "queue",
    },
  } as any);

  // 1. No-active-turn fallback surfaces fellBack ("Queued for next turn").
  projection.applyEvent({
    id: "ev-2",
    sessionId: "sess_t753_proj",
    sequenceNumber: 2,
    timestamp: new Date(1_700_000_001_000),
    traceId: "trace-1",
    type: SessionEventType.TurnSteerDeliveryChanged,
    payload: {
      pendingInputId: "queue_1",
      targetTurnId: "turn_old",
      requestedDelivery: "guide",
      admittedDelivery: "queue",
      fallbackReasonCode: "guide.noActiveTurn",
    },
  } as any);
  const afterFallback = projection.getSnapshot().queue.items[0];
  assert.equal(afterFallback?.delivery.admitted, "queue");
  assert.equal(afterFallback?.steer?.state, "fellBack");
  assert.equal(afterFallback?.steer?.reasonCode, "guide.noActiveTurn");

  // 2. Subsequent Suuna promotion during a live turn transitions to steering/guide.
  projection.applyEvent({
    id: "ev-3",
    sessionId: "sess_t753_proj",
    sequenceNumber: 3,
    timestamp: new Date(1_700_000_002_000),
    traceId: "trace-1",
    type: SessionEventType.TurnSteerDeliveryChanged,
    payload: {
      pendingInputId: "queue_1",
      targetTurnId: "turn_new",
      requestedDelivery: "guide",
      admittedDelivery: "guide",
    },
  } as any);
  const afterPromote = projection.getSnapshot().queue.items[0];
  assert.equal(afterPromote?.delivery.admitted, "guide");
  assert.equal(afterPromote?.steer?.state, "steering");
});
