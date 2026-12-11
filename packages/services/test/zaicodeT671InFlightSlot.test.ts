import assert from "node:assert/strict";
import { test } from "node:test";
import { InFlightOperationSlot } from "../src/zaicode/inflightOperationSlot.js";

/**
 * T-671 D03/D04: a mutating operation that never settles must not own the slot
 * forever. Single-flight while healthy; an abandoned promise is fenced off so a
 * late completion cannot clear or be adopted by its successor; a cooldown makes
 * recovery deliberate instead of a blind retry of an uncertain mutation.
 */

function never(): Promise<void> {
  return new Promise<void>(() => undefined);
}

test("T-671: healthy single-flight joins the same operation", () => {
  let starts = 0;
  const slot = new InFlightOperationSlot(1_000);
  const first = slot.acquire(() => {
    starts++;
    return Promise.resolve();
  });
  const second = slot.acquire(() => {
    starts++;
    return Promise.resolve();
  });
  assert.equal(first, second, "the second caller joins, it does not start");
  assert.equal(starts, 1);
});

test("T-671: a hung operation can be abandoned and no longer owns the slot", () => {
  const slot = new InFlightOperationSlot(1_000, () => 5_000);
  const hung = never();
  slot.acquire(() => hung);
  assert.equal(slot.current, hung);
  assert.equal(slot.abandon(hung), true);
  assert.equal(slot.current, null, "the slot is free of the hung promise");
  assert.equal(slot.coolingDown, true);
});

test("T-671: the cooldown refuses a second mutating start, then allows recovery", () => {
  let now = 10_000;
  const slot = new InFlightOperationSlot(1_000, () => now);
  const hung = never();
  slot.acquire(() => hung);
  slot.abandon(hung);
  assert.equal(slot.acquire(() => Promise.resolve()), null, "no blind retry inside the cooldown");
  now += 1_001;
  const recovered = slot.acquire(() => Promise.resolve());
  assert.ok(recovered, "after the cooldown the slot starts again");
});

test("T-671: a late completion cannot clear the successor that holds the slot", async () => {
  const slot = new InFlightOperationSlot(0);
  let resolveAbandoned: (() => void) | null = null;
  const abandoned = new Promise<void>((resolve) => {
    resolveAbandoned = resolve;
  });
  slot.acquire(() => abandoned);
  slot.abandon(abandoned);

  const successor = new Promise<void>(() => undefined);
  const next = slot.acquire(() => successor);
  assert.equal(slot.current, successor);

  // The abandoned operation finally answers AFTER a successor took the slot.
  resolveAbandoned!();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(slot.current, successor, "the successor still owns the slot");
  assert.ok(next);
});

test("T-671: abandoning a promise the slot does not own is refused", () => {
  const slot = new InFlightOperationSlot(0);
  assert.equal(slot.abandon(never()), false);
});
