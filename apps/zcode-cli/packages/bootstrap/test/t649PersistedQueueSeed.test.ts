import assert from "node:assert/strict";
import test from "node:test";
import type { SessionInputRecord } from "@zcode/contracts";
import { planPersistedQueueSeed } from "../src/zcode-protocol-v4/persisted-queue-seed.js";
import { ConversationTopicPublisher } from "../src/zcode-protocol-v4/conversation-topic-publisher.js";

/**
 * T-649 §7: the cold seed reconstructs the AUTHORIZED execution intent from the
 * durable ledger, not merely the visible text. Delivery lane, order, kind,
 * attachments, model/mode overrides, provenance and tool restrictions travel
 * with the row; an unreadable row is reported by its absence, never invented.
 */

function record(
  id: string,
  sequence: number,
  overrides: {
    delivery?: "startNow" | "guide" | "queue";
    intent?: Record<string, unknown> | null;
    text?: string;
  } = {},
): SessionInputRecord {
  const delivery = overrides.delivery ?? "queue";
  const intent =
    overrides.intent === null
      ? undefined
      : {
          sourceCommandId: `cmd-${id}`,
          queueItemId: id,
          clientId: "cli",
          kind: "sendText",
          admissionSeq: sequence,
          admittedAt: 1_000 + sequence,
          requestedDelivery: delivery,
          admittedDelivery: delivery,
          order: { admissionSeq: sequence },
          provenance: {
            sourceCommandId: `cmd-${id}`,
            origin: "real_user",
            source: "operator_ingress",
            humanAuthored: true,
          },
          ...overrides.intent,
        };
  return {
    id,
    sessionID: "sess-seed" as never,
    kind: "sendText",
    delivery,
    payload: {
      text: overrides.text ?? `text ${id}`,
      ...(intent ? { conversationInputIntent: intent } : {}),
    },
    admittedSequence: sequence,
    status: "admitted",
    time: { created: 1_000 + sequence, updated: 1_000 + sequence },
  };
}

test("T649-P1: every admitted lane reconstructs as one ordinary queued turn", () => {
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [
      record("item_queue", 1),
      record("item_guide", 2, { delivery: "guide" }),
      record("item_now", 3, { delivery: "startNow" }),
    ],
    projectedItemIds: [],
  });
  assert.equal(seed.seeded, 3);
  assert.equal(seed.events.length, 3);
  assert.deepEqual(
    seed.events.map((event) => event.type),
    ["turn_steer_queued", "turn_steer_queued", "turn_steer_queued"],
  );
  const payloads = seed.events.map((event) => event.payload as Record<string, any>);
  assert.deepEqual(
    payloads.map((payload) => payload.pendingInputId),
    ["item_queue", "item_guide", "item_now"],
    "admitted_sequence is the FIFO order",
  );
  for (const payload of payloads) {
    assert.equal(payload.delivery, "queue", "the native replay contract is queue semantics");
    assert.equal(payload.intent.admittedDelivery, "queue");
  }
  assert.equal(
    payloads[1]!.intent.requestedDelivery,
    "guide",
    "what the operator asked for is preserved",
  );
});

test("T649-P2: the durable intent survives, including overrides and restrictions", () => {
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [
      record("item_rich", 1, {
        text: "  implement   the\nthing  ",
        intent: {
          kind: "sendGoalCommand",
          attachments: [{ kind: "image", path: "art/one.png", mime: "image/png" }],
          modelSelection: { model: "quality-max" },
          mode: "build",
          toolDisallowlist: ["dangerous-tool"],
          provenance: {
            sourceCommandId: "cmd-item_rich",
            origin: "real_user",
            source: "operator_ingress",
            humanAuthored: true,
            attachmentSource: "original-bytes",
          },
        },
      }),
    ],
    projectedItemIds: [],
  });
  assert.equal(seed.seeded, 1);
  const payload = seed.events[0]!.payload as Record<string, any>;
  assert.equal(payload.input, "  implement   the\nthing  ", "the original text is not rewritten");
  assert.equal(payload.inputPreview, "implement the thing");
  assert.equal(payload.commandKind, "sendGoalCommand");
  assert.deepEqual(payload.intent.modelSelection, { model: "quality-max" });
  assert.equal(payload.intent.mode, "build");
  assert.deepEqual(payload.intent.toolDisallowlist, ["dangerous-tool"]);
  assert.deepEqual(payload.intent.attachmentRefs, [
    { kind: "image", path: "art/one.png", mime: "image/png" },
  ]);
  assert.equal(payload.intent.provenance.attachmentSource, "original-bytes");
  assert.equal(payload.intent.admissionSeq, 1);
});

