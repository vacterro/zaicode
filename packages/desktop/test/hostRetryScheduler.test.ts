import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HostRetrySchedulerError,
  createHostRetryScheduler,
} from "../src/main/hostRetryScheduler.js";
import type { ZaicodeHostRetryReport } from "@zcode/shared";

/**
 * SRC-372/T-520 P0-D: retry deadlines used to live in React effects, so a
 * hidden or reloaded renderer decided whether the retry happened. These tests
 * pin the Host as the owner of the deadline: durable across restart, one owner
 * per due episode, and fail-closed when its state cannot be trusted.
 */

function retryFile(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), "zaicode-host-retry-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "zaicode-host-retry-episodes.json");
}

function clock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (value: number) => {
      current = value;
    },
  };
}

const REPORT: ZaicodeHostRetryReport = {
  projectKey: "proj_retry",
  sessionId: "sess_retry",
  commandId: "auto-goal:1",
  reason: "provider timeout",
  failureKind: "transient",
  baseDelayMs: 1_000,
};

test("a transient failure is scheduled by the Host with bounded backoff", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });

  const first = scheduler.reportFailure(REPORT);
  assert.equal(first.episode.status, "scheduled");
  assert.equal(first.episode.attempts, 1);
  assert.equal(first.episode.nextAt, time.now() + 1_000, "the Host owns the deadline");

  time.advance(1_000);
  const second = scheduler.reportFailure(REPORT);
  assert.equal(second.repeated, true, "the same episode is not duplicated");
  assert.equal(second.episode.attempts, 2);
  assert.equal(second.episode.nextAt, time.now() + 2_000, "the wait doubles");
});

test("a provider Retry-After lengthens the wait instead of being ignored", (t) => {
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: clock().now });
  const scheduled = scheduler.reportFailure({
    ...REPORT,
    failureKind: "rate_limit",
    retryAfterMs: 90_000,
  });
  assert.ok(scheduled.episode.nextAt >= 1_000_000 + 90_000);
});

test("a permanent refusal is blocked, never retried", (t) => {
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: clock().now });
  const blocked = scheduler.reportFailure({ ...REPORT, failureKind: "permanent" });
  assert.equal(blocked.episode.status, "blocked");
  assert.equal(scheduler.nextDeadline(), null, "a blocked episode owns no timer");
});

test("the attempt budget stops an endless retry loop", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  let last = scheduler.reportFailure({ ...REPORT, maxAttempts: 2 });
  const originalDateNow = Date.now;
  try {
    time.advance(10_000);
    last = scheduler.reportFailure({ ...REPORT, maxAttempts: 2 });
  } finally {
    Date.now = originalDateNow;
  }
  assert.equal(last.episode.attempts, 2);
  assert.equal(last.episode.status, "blocked");
});

test("a restarted Host restores the deadline instead of restarting the wait", (t) => {
  const filePath = retryFile(t);
  const time = clock();
  const first = createHostRetryScheduler({ filePath, now: time.now, hostGeneration: "host-1" });
  const scheduled = first.reportFailure(REPORT);

  const restarted = createHostRetryScheduler({ filePath, now: time.now, hostGeneration: "host-2" });
  assert.equal(restarted.nextDeadline(), scheduled.episode.nextAt);
  assert.equal(restarted.list().length, 1, "no duplicate episode after restart");
});

test("one due episode has exactly one claimer and an owner-fenced settle", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  const scheduled = scheduler.reportFailure(REPORT);

  assert.throws(
    () => scheduler.claim(scheduled.episode.episodeId, "window-1"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_EPISODE_NOT_DUE",
    "a renderer cannot dispatch before the Host deadline",
  );

  time.advance(1_000);
  const claimed = scheduler.claim(scheduled.episode.episodeId, "window-1");
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.ownerId, "window-1");
  assert.throws(
    () => scheduler.claim(scheduled.episode.episodeId, "window-2"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_CLAIMED_BY_OTHER_OWNER",
    "two windows must not dispatch one due retry",
  );
  assert.throws(
    () => scheduler.settle(scheduled.episode.episodeId, "window-2"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_CLAIMED_BY_OTHER_OWNER",
  );
  assert.equal(scheduler.settle(scheduled.episode.episodeId, "window-1").status, "settled");
});

test("a terminal execution settles every pending retry of that session", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  scheduler.reportFailure(REPORT);
  scheduler.reportFailure({ ...REPORT, sessionId: "sess_other" });

  const settled = scheduler.settleSession(REPORT.sessionId, "execution succeeded");
  assert.equal(settled.length, 1);
  assert.equal(settled[0]?.status, "settled");
  assert.equal(
    scheduler.list().filter((episode) => episode.sessionId === "sess_other")[0]?.status,
    "scheduled",
    "another session keeps its episode",
  );
});

