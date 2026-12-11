import assert from "node:assert/strict";
import test from "node:test";
import { DirectorInferenceWorkers, disposeDirectorInferenceWorkerBounded } from "../src/zaicode/zaicodeDirectorWorkerCleanup.js";

const noSleep = async () => {};

test("W1. SAIHANDOFF-6 §7: persistent termination failure is bounded and reported truthfully", async () => {
  const attemptsSeen: number[] = [];
  const failures: Array<[number, unknown]> = [];
  const outcome = await disposeDirectorInferenceWorkerBounded({
    dispose: async () => {
      attemptsSeen.push(1);
      throw new Error("taskkill failed: access denied");
    },
    attempts: 3,
    sleep: noSleep,
    onAttemptFailed: (attempt, error) => failures.push([attempt, error]),
  });
  assert.equal(outcome.confirmed, false, "an unconfirmed tree is never reported as clean");
  assert.deepEqual(outcome.failedAttempts, [1, 2, 3], "exactly the bounded attempts ran");
  assert.equal(attemptsSeen.length, 3, "the loop never retries past its bound");
  assert.equal(failures.length, 3);
  assert.match(String(failures[0]![1]), /taskkill failed/);
});

test("W2. SAIHANDOFF-6 §7: a never-settling disposal is cut by the attempt deadline", async () => {
  const outcome = await disposeDirectorInferenceWorkerBounded({
    dispose: () => new Promise<void>(() => {}),
    attempts: 2,
    attemptDeadlineMs: 20,
    retryDelayMs: 1,
    sleep: noSleep,
  });
  assert.equal(outcome.confirmed, false);
  assert.deepEqual(outcome.failedAttempts, [1, 2], "a hanging dispose cannot hang the cleanup forever");
});

test("W3. SAIHANDOFF-6 §7: a recoverable cleanup confirms without spending the whole budget", async () => {
  let calls = 0;
  const outcome = await disposeDirectorInferenceWorkerBounded({
    dispose: async () => {
      calls += 1;
      if (calls === 1) throw new Error("transient");
    },
    attempts: 3,
    sleep: noSleep,
  });
  assert.equal(outcome.confirmed, true);
  assert.deepEqual(outcome.failedAttempts, [1]);
  assert.equal(calls, 2, "a confirmed cleanup stops retrying immediately");
});

test("W4. SAIHANDOFF-6 §7: retry backoff is bounded, not an unbounded spin", async () => {
  const sleeps: number[] = [];
  const outcome = await disposeDirectorInferenceWorkerBounded({
    dispose: async () => {
      throw new Error("persistent failure");
    },
    attempts: 3,
    retryDelayMs: 5_000,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.deepEqual(sleeps, [5_000, 5_000], "no sleep after the final failed attempt");
  assert.equal(outcome.confirmed, false);
});

test("unresolved disposals retain their workers and late termination releases exactly one", async () => {
  const calls = new Map<number, number>();
  const signals = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  const pool = new DirectorInferenceWorkers(() => {}, { attempts: 2, attemptDeadlineMs: 8, retryDelayMs: 0 });
  const workers = signals.map((signal, i) => pool.admit(String(i), () => ({
    disposeAllAndWait: () => { calls.set(i, (calls.get(i) ?? 0) + 1); return signal.promise; },
  })));
  const outcomes = await Promise.all(workers.map((worker) => pool.cleanup(worker)));
  assert.ok(outcomes.every((outcome) => !outcome.confirmed));
  // SAIHANDOFF XXVI §1: the per-operation worker ceiling is gone. A worker
  // exists for exactly one admitted operation, so unresolved disposals keep
  // THEIR workers, but they no longer refuse unrelated admission.
  assert.equal([...pool.managers()].length, 4, "every unresolved disposal retains its worker");
  signals[1]!.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual([...pool.managers()], [workers[0], workers[2], workers[3]]);
  pool.admit("replacement", () => ({ disposeAllAndWait: async () => {} }));
  assert.equal([...pool.managers()].length, 4, "the replacement is admitted without a capacity refusal");
  await assert.rejects(pool.shutdown(), /Unconfirmed Director workers: 0, 2, 3/);
  assert.deepEqual([...calls.values()], [1, 1, 1, 1]);
  signals.forEach((signal) => signal.resolve());
  await pool.shutdown();
  assert.equal([...pool.managers()].length, 0);
  assert.throws(() => pool.admit("late", () => workers[0]!), /shutting down/);
});

test("reconciliation after a rejected disposal recovers the slot", async () => {
  let attempts = 0;
  const pool = new DirectorInferenceWorkers(() => {}, { attempts: 1, attemptDeadlineMs: 100, retryDelayMs: 0 });
  const owner = pool.admit("failed", () => ({ disposeAllAndWait: async () => {
    if (++attempts === 1) throw new Error("unconfirmed");
  } }));
  assert.equal((await pool.cleanup(owner)).confirmed, false);
  const sibling = pool.admit("healthy", () => ({ disposeAllAndWait: async () => {} }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual([...pool.managers()], [sibling]);
  assert.equal(attempts, 2);
  await pool.shutdown();
});
