import assert from "node:assert/strict";
import test from "node:test";
import { reservePendingInputById } from "../../core/src/runtime/methods/steering.js";

// T-752: an edit of a queued message fences its promotion. While
// `beginPendingInputEdit` holds the item, neither the guide drain nor the queue
// promotion may reserve it, so a half-applied edit is never delivered.

test("T-752 C4: reservePendingInputById refuses reservation while an edit is in flight (pendingInputEdits fence)", async () => {
  const fakeRuntime = {
    permissionFullAccessPending: false,
    pendingInputReservations: new Map<string, string>(),
    pendingInputEdits: new Set<string>(["queue_editing_1"]),
    activeTurn: {
      turnId: "turn_1",
      pendingInputs: [{ id: "queue_editing_1", turnId: "turn_1" }],
      traceContext: { traceId: "tr_1" },
    },
    sessionId: "sess_edit_fence",
    createEvent: () => ({}),
    appendEvent: async () => undefined,
  };

  const whileEditing = await reservePendingInputById.call(fakeRuntime as never, {
    pendingInputId: "queue_editing_1",
    reservationId: "res_1",
    traceContext: { traceId: "tr_1" } as never,
  });
  assert.equal(whileEditing, false, "reservation must be refused while edit is in flight");
  assert.equal(fakeRuntime.pendingInputReservations.has("queue_editing_1"), false);

  fakeRuntime.pendingInputEdits.delete("queue_editing_1");
  const afterEdit = await reservePendingInputById.call(fakeRuntime as never, {
    pendingInputId: "queue_editing_1",
    reservationId: "res_1",
    traceContext: { traceId: "tr_1" } as never,
  });
  assert.equal(afterEdit, true, "reservation succeeds once edit fence is released");
  assert.equal(fakeRuntime.pendingInputReservations.get("queue_editing_1"), "res_1");
});