test("a stop cancels the episode so it cannot fire later", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  const scheduled = scheduler.reportFailure(REPORT);
  assert.equal(scheduler.cancel(scheduled.episode.episodeId, "user stop").status, "cancelled");
  time.advance(60_000);
  assert.equal(scheduler.nextDeadline(), null);
});

test("corrupt Host retry state fails closed instead of scheduling blind", (t) => {
  const filePath = retryFile(t);
  writeFileSync(filePath, "{ not json", "utf8");
  const scheduler = createHostRetryScheduler({ filePath, now: clock().now });
  assert.throws(
    () => scheduler.reportFailure(REPORT),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_STATE_UNAVAILABLE",
  );
  assert.equal(readFileSync(filePath, "utf8"), "{ not json", "the evidence stays untouched");
});

test("the Host timer announces a due episode once while no renderer is active", (t) => {
  const clock = hostClock();
  const timers = hostTimers(clock);
  const due: string[] = [];
  const scheduler = createHostRetryScheduler({
    filePath: retryFile(t),
    now: clock.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onDue: (episode) => due.push(episode.episodeId),
  });
  scheduler.reportFailure({ ...REPORT, baseDelayMs: 5 });
  scheduler.start();
  clock.advance(5);
  timers.fire();
  assert.equal(due.length, 1, "the Host, not a React effect, woke the retry");
  scheduler.stop();
});

test("a due episode nobody claims is redelivered on a bounded cadence, never on 0 ms", (t) => {
  const clock = hostClock();
  const timers = hostTimers(clock);
  const due: string[] = [];
  const scheduler = createHostRetryScheduler({
    filePath: retryFile(t),
    now: clock.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    redeliverMs: 5_000,
    onDue: (episode) => due.push(episode.episodeId),
  });
  const scheduled = scheduler.reportFailure(REPORT);
  scheduler.start();
  clock.advance(1_000);
  timers.fire();
  assert.equal(due.length, 1, "the deadline is announced at once");

  for (let elapsed = 0; elapsed < 120_000; elapsed += 1_000) {
    clock.advance(1_000);
    timers.fire();
  }
  // Every 5 s of emptiness is exactly one re-announcement: work is not lost
  // (a reloaded renderer still hears it) and the Host never spins.
  assert.equal(due.length, 25, "one announcement per redelivery window");
  assert.ok(
    timers.waits.every((wait) => wait > 0),
    "no zero-delay timer backs the wake-ups",
  );
  assert.ok(timers.waits.length <= due.length + 1, "wake-ups stay proportional to deliveries");
  scheduler.stop();

  // The durable episode is still schedulable, so a late renderer can claim it.
  assert.equal(scheduler.list()[0]?.status, "scheduled", "an unclaimed due episode stays live");
  assert.equal(scheduler.claim(scheduled.episode.episodeId, "late-window").status, "claimed");
});

