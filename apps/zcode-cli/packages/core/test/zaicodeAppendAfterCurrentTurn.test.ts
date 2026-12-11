import assert from "node:assert/strict";
import { test } from "node:test";
import {
  drainPendingInput,
  hasInlineGuidePendingInput,
  hasPendingInput,
} from "../src/runtime/methods/steering.js";

// SAIHANDOFF MODE 2 P0 / APPEND_AFTER_CURRENT_TURN.
//
// The operator's mid-turn addition is admitted into the same `pendingInputs`
// array that also carries inline `guide` steering, and the two lanes have
// different owners:
//
//   guide -> consumed by the runtime inside the current turn (tool boundary),
//   queue -> left in place for the Host to promote at the next turn boundary.
//
// A regression here is invisible in the UI: the appending message would simply
// be folded into the running turn (mid-turn model context change, the exact
// interference the operator asked to avoid) instead of arriving afterwards.
// These cases drive the real exported steering functions, so a change to the
// lane split turns them red.

function activeTurn(pendingInputs: any[]): any {
  // Real regular turns are steerable while they run; T-748 gates guide CONSUMPTION
  // on that flag, so the fixture must model it instead of leaving it undefined.
  return { turnId: "turn-1", steerable: true, pendingInputs };
}

function runtime(turn: any): any {
  return {
    activeTurn: turn,
    permissionFullAccessPending: false,
    pendingInputReservations: new Map(),
    pendingInputEdits: new Set<string>(),
    pendingInputDrains: 0,
    logger: { debug() {}, info() {}, warn() {} },
  };
}

function append(text: string, id = "append-1"): any {
  // An ordinary mid-turn send: no commandKind, admitted on the deferred lane.
  return { id, input: text, delivery: "queue", queuedAt: new Date(1) };
}

test("APPEND: the inline drain leaves a queue-delivery addition for the turn boundary", async () => {
  const turn = activeTurn([append("also keep the changelog in English")]);
  const self = runtime(turn);

  const drained = await drainPendingInput.call(self, {
    activeTurn: turn,
    events: [],
    traceContext: { traceId: "t-append" } as any,
  });

  assert.equal(drained, undefined, "a deferred append must not be drained mid-turn");
  assert.equal(turn.pendingInputs.length, 1, "the append stays queued and is not lost");
  assert.equal(turn.pendingInputs[0].input, "also keep the changelog in English");
  assert.equal(self.pendingInputDrains, 0, "no drain cycle was even opened");
});

test("APPEND: an explicit guide is still the inline lane (the two lanes stay distinct)", async () => {
  const guide = { id: "guide-1", input: "steer left", delivery: "guide", queuedAt: new Date(1) };
  const deferred = append("arrive after the turn");
  const turn = activeTurn([deferred, guide]);
  const self = runtime(turn);

  // The inline lane is a real lane, not "nothing is ever steered": the later
  // guide is reachable although an ordinary queue item sits ahead of it.
  assert.equal(hasInlineGuidePendingInput.call(self, turn), true);
  assert.equal(hasPendingInput.call(self, turn), true);

  const deferredOnly = activeTurn([append("only deferred work")]);
  assert.equal(
    hasInlineGuidePendingInput.call(runtime(deferredOnly), deferredOnly),
    false,
    "a deferred append must not be mistaken for a guide",
  );
});

test("APPEND: several additions in one turn keep admission order and none is consumed", async () => {
  const turn = activeTurn([
    append("A", "append-a"),
    append("B", "append-b"),
    append("C", "append-c"),
  ]);
  const self = runtime(turn);

  // The runtime reaches many tool boundaries inside one turn; every one of them
  // must see the same untouched FIFO.
  for (let boundary = 0; boundary < 5; boundary += 1) {
    await drainPendingInput.call(self, {
      activeTurn: turn,
      events: [],
      traceContext: { traceId: `t-${boundary}` } as any,
    });
  }

  assert.deepEqual(
    turn.pendingInputs.map((pendingInput: any) => pendingInput.input),
    ["A", "B", "C"],
    "FIFO preserved, nothing silently applied mid-turn",
  );
  assert.equal(hasInlineGuidePendingInput.call(self, turn), false);
});
