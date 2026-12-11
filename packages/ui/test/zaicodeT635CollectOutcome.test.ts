import assert from "node:assert/strict";
import test from "node:test";

// T-635: a generation with a terminal SAIPEN outcome is never collected again.
// The guard itself must own that rule; "ready" in the OUTBOX is not eligibility.

const store = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => {
    store.set(key, value);
  },
  removeItem: (key: string) => {
    store.delete(key);
  },
};

const { ZaicodeOutboxCollectGuard } = await import("../src/zaicode/zaicodeSubOutbox.js");

function packageOf(producer: string, generation: string) {
  return {
    id: `${producer}-${generation}`,
    producer,
    generation,
    status: "ready" as const,
    title: "package",
  };
}

test("T635: INTEGRATED stops further automatic and manual collection of that generation", async () => {
  store.clear();
  const guard = new ZaicodeOutboxCollectGuard();
  const sent: string[] = [];
  const packages = [packageOf("saiwiki", "g1")];
  const first = await guard.collect("ws", packages, (command) => {
    sent.push(command);
    return true;
  });
  assert.deepEqual(first, ["saiwiki"]);
  guard.recordCollectOutcome("ws", "saiwiki", "g1", { status: "INTEGRATED", reason: null });
  const second = await guard.collect("ws", packages, (command) => {
    sent.push(command);
    return true;
  }, true);
  assert.deepEqual(second, []);
  assert.equal(sent.length, 1, "a consumed generation is never re-sent");
});

test("T635: STALE waits for a new generation instead of retrying the same bytes", async () => {
  store.clear();
  const guard = new ZaicodeOutboxCollectGuard();
  let sends = 0;
  const stale = [packageOf("saitranslate", "old")];
  await guard.collect("ws", stale, () => {
    sends += 1;
    return true;
  });
  guard.recordCollectOutcome("ws", "saitranslate", "old", { status: "STALE", reason: null });
  const again = await guard.collect("ws", stale, () => {
    sends += 1;
    return true;
  });
  assert.deepEqual(again, []);
  assert.equal(sends, 1);
  const fresh = await guard.collect("ws", [packageOf("saitranslate", "new")], () => {
    sends += 1;
    return true;
  });
  assert.deepEqual(fresh, ["saitranslate"], "a new generation is eligible again");
  assert.equal(sends, 2);
});

test("T635: a non-terminal outcome keeps the generation available", async () => {
  store.clear();
  const guard = new ZaicodeOutboxCollectGuard();
  let sends = 0;
  const packages = [packageOf("saiwiki", "g9")];
  await guard.collect("ws", packages, () => {
    sends += 1;
    return true;
  });
  guard.recordCollectOutcome("ws", "saiwiki", "g9", { status: "NOT_READY", reason: null });
  const again = await guard.collect("ws", packages, () => {
    sends += 1;
    return true;
  }, true);
  assert.deepEqual(again, ["saiwiki"]);
  assert.equal(sends, 2);
});
