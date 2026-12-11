import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  classifyQueueCancelAck,
  classifyQueueLifecycleRaceAck,
  isQueueItemGoneAck,
  lifecycleStateFromDisposition,
  queueCancelInlineNotice,
  queueCancelNeedsReconcile,
  queueCancelNeedsReport,
  resolveQueueItemLifecycleState,
} from "../src/v4/queueCancelDisposition.js";

/**
 * T-750: queue absence is not consumption. The old UI turned
 * `noop + queue.itemMissing` into a repeated "already consumed by the model"
 * toast; the durable ledger now supplies the real disposition and expected
 * lifecycle races stay silent.
 */

test("T-750: the cancel ACK maps to the authoritative disposition", () => {
  assert.equal(classifyQueueCancelAck({ status: "accepted" }), "cancelled");
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.alreadyCancelled" }),
    "already-cancelled",
  );
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.alreadyConsumed" }),
    "consumed",
  );
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.dispatchInProgress" }),
    "dispatching",
  );
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.alreadyDiscarded" }),
    "discarded",
  );
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.deliveryFailed" }),
    "failed",
  );
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.dispositionUnknown" }),
    "unknown",
  );
  assert.equal(classifyQueueCancelAck({ status: "rejected" }), "refused");
});

test("T-750: the legacy queue.itemMissing code is UNKNOWN, never consumed", () => {
  assert.equal(
    classifyQueueCancelAck({ status: "noop", reasonCode: "queue.itemMissing" }),
    "unknown",
    "absence from the queue does not prove the model received the message",
  );
  assert.equal(
    queueCancelNeedsReconcile(classifyQueueCancelAck({ status: "noop", reasonCode: "queue.itemMissing" })),
    true,
  );
});

test("T-750: only a real boundary refusal reports; lifecycle races stay silent", () => {
  for (const disposition of [
    "cancelled",
    "already-cancelled",
    "consumed",
    "dispatching",
    "discarded",
    "failed",
    "unknown",
  ] as const) {
    assert.equal(queueCancelNeedsReport(disposition), false, disposition);
  }
  assert.equal(queueCancelNeedsReport("refused"), true);
});

test("T-750: a stale edit/cancel target is recognised without a popup", () => {
  for (const reasonCode of [
    "queue.itemMissing",
    "queue.alreadyConsumed",
    "queue.alreadyCancelled",
    "queue.dispatchInProgress",
    "queue.alreadyDiscarded",
    "queue.deliveryFailed",
  ]) {
    assert.equal(isQueueItemGoneAck({ status: "noop", reasonCode }), true, reasonCode);
  }
  assert.equal(isQueueItemGoneAck({ status: "noop", reasonCode: "queue.dispositionUnknown" }), false);
  assert.equal(isQueueItemGoneAck({ status: "rejected", reasonCode: "queue.itemMissing" }), false);
  assert.equal(queueCancelNeedsReconcile("failed"), true);
});

test("T-750: all 8 lifecycle states are distinguished cleanly", () => {
  const baseItem = {
    queueItemId: "q1",
    dispatch: { state: "queued" },
    delivery: { admitted: "guide" },
    steer: { state: "steering" },
  };
  assert.equal(resolveQueueItemLifecycleState(baseItem), "pending");
  assert.equal(
    resolveQueueItemLifecycleState({ ...baseItem, delivery: { admitted: "queue" } }),
    "deferred",
  );
  assert.equal(
    resolveQueueItemLifecycleState({
      ...baseItem,
      delivery: { admitted: "guide", fallbackReasonCode: "guide.turnNotSteerable" },
    }),
    "deferred",
  );
  assert.equal(
    resolveQueueItemLifecycleState(baseItem, { editingQueueItemId: "q1" }),
    "editing",
  );
  assert.equal(
    resolveQueueItemLifecycleState({ ...baseItem, dispatch: { state: "promoting" } }),
    "dispatching",
  );
  assert.equal(lifecycleStateFromDisposition("consumed"), "consumed");
  assert.equal(lifecycleStateFromDisposition("cancelled"), "cancelled");
  assert.equal(lifecycleStateFromDisposition("already-cancelled"), "cancelled");
  assert.equal(lifecycleStateFromDisposition("failed"), "failed");
  assert.equal(lifecycleStateFromDisposition("unknown"), "unknown");
});