test("T649-P3: a partial projection recovers the missing head and restores FIFO order", () => {
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [record("item_old", 1), record("item_new", 2)],
    projectedItemIds: ["item_new"],
  });
  assert.equal(seed.seeded, 1, "only the missing row is re-emitted");
  const types = seed.events.map((event) => event.type);
  assert.deepEqual(types, ["turn_steer_queued", "turn_steer_reordered"]);
  const reordered = seed.events[1]!.payload as Record<string, any>;
  assert.deepEqual(reordered.orderedPendingInputIds, ["item_old", "item_new"]);
});

test("T649-P4: an operator reorder (queuePosition) outranks admission order", () => {
  const inputs = [
    record("item_a", 1, { intent: { order: { admissionSeq: 1, queuePosition: 1 } } }),
    record("item_b", 2, { intent: { order: { admissionSeq: 2, queuePosition: 0 } } }),
  ];
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs,
    projectedItemIds: [],
  });
  assert.deepEqual(
    seed.events
      .filter((event) => event.type === "turn_steer_queued")
      .map((event) => (event.payload as Record<string, any>).pendingInputId),
    ["item_b", "item_a"],
  );
});

test("T649-P5: an already-complete projection seeds nothing", () => {
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [record("item_a", 1), record("item_b", 2)],
    projectedItemIds: ["item_a", "item_b"],
  });
  assert.equal(seed.seeded, 0);
  assert.deepEqual(seed.events, []);
});

test("T649-P6: a row without a readable intent is left visible, not invented", () => {
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [record("item_broken", 1, { intent: null }), record("item_ok", 2)],
    projectedItemIds: [],
  });
  assert.equal(seed.seeded, 1);
  const payloads = seed.events
    .filter((event) => event.type === "turn_steer_queued")
    .map((event) => event.payload as Record<string, any>);
  assert.deepEqual(
    payloads.map((payload) => payload.pendingInputId),
    ["item_ok"],
  );
  assert.equal(seed.events.length, 1, "no reorder hint naming the unreadable row");
  assert.deepEqual(
    seed.unresolved,
    ["item_broken"],
    "the unreadable row is named instead of disappearing silently",
  );
});

test("T649-P7: an input removed before restart is not resurrected", () => {
  const removed = { ...record("item_removed", 1), status: "cancelled" as const };
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [removed, record("item_live", 2)],
    projectedItemIds: [],
  });
  assert.equal(seed.seeded, 1);
  assert.deepEqual(
    seed.events
      .filter((event) => event.type === "turn_steer_queued")
      .map((event) => (event.payload as Record<string, any>).pendingInputId),
    ["item_live"],
  );
});

test("T649-P10: a typed compact command keeps its kind through the cold seed", () => {
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [record("item_compact", 1, { intent: { kind: "compact" } })],
    projectedItemIds: [],
  });
  const payload = seed.events[0]!.payload as Record<string, any>;
  assert.equal(payload.commandKind, "compact");
  assert.equal(payload.intent.kind, "compact");
  assert.equal(payload.delivery, "queue");
});

test("T649-P8: the planned events drive the REAL projection into ledger FIFO order", () => {
  const publisher = new ConversationTopicPublisher("sess-seed", "log-seed", {
    now: () => 1_700_000_000_000,
  });
  const a = record("item_a", 1, { intent: { order: { admissionSeq: 1, queuePosition: 1 } } });
  const b = record("item_b", 2, { intent: { order: { admissionSeq: 2, queuePosition: 0 } } });
  const seed = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [a, b],
    projectedItemIds: [],
  });
  for (const event of seed.events) publisher.ingest(event);
  const snapshot = publisher.getSnapshot();
  assert.deepEqual(
    snapshot.queue.items.map((item) => item.queueItemId),
    ["item_b", "item_a"],
    "the operator's queuePosition order survives the reducer",
  );
  assert.equal(snapshot.queue.autoDrain, true, "seeding does not pause the queue");
});

test("T649-P9: an input admitted during reconstruction is seeded next, without reordering", () => {
  const publisher = new ConversationTopicPublisher("sess-seed", "log-seed", {
    now: () => 1_700_000_000_000,
  });
  const a = record("item_a", 1);
  const b = record("item_b", 2);
  const first = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [a, b],
    projectedItemIds: [],
  });
  for (const event of first.events) publisher.ingest(event);

  const afterFirst = publisher.getSnapshot();
  const c = record("item_c", 3);
  const second = planPersistedQueueSeed({
    sessionId: "sess-seed",
    inputs: [a, b, c],
    projectedItemIds: afterFirst.queue.items.map((item) => item.queueItemId),
  });
  for (const event of second.events) publisher.ingest(event);

  const afterSecond = publisher.getSnapshot();
  assert.deepEqual(
    afterSecond.queue.items.map((item) => item.queueItemId),
    ["item_a", "item_b", "item_c"],
    "the concurrent admission lands at its admitted position",
  );
});
