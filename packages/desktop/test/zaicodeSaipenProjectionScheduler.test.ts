import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeSaipenProjection } from "@zcode/shared";
import {
  ZAICODE_SAIPEN_MIN_REPROJECT_MS,
  ZAICODE_SAIPEN_RUN_TIMEOUT_MS,
  ZaicodeSaipenProjectionScheduler,
} from "../src/main/zaicodeSaipenProjection.js";

/**
 * SRC-610:R006 (performance audit H2): every SAIPEN checkpoint by any agent
 * changed the projection's cache key, and each change spawned a fresh
 * `saipen status --json` (measured 5.8-6.2 CPU-s, 12-33 s wall). The timeout
 * (30 s) was shorter than the measured cold run (33.25 s).
 */

const PROJECT = "V:/project";

function projection(phase: string): ZaicodeSaipenProjection {
  return { phase } as unknown as ZaicodeSaipenProjection;
}

/** A world with a virtual clock: `sleep` resolves only when the test advances time. */
function world() {
  let now = 1_000_000;
  let generation = 0;
  const sleepers: Array<{ at: number; resolve: () => void }> = [];
  const runs: Array<{ key: string; finish: (value: ZaicodeSaipenProjection | null) => void }> = [];
  const runner = {
    key: async () => `state:${generation}`,
    run: () =>
      new Promise<ZaicodeSaipenProjection | null>((resolve) => {
        runs.push({ key: `state:${generation}`, finish: resolve });
      }),
    now: () => now,
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        sleepers.push({ at: now + ms, resolve });
      }),
  };
  return {
    runner,
    runs,
    checkpoint() {
      generation += 1;
    },
    async advance(ms: number) {
      now += ms;
      for (const sleeper of sleepers.splice(0)) {
        if (sleeper.at <= now) sleeper.resolve();
        else sleepers.push(sleeper);
      }
      await settle();
    },
  };
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

test("the run timeout is above the measured 33 s cold run", () => {
  assert.ok(ZAICODE_SAIPEN_RUN_TIMEOUT_MS > 33_250, `${ZAICODE_SAIPEN_RUN_TIMEOUT_MS} ms`);
});

test("a burst of checkpoints after a good answer costs one trailing run, not one per checkpoint", async () => {
  const w = world();
  const scheduler = new ZaicodeSaipenProjectionScheduler(w.runner);

  const first = scheduler.get(PROJECT);
  await settle();
  assert.equal(w.runs.length, 1, "the first answer is not delayed");
  w.runs[0]!.finish(projection("BUILD"));
  assert.equal((await first)?.phase, "BUILD");

  // Five checkpoints, each one followed by the renderer asking again.
  const asks: Array<Promise<ZaicodeSaipenProjection | null>> = [];
  for (let i = 0; i < 5; i += 1) {
    w.checkpoint();
    asks.push(scheduler.get(PROJECT));
    await w.advance(2_000);
  }
  assert.equal(w.runs.length, 1, "no run inside the minimum interval");

  await w.advance(ZAICODE_SAIPEN_MIN_REPROJECT_MS);
  assert.equal(w.runs.length, 2, "one trailing run for the whole burst");
  assert.equal(w.runs[1]!.key, "state:5", "the trailing run reads the files as they are when it starts");
  w.runs[1]!.finish(projection("VERIFY"));
  const answers = await Promise.all(asks);
  assert.deepEqual(
    answers.map((answer) => answer?.phase),
    ["VERIFY", "VERIFY", "VERIFY", "VERIFY", "VERIFY"],
    "every request in the burst gets the newest answer",
  );

  // Unchanged files: the cached answer, no run.
  assert.equal((await scheduler.get(PROJECT))?.phase, "VERIFY");
  assert.equal(w.runs.length, 2);
});

test("a change during a run is projected by one follow-up run after it", async () => {
  const w = world();
  const scheduler = new ZaicodeSaipenProjectionScheduler(w.runner, 0);
  const first = scheduler.get(PROJECT);
  await settle();
  assert.equal(w.runs.length, 1);

  // Same files while running: joins the running run.
  const same = scheduler.get(PROJECT);
  w.checkpoint();
  const newer = scheduler.get(PROJECT);
  const newest = scheduler.get(PROJECT);
  await settle();
  assert.equal(w.runs.length, 1, "nothing starts while a run is going");

  w.runs[0]!.finish(projection("BUILD"));
  assert.equal((await first)?.phase, "BUILD");
  assert.equal((await same)?.phase, "BUILD");
  await settle();
  assert.equal(w.runs.length, 2, "one follow-up run for the change made during the first");
  w.runs[1]!.finish(projection("VERIFY"));
  assert.equal((await newer)?.phase, "VERIFY");
  assert.equal((await newest)?.phase, "VERIFY");
});