test("an overdue restart announces once, then remains claimable without a zero-delay loop", (t) => {
  const filePath = retryFile(t);
  const clock = hostClock();
  const scheduled = createHostRetryScheduler({ filePath, now: clock.now }).reportFailure(REPORT);
  clock.advance(2_000);

  const timers = hostTimers(clock);
  const due: string[] = [];
  const restarted = createHostRetryScheduler({
    filePath,
    now: clock.now,
    hostGeneration: "host-after-restart",
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    redeliverMs: 5_000,
    onDue: (episode) => due.push(episode.episodeId),
  });
  restarted.start();
  timers.fire();

  assert.deepEqual(timers.waits, [0, 5_000], "one immediate recovery, then positive cadence");
  assert.equal(timers.callbacks, 1, "the overdue recovery wakes exactly once");
  assert.deepEqual(due, [scheduled.episode.episodeId]);
  assert.equal(
    restarted.claim(scheduled.episode.episodeId, "late-window").status,
    "claimed",
    "the durable due work remains claimable after restart",
  );
  assert.throws(
    () => restarted.claim(scheduled.episode.episodeId, "other-window"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_CLAIMED_BY_OTHER_OWNER",
  );
  clock.advance(60_000);
  timers.fire();
  assert.equal(timers.callbacks, 1, "claim cancels the pending redelivery wake-up");
  restarted.stop();
});

test("an abandoned claim becomes schedulable again once its lease lapses", (t) => {
  const filePath = retryFile(t);
  const time = clock();
  const timers = hostTimers(time);
  const due: string[] = [];
  const scheduler = createHostRetryScheduler({
    filePath,
    now: time.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    redeliverMs: 5_000,
    claimLeaseMs: 30_000,
    onDue: (episode) => due.push(episode.episodeId),
  });
  const scheduled = scheduler.reportFailure(REPORT);
  scheduler.start();
  time.advance(1_000);
  timers.fire();
  const waitsAtClaim = timers.waits.length;
  const claimed = scheduler.claim(scheduled.episode.episodeId, "window-1");
  assert.equal(claimed.status, "claimed");
  assert.equal(
    timers.waits[waitsAtClaim],
    30_000,
    "the Host arms itself a wake-up at the claim's own lease boundary",
  );

  // "window-1" dies without any teardown signal: no destroyed event, no settle.
  time.advance(29_000);
  assert.equal(
    scheduler.list()[0]?.status,
    "claimed",
    "inside the lease the dispatch is still owned",
  );
  time.advance(1_000);
  timers.fire();

  assert.equal(
    scheduler.list()[0]?.status,
    "scheduled",
    "an abandoned claim returns to the due set without a teardown event",
  );
  assert.equal(scheduler.list()[0]?.ownerId, null, "no dead owner keeps the episode");
  assert.ok(
    (scheduler.list()[0]?.nextAt ?? Number.POSITIVE_INFINITY) <= time.now(),
    "recovery is immediate, not at the lost deadline",
  );
  assert.equal(
    due[due.length - 1],
    scheduled.episode.episodeId,
    "the recovered work is announced again",
  );

  // Exactly one live owner claims it next; a third is refused, so recovery never
  // hands one episode to two renderers.
  assert.equal(scheduler.claim(scheduled.episode.episodeId, "window-2").status, "claimed");
  assert.throws(
    () => scheduler.claim(scheduled.episode.episodeId, "window-3"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_CLAIMED_BY_OTHER_OWNER",
    "exactly-once claim still holds against the same lease",
  );
  scheduler.stop();
});

test("a live owner keeps its episode past the lease instead of losing it", (t) => {
  const filePath = retryFile(t);
  const time = clock();
  const timers = hostTimers(time);
  const scheduler = createHostRetryScheduler({
    filePath,
    now: time.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    claimLeaseMs: 30_000,
    ownerAlive: (ownerId) => ownerId === "window-1",
    onDue: () => undefined,
  });
  const scheduled = scheduler.reportFailure(REPORT);
  scheduler.start();
  time.advance(1_000);
  const claimed = scheduler.claim(scheduled.episode.episodeId, "window-1");
  assert.equal(claimed.status, "claimed");

  // The owner renews by claiming its own episode again inside the lease.
  time.advance(10_000);
  const renewed = scheduler.claim(scheduled.episode.episodeId, "window-1");
  assert.equal(renewed.status, "claimed", "a live owner keeps the episode");
  assert.equal(renewed.ownerId, "window-1");

  // Past the original expiry window the episode is still owned: renewal worked.
  time.advance(25_000);
  assert.equal(scheduler.list()[0]?.status, "claimed");
  assert.throws(
    () => scheduler.claim(scheduled.episode.episodeId, "window-2"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_CLAIMED_BY_OTHER_OWNER",
    "another window cannot take a live owner's episode",
  );
  scheduler.stop();
});

test("a Host restart requeues every durable claim it inherited", (t) => {
  const filePath = retryFile(t);
  const time = clock();
  const first = createHostRetryScheduler({
    filePath,
    now: time.now,
    hostGeneration: "host-1",
  });
  const scheduled = first.reportFailure(REPORT);
  time.advance(1_000);
  first.claim(scheduled.episode.episodeId, "window-1");

  const restartedTimers = hostTimers(time);
  const due: string[] = [];
  const restarted = createHostRetryScheduler({
    filePath,
    now: time.now,
    hostGeneration: "host-2",
    setTimeout: restartedTimers.setTimeout,
    clearTimeout: restartedTimers.clearTimeout,
    redeliverMs: 5_000,
    onDue: (episode) => due.push(episode.episodeId),
  });
  restarted.start();
  const inherited = restarted.list()[0];
  assert.equal(inherited?.status, "scheduled", "an inherited claim is dead on arrival");
  assert.equal(inherited?.ownerId, null, "the previous Host's owner cannot survive");
  assert.ok((inherited?.nextAt ?? Number.POSITIVE_INFINITY) <= time.now());
  restartedTimers.fire();
  assert.deepEqual(due, [scheduled.episode.episodeId], "the recovered work is announced");
  assert.equal(
    restarted.claim(scheduled.episode.episodeId, "window-2").ownerId,
    "window-2",
    "exactly one live owner claims it",
  );
  restarted.stop();
});

test("a dead renderer's claim is reconciled so the retry is not lost", (t) => {
  const clock = hostClock();
  const timers = hostTimers(clock);
  const due: string[] = [];
  const scheduler = createHostRetryScheduler({
    filePath: retryFile(t),
    now: clock.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    onDue: (episode) => due.push(episode.episodeId),
  });
  const scheduled = scheduler.reportFailure(REPORT);
  scheduler.start();
  clock.advance(1_000);
  timers.fire();
  scheduler.claim(scheduled.episode.episodeId, "window-1");

  // "window-1" reloads or crashes: its claim is reconciled away.
  const waitsBeforeRecovery = timers.waits.length;
  const reconciled = scheduler.reconcileOwner("window-1", "renderer destroyed");
  assert.deepEqual(
    reconciled.map((episode) => episode.episodeId),
    [scheduled.episode.episodeId],
  );
  assert.equal(reconciled[0]?.status, "scheduled", "the claim returns to the due set");
  assert.equal(reconciled[0]?.ownerId, null, "no dead owner keeps the episode");
  assert.ok(
    (reconciled[0]?.nextAt ?? Number.POSITIVE_INFINITY) <= clock.now(),
    "recovery is immediate, not at the old deadline",
  );
  assert.equal(scheduler.nextDeadline(), reconciled[0]?.nextAt);

  assert.equal(timers.waits[waitsBeforeRecovery], 0, "one immediate recovery wake-up");

  timers.fire();
  assert.deepEqual(
    due,
    [scheduled.episode.episodeId, scheduled.episode.episodeId],
    "the recovered work is announced again",
  );

  // Exactly one live owner claims it next; a third is refused.
  assert.equal(scheduler.claim(scheduled.episode.episodeId, "window-2").status, "claimed");
  assert.throws(
    () => scheduler.claim(scheduled.episode.episodeId, "window-3"),
    (error: unknown) =>
      error instanceof HostRetrySchedulerError && error.code === "RETRY_CLAIMED_BY_OTHER_OWNER",
    "recovery must not hand the episode to two owners at once",
  );
  scheduler.stop();
});

test("a live owner's claim survives another owner's reconciliation", (t) => {
  const clock = hostClock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: clock.now });
  const first = scheduler.reportFailure(REPORT);
  const second = scheduler.reportFailure({ ...REPORT, sessionId: "sess_retry_live" });
  clock.advance(1_000);
  scheduler.claim(first.episode.episodeId, "window-1");
  scheduler.claim(second.episode.episodeId, "window-2");

  const reconciled = scheduler.reconcileOwner("window-1", "renderer destroyed");
  assert.equal(reconciled.length, 1, "only the dead owner's claims are reconciled");
  assert.equal(scheduler.list()[0]?.status, "scheduled");
  assert.equal(
    scheduler.list().find((episode) => episode.episodeId === second.episode.episodeId)?.status,
    "claimed",
    "another window's claim is untouched",
  );
});

test("a reconciled claim stays recovered across a Host restart", (t) => {
  const filePath = retryFile(t);
  const clock = hostClock();
  const first = createHostRetryScheduler({ filePath, now: clock.now, hostGeneration: "host-1" });
  const scheduled = first.reportFailure(REPORT);
  clock.advance(1_000);
  first.claim(scheduled.episode.episodeId, "window-1");
  first.reconcileOwner("window-1", "renderer destroyed");

  const restarted = createHostRetryScheduler({
    filePath,
    now: clock.now,
    hostGeneration: "host-2",
  });
  assert.equal(
    restarted.list()[0]?.status,
    "scheduled",
    "the durable recovery is not undone by restart",
  );
  assert.ok((restarted.nextDeadline() ?? Number.POSITIVE_INFINITY) <= clock.now());
  assert.equal(restarted.claim(scheduled.episode.episodeId, "window-2").ownerId, "window-2");
});

// ── SRC-385/T-539: a terminal settles only the work it actually ran ──────────

test("a scoped terminal does not settle retry work reported after it ended", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  const before = scheduler.reportFailure(REPORT);
  time.set(1_000_500);
  // A newer failure of the same session, reported after the execution ended:
  // the operator still expects this retry to run.
  const after = scheduler.reportFailure({ ...REPORT, commandId: "auto-goal:2" });
  assert.equal(after.episode.status, "scheduled");

  const settled = scheduler.settleSession(
    REPORT.sessionId,
    "execution succeeded",
    REPORT.projectKey,
    {
      terminalAt: 1_000_250,
      ownerId: "window-9",
    },
  );
  assert.deepEqual(
    settled.map((episode) => episode.episodeId),
    [before.episode.episodeId],
    "only the work that existed when the execution ended is closed",
  );

  const survivor = scheduler.list().find((episode) => episode.commandId === "auto-goal:2");
  assert.equal(survivor?.status, "scheduled", "newer retry work survives a stale terminal");
  assert.equal(scheduler.nextDeadline(), after.episode.nextAt, "the survivor still owns a timer");
});