test("T-750: Edit, Suuna and SendNow classify lifecycle races without conflating real refusals", () => {
  assert.equal(classifyQueueLifecycleRaceAck({ status: "accepted" }), null);
  assert.equal(
    classifyQueueLifecycleRaceAck({ status: "noop", reasonCode: "queue.alreadyConsumed" }),
    "consumed",
  );
  assert.equal(
    classifyQueueLifecycleRaceAck({ status: "noop", reasonCode: "queue.alreadyCancelled" }),
    "already-cancelled",
  );
  assert.equal(
    classifyQueueLifecycleRaceAck({ status: "noop", reasonCode: "queue.deliveryFailed" }),
    "failed",
  );
  assert.equal(
    classifyQueueLifecycleRaceAck({ status: "noop", reasonCode: "queue.dispositionUnknown" }),
    "unknown",
  );
  assert.equal(
    classifyQueueLifecycleRaceAck({ status: "rejected", reasonCode: "guard.queueItemReserved" }),
    "dispatching",
  );
  assert.equal(
    classifyQueueLifecycleRaceAck({ status: "rejected", reasonCode: "guard.queueItemNotGuideable" }),
    null,
  );
  assert.equal(
    classifyQueueLifecycleRaceAck({
      status: "rejected",
      reasonCode: "guard.recognizedContinueSaipenOperator",
    }),
    null,
  );
});

test("T-750: inline notices are truthful and deduplicated by key", () => {
  assert.equal(queueCancelInlineNotice("already-cancelled"), null);
  assert.equal(queueCancelInlineNotice("cancelled"), null);
  // T-779: consumed is an expected race; the stale row reconciles silently.
  assert.equal(queueCancelInlineNotice("consumed"), null);
  assert.match(queueCancelInlineNotice("dispatching")?.message ?? "", /being delivered/);
  assert.match(queueCancelInlineNotice("failed")?.message ?? "", /could not be delivered/);
  assert.match(queueCancelInlineNotice("unknown")?.message ?? "", /could not be confirmed/);
  assert.notEqual(
    queueCancelInlineNotice("dispatching")?.key,
    queueCancelInlineNotice("failed")?.key,
  );
});

test("T-750: SessionPane no longer claims consumption from queue absence", () => {
  const pane = readFileSync(join(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");
  assert.ok(
    !pane.includes("chat.queue.alreadyConsumed"),
    "the false already-consumed toast is gone",
  );
  assert.ok(
    !pane.includes("already consumed by the model and cannot be recalled"),
    "the false claim text is gone",
  );
  assert.ok(pane.includes("classifyQueueCancelAck"), "the ACK is classified by disposition");
  assert.ok(pane.includes("queueCancelNeedsReport"), "only boundary refusals report");
  assert.ok(pane.includes("pendingDeleteQueueItemIdsRef"), "rapid duplicate cancels are guarded");
  assert.ok(pane.includes("v4-queue-lifecycle-notice"), "the compact inline status exists");
  assert.ok(pane.includes("queueCancelNeedsReconcile"), "stale projections reconcile");
  assert.ok(pane.includes("isQueueItemGoneAck"), "stale edit targets settle silently");
  assert.ok(pane.includes("settleQueueLifecycleRace(\"edit\""), "Edit uses shared lifecycle race settlement");
  assert.ok(pane.includes("settleQueueLifecycleRace(\"guide\""), "Suuna uses shared lifecycle race settlement");
  assert.ok(pane.includes("settleQueueLifecycleRace(\"sendNow\""), "Queue promotion uses shared lifecycle race settlement");
  assert.ok(
    pane.includes("if (disposition === \"already-cancelled\") reconcileQueueProjection(queueItemId)"),
    "already-cancelled ghost rows reconcile",
  );

  const dispositions = readFileSync(
    join(import.meta.dirname, "../src/v4/queueCancelDisposition.ts"),
    "utf8",
  );
  for (const code of [
    "queue.alreadyConsumed",
    "queue.alreadyCancelled",
    "queue.alreadyDiscarded",
    "queue.dispatchInProgress",
    "queue.deliveryFailed",
    "queue.dispositionUnknown",
    "queue.itemMissing",
  ]) {
    assert.ok(dispositions.includes(code), `${code} is classified`);
  }
});

test("T-750: the Host answers cancel from the durable ledger", () => {
  const handler = readFileSync(
    join(
      import.meta.dirname,
      "../../../apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/queue.ts",
    ),
    "utf8",
  );
  assert.ok(handler.includes("getSessionInputDisposition"), "the durable disposition hook is used");
  for (const code of [
    "queue.alreadyConsumed",
    "queue.alreadyCancelled",
    "queue.alreadyDiscarded",
    "queue.dispatchInProgress",
    "queue.deliveryFailed",
    "queue.dispositionUnknown",
  ]) {
    assert.ok(handler.includes(code), `${code} is produced from the ledger`);
  }
});