test("a failed answer keeps its short retry and is not held to the interval", async () => {
  const w = world();
  const scheduler = new ZaicodeSaipenProjectionScheduler(w.runner);
  const first = scheduler.get(PROJECT);
  await settle();
  w.runs[0]!.finish(null);
  assert.equal(await first, null);

  // Inside the failure retry window the failure is still the answer.
  assert.equal(await scheduler.get(PROJECT), null);
  assert.equal(w.runs.length, 1);

  await w.advance(5_200);
  const retry = scheduler.get(PROJECT);
  await settle();
  assert.equal(w.runs.length, 2, "asked again after the retry window with no file change");
  w.runs[1]!.finish(projection("BUILD"));
  assert.equal((await retry)?.phase, "BUILD");
});

test("a project without STATE is never run", async () => {
  const scheduler = new ZaicodeSaipenProjectionScheduler({
    key: async () => "missing|missing|missing|",
    run: async () => {
      throw new Error("must not run");
    },
    now: () => 0,
    sleep: async () => undefined,
  });
  assert.equal(await scheduler.get(PROJECT), null);
});

test("a throwing key read is no projection, not a rejection", async () => {
  let calls = 0;
  const scheduler = new ZaicodeSaipenProjectionScheduler({
    key: async () => {
      calls += 1;
      if (calls > 1) throw new Error("EBUSY");
      return "state:1";
    },
    run: async () => projection("BUILD"),
    now: () => 0,
    sleep: async () => undefined,
  });
  assert.equal(await scheduler.get(PROJECT), null);
});

test("the final stamp read keeps the pending ticket until the runner takes it", async () => {
  const w = world();
  let reads = 0;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => { resume = resolve; });
  const scheduler = new ZaicodeSaipenProjectionScheduler({
    ...w.runner,
    async key() {
      if (++reads === 2) await gate;
      return "state:1";
    },
  });
  const first = scheduler.get(PROJECT);
  await settle();
  const next = scheduler.get(PROJECT);
  await settle();
  resume();
  await settle();
  assert.equal(w.runs.length, 1);
  w.runs[0]!.finish(projection("BUILD"));
  assert.deepEqual(await first, await next);
});

test("shutdown closes admission and cancels delayed work without waiting for the clock", async () => {
  const w = world();
  const scheduler = new ZaicodeSaipenProjectionScheduler({
    ...w.runner,
    sleep: (_ms, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    }),
  });
  const first = scheduler.get(PROJECT);
  await settle();
  w.runs[0]!.finish(projection("BUILD"));
  await first;
  w.checkpoint();
  const pending = scheduler.get(PROJECT);
  await settle();
  const drain = scheduler.shutdown();
  assert.equal(scheduler.shutdown(), drain);
  assert.equal(await scheduler.get(PROJECT), null);
  await drain;
  assert.equal(await pending, null);
  assert.equal(w.runs.length, 1);
});

test("the last window releases its read and full quit waits for process close even after eviction", async () => {
  const w = world();
  let aborts = 0;
  const scheduler = new ZaicodeSaipenProjectionScheduler({
    ...w.runner,
    run: (_project, signal) => {
      signal.addEventListener("abort", () => { aborts++; }, { once: true });
      return w.runner.run();
    },
  });
  const first = scheduler.get(PROJECT, 1);
  const second = scheduler.get(PROJECT, 2);
  await settle();
  scheduler.syncWindow(1, []);
  scheduler.syncWindow(2, [PROJECT]);
  assert.equal(aborts, 0);
  scheduler.syncWindow(2, []);
  assert.equal(aborts, 1);
  let drained = false;
  const done = scheduler.shutdown().then(() => { drained = true; });
  await settle();
  assert.equal(drained, false);
  w.runs[0]!.finish(projection("BUILD"));
  await done;
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
});

test("eviction during initial stamp lookup prevents launch and permits later reopening", async () => {
  const w = world();
  const scheduler = new ZaicodeSaipenProjectionScheduler(w.runner);
  const dropped = scheduler.get(PROJECT, 1);
  scheduler.syncWindow(1, []);
  await settle();
  assert.equal(w.runs.length, 0);
  assert.equal(await dropped, null);
  const reopened = scheduler.get(PROJECT, 1);
  await settle();
  w.runs[0]!.finish(projection("VERIFY"));
  assert.equal((await reopened)?.phase, "VERIFY");
});
