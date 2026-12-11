import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beginImmediateWithRetry,
  isSqliteContentionError,
  runWithSqliteBusyRetry,
} from "../src/storage/session-store/sqlite-busy-retry.js";

/**
 * T-669: several agents share one session database. A write that arrived while
 * another writer held the lock failed outright ("database is locked") because
 * nothing retried it. The retry must be bounded, must wait only for lock
 * contention, and must never turn a real defect into a loop.
 */

function busyError(): Error {
  return Object.assign(new Error("database is locked"), { errcode: 5 });
}

function lockedError(): Error {
  return Object.assign(new Error("database table is locked"), { errcode: 6 });
}

test("T-669: a busy writer is retried and the work completes", () => {
  const slept: number[] = [];
  let attempts = 0;
  const result = runWithSqliteBusyRetry(
    () => {
      attempts++;
      if (attempts < 3) throw busyError();
      return "done";
    },
    { sleep: (ms) => slept.push(ms) },
  );
  assert.equal(result, "done");
  assert.equal(attempts, 3);
  assert.equal(slept.length, 2, "one wait per retry");
  assert.ok(slept[0]! > 0, "the wait is real, not a spin");
});

test("T-669: a locked table is the same contention class", () => {
  assert.equal(isSqliteContentionError(busyError()), true);
  assert.equal(isSqliteContentionError(lockedError()), true);
  assert.equal(isSqliteContentionError(new Error("database is locked")), false, "no errcode, no retry");
  assert.equal(isSqliteContentionError(Object.assign(new Error("disk I/O"), { errcode: 10 })), false);
  assert.equal(isSqliteContentionError(null), false);
});

test("T-669: retries are bounded", () => {
  let attempts = 0;
  assert.throws(
    () =>
      runWithSqliteBusyRetry(
        () => {
          attempts++;
          throw busyError();
        },
        { maxAttempts: 4, sleep: () => undefined },
      ),
    /database is locked/,
  );
  assert.equal(attempts, 4, "the loop is bounded by maxAttempts");
});

test("T-669: a real defect is never retried", () => {
  let attempts = 0;
  assert.throws(
    () =>
      runWithSqliteBusyRetry(
        () => {
          attempts++;
          throw new Error("no such table: session_entry");
        },
        { sleep: () => undefined },
      ),
    /no such table/,
  );
  assert.equal(attempts, 1, "exactly one attempt");
});

test("T-669: the writer lock is taken with the same retry", () => {
  const executed: string[] = [];
  let calls = 0;
  const db = {
    exec: (sql: string) => {
      executed.push(sql);
      calls++;
      if (calls === 1) throw busyError();
    },
  };
  beginImmediateWithRetry(db, { sleep: () => undefined });
  assert.deepEqual(executed, ["BEGIN IMMEDIATE;", "BEGIN IMMEDIATE;"]);
});
