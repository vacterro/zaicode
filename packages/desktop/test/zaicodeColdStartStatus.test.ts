import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { canRetryDatabaseStartup, type DatabaseStartupState } from "@zcode/shared";
import { DatabaseStartupCoordinator } from "../src/host/databaseStartupCoordinator.js";
import {
  FIRST_STATUS_LIMIT_MS,
  FIRST_STATUS_SLOW_MS,
  watchFirstStatus,
  type StartupStatusWatchScheduler,
} from "../src/host/startupStatusWatch.js";

/**
 * Cold first start (I1, 2026-12-16): on the first launch after an install the
 * host's storage worker sent no status within 30 s and was killed as dead,
 * startup_status_timeout, and nothing but reopening the app recovered it. A
 * worker that has not exited is slow, not dead: these pin that slow is shown and
 * waited out, that only the hard limit ends the wait, and that the limit is a
 * retryable failure the coordinator recovers from on its own.
 */

function clock() {
  let now = 0;
  const timers: { at: number; callback: () => void; cancelled: boolean }[] = [];
  const scheduler: StartupStatusWatchScheduler = {
    schedule: (callback, delayMs) => {
      const timer = { at: now + delayMs, callback, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel: (handle) => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
  };
  return {
    scheduler,
    now: () => now,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const next = timers
          .filter((timer) => !timer.cancelled && timer.at <= until)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        next.cancelled = true;
        now = next.at;
        next.callback();
      }
      now = until;
    },
  };
}

test("a silent worker is reported slow at the soft deadline and is not killed then", () => {
  const time = clock();
  const events: string[] = [];
  watchFirstStatus({
    onSlow: (waited) => events.push(`slow@${waited}`),
    onLimit: (waited) => events.push(`limit@${waited}`),
    now: time.now,
    scheduler: time.scheduler,
  });
  time.advance(FIRST_STATUS_SLOW_MS - 1);
  assert.deepEqual(events, []);
  time.advance(1);
  assert.deepEqual(events, [`slow@${FIRST_STATUS_SLOW_MS}`]);
  time.advance(FIRST_STATUS_LIMIT_MS - FIRST_STATUS_SLOW_MS - 1);
  assert.deepEqual(events, [`slow@${FIRST_STATUS_SLOW_MS}`], "still waiting, no failure");
  time.advance(1);
  assert.deepEqual(events, [`slow@${FIRST_STATUS_SLOW_MS}`, `limit@${FIRST_STATUS_LIMIT_MS}`]);
});

test("a first status after the soft deadline ends the wait without a failure", () => {
  const time = clock();
  const events: string[] = [];
  const watch = watchFirstStatus({
    onSlow: () => events.push("slow"),
    onLimit: () => events.push("limit"),
    now: time.now,
    scheduler: time.scheduler,
  });
  time.advance(45_000);
  watch.received();
  time.advance(FIRST_STATUS_LIMIT_MS * 2);
  assert.deepEqual(events, ["slow"]);
});

test("a prompt first status arms nothing", () => {
  const time = clock();
  const events: string[] = [];
  const watch = watchFirstStatus({
    onSlow: () => events.push("slow"),
    onLimit: () => events.push("limit"),
    now: time.now,
    scheduler: time.scheduler,
  });
  time.advance(500);
  watch.received();
  time.advance(FIRST_STATUS_LIMIT_MS * 2);
  assert.deepEqual(events, []);
});

test("the soft deadline stays where the old hard kill was; the hard limit is well past a measured cold start", () => {
  assert.equal(FIRST_STATUS_SLOW_MS, 30_000);
  // I1 failed at 69 s, a reinstall's first launch took 24.4 s: the limit must
  // be far past both, and finite so a hung worker still ends in a retry.
  assert.ok(FIRST_STATUS_LIMIT_MS >= 120_000 && FIRST_STATUS_LIMIT_MS <= 300_000);
});

test("startup_status_timeout is retryable; transport loss and structural damage stay manual", () => {
  const failed = (errorCode: DatabaseStartupState["errorCode"]) =>
    canRetryDatabaseStartup({ phase: "failed", failedPhase: "preparing_host_storage", errorCode });
  assert.equal(failed("startup_status_timeout"), true);
  assert.equal(failed("transport_closed"), false);
  assert.equal(failed("corrupt"), false);
  assert.equal(failed("checksum_mismatch"), false);
});

test("slow is published while preparing and cleared by the next real report", async () => {
  const published: DatabaseStartupState[] = [];
  let release!: () => void;
  let coordinatorRef!: DatabaseStartupCoordinator;
  const coordinator = new DatabaseStartupCoordinator({
    publish: (state) => published.push(state),
    autoRetry: null,
    prepare: async (report) => {
      report("preparing_host_storage", "checking");
      coordinatorRef.markSlow();
      coordinatorRef.markSlow();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      report("preparing_session_storage", "checking");
    },
  });
  coordinatorRef = coordinator;
  const running = coordinator.start();
  await new Promise((resolve) => setImmediate(resolve));
  const slowStates = published.filter((state) => state.slowSince !== undefined);
  assert.equal(slowStates.length, 1, "marked once, published once");
  assert.equal(slowStates[0]!.phase, "preparing_host_storage");
  release();
  await running;
  const last = published.at(-1)!;
  assert.equal(last.phase, "ready");
  assert.equal(last.slowSince, undefined);
  assert.equal(published.find((state) => state.phase === "preparing_session_storage")?.slowSince, undefined);
});

test("markSlow outside a running preparation publishes nothing", () => {
  const published: DatabaseStartupState[] = [];
  const coordinator = new DatabaseStartupCoordinator({
    publish: (state) => published.push(state),
    prepare: async () => {},
  });
  coordinator.markSlow();
  assert.deepEqual(published, []);
});

test("a status timeout recovers by itself: the coordinator retries it without the operator", async () => {
  const published: DatabaseStartupState[] = [];
  const scheduled: (() => void)[] = [];
  let calls = 0;
  const coordinator = new DatabaseStartupCoordinator({
    publish: (state) => published.push(state),
    scheduler: {
      schedule: (callback) => {
        scheduled.push(callback);
        return callback;
      },
      cancel: () => {},
    },
    prepare: async (report) => {
      calls += 1;
      report("preparing_host_storage", "checking");
      if (calls === 1)
        throw Object.assign(new Error("Storage preparation failed: startup_status_timeout"), {
          kind: "startup_status_timeout",
        });
    },
  });
  await coordinator.start();
  assert.equal(published.at(-1)!.phase, "failed");
  assert.equal(published.at(-1)!.errorCode, "startup_status_timeout");
  assert.equal(scheduled.length, 1, "an automatic retry is armed");
  scheduled.shift()!();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(published.at(-1)!.phase, "ready");
});

test("both preparation workers use the watch, not a bare 30 s kill", () => {
  const source = readFileSync(
    new URL("../src/host/storagePreparationProcesses.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /setTimeout\([^)]*30_000/);
  assert.equal(source.match(/trackWorker\(/g)?.length, 3, "one definition, two workers");
});