test("a scoped terminal does not close another owner's live dispatch", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  const scheduled = scheduler.reportFailure(REPORT);
  time.advance(1_000);
  assert.equal(scheduler.claim(scheduled.episode.episodeId, "window-2").status, "claimed");

  // The execution that ended belonged to window-1; window-2 is mid-dispatch of
  // this very episode and must keep it.
  const settled = scheduler.settleSession(
    REPORT.sessionId,
    "execution succeeded",
    REPORT.projectKey,
    {
      terminalAt: time.now(),
      ownerId: "window-1",
    },
  );
  assert.deepEqual(settled, [], "another owner's dispatch is not this terminal's work");

  const episode = scheduler.list()[0];
  assert.equal(episode?.status, "claimed");
  assert.equal(episode?.ownerId, "window-2", "the dispatch survives the terminal");
  assert.equal(
    scheduler.settle(scheduled.episode.episodeId, "window-2").status,
    "settled",
    "its own owner still settles it",
  );
});

test("a scoped terminal closes its own owner's retry work", (t) => {
  const time = clock();
  const scheduler = createHostRetryScheduler({ filePath: retryFile(t), now: time.now });
  const scheduled = scheduler.reportFailure(REPORT);
  time.advance(1_000);
  assert.equal(scheduler.claim(scheduled.episode.episodeId, "window-1").status, "claimed");

  const settled = scheduler.settleSession(
    REPORT.sessionId,
    "execution succeeded",
    REPORT.projectKey,
    {
      terminalAt: time.now(),
      ownerId: "window-1",
    },
  );
  assert.deepEqual(
    settled.map((episode) => episode.status),
    ["settled"],
    "the terminal's own work is closed, not preserved past the run it ended",
  );
});

function hostClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

/** Injected timers that queue callbacks instead of using the real event loop. */
function hostTimers(host: { now: () => number }) {
  const waits: number[] = [];
  let nextId = 1;
  let callbacks = 0;
  const pending: Array<{ id: number; at: number; run: () => void }> = [];
  const setTimeout = ((run: () => void, ms: number) => {
    waits.push(ms);
    const id = nextId++;
    pending.push({ id, at: host.now() + ms, run });
    return id;
  }) as unknown as typeof setTimeout;
  const clearTimeout = ((handle: number) => {
    const index = pending.findIndex((entry) => entry.id === handle);
    if (index !== -1) pending.splice(index, 1);
  }) as unknown as typeof globalThis.clearTimeout;
  const fire = () => {
    const at = host.now();
    const ready = pending.filter((entry) => entry.at <= at);
    const future = pending.filter((entry) => entry.at > at);
    pending.splice(0, pending.length, ...future);
    for (const entry of ready) {
      callbacks += 1;
      entry.run();
    }
  };
  return {
    waits,
    setTimeout,
    clearTimeout,
    fire,
    get callbacks() {
      return callbacks;
    },
  };
}
