import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHostSweepScheduler } from "../src/main/hostSweepScheduler.js";

/**
 * SRC-373/T-522: the autonomous sweep used to be a React `setInterval`, which a
 * hidden or reloaded window stretched or dropped. The Host now owns the cadence
 * with a durable deadline, so a restart resumes it and an overdue deadline fires
 * immediately instead of waiting a fresh interval.
 */

function sweepFile(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), "zaicode-host-sweep-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "zaicode-host-sweep.json");
}

function clock(start = 1_000_000) {
  let current = start;
  return { now: () => current, advance: (ms: number) => (current += ms) };
}

test("the Host owns the cadence and persists its next deadline", (t) => {
  const filePath = sweepFile(t);
  const time = clock();
  const due: number[] = [];
  const scheduler = createHostSweepScheduler({
    filePath,
    intervalMs: 15_000,
    now: time.now,
    onDue: ({ tick }) => due.push(tick),
  });

  const started = scheduler.start();
  scheduler.stop();
  assert.equal(started.nextAt, 1_015_000);
  const persisted = JSON.parse(readFileSync(filePath, "utf8")) as { tick: number };
  assert.equal(typeof persisted.tick, "number");
  assert.equal(due.length, 0, "starting the Host does not fabricate a sweep");
});

test("an overdue persisted deadline fires immediately after a restart", (t) => {
  const filePath = sweepFile(t);
  const time = clock();
  writeFileSync(filePath, JSON.stringify({ schemaVersion: 1, nextAt: 1_000_100, tick: 7 }));

  const due: Array<{ overdue: boolean; tick: number }> = [];
  const scheduler = createHostSweepScheduler({
    filePath,
    intervalMs: 15_000,
    now: time.now,
    onDue: ({ tick, overdue }) => due.push({ tick, overdue }),
  });
  time.advance(60_000); // the deadline passed while no renderer was alive
  scheduler.start();
  scheduler.stop();

  assert.equal(due.length, 1);
  assert.equal(due[0]?.tick, 8);
  assert.equal(due[0]?.overdue, true, "the missed deadline is reported, not silently skipped");
});

test("each due tick advances the deadline exactly once", (t) => {
  const filePath = sweepFile(t);
  const time = clock();
  const due: number[] = [];
  const scheduler = createHostSweepScheduler({
    filePath,
    intervalMs: 15_000,
    now: time.now,
    onDue: ({ tick }) => due.push(tick),
  });
  const first = scheduler.tickNow();
  time.advance(1_000);
  const second = scheduler.tickNow();
  assert.deepEqual(due, [1, 2]);
  assert.ok(second.nextAt > first.nextAt);
  scheduler.stop();
});

test("a stopped Host fires nothing even when time passes", async (t) => {
  const filePath = sweepFile(t);
  // A pinned clock keeps the deadline fixed across start(): the durable state
  // write costs more than intervalMs, and with the default Date.now that write
  // time was counted as elapsed sweep time, so start() mistook a fresh deadline
  // for an overdue one and fired tick 1 before stop() could run.
  const time = clock();
  const due: number[] = [];
  const scheduler = createHostSweepScheduler({
    filePath,
    intervalMs: 5,
    now: time.now,
    onDue: ({ tick }) => due.push(tick),
  });
  scheduler.start();
  scheduler.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(due, [], "no sweep runs without Host ownership");
});

test("corrupt persisted state falls back to a fresh deadline, never a loop", (t) => {
  const filePath = sweepFile(t);
  writeFileSync(filePath, "{ not json", "utf8");
  const time = clock();
  const due: number[] = [];
  const scheduler = createHostSweepScheduler({
    filePath,
    intervalMs: 15_000,
    now: time.now,
    onDue: ({ tick }) => due.push(tick),
  });
  const started = scheduler.start();
  assert.equal(started.nextAt, 1_015_000);
  assert.equal(due.length, 0);
  scheduler.stop();
});
