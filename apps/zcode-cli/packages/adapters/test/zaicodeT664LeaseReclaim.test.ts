import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import {
  COORDINATOR_LEASE_RECLAIM_GRACE_MS,
  acquireCoordinatorLease,
  publishProcessActivity,
} from "../src/storage/session-store/repositories/storage-coordination.js";

/**
 * T-664 / SRC-493: a lease whose recorded PID now belongs to an unrelated live
 * process must not block durable writes forever.
 *
 * `process.kill(pid, 0)` only proves that SOME process owns the number. After a
 * crash and a restart the number can be recycled, and the old "expired but the
 * pid is alive" rule then turned one abandoned row into a permanent
 * coordinator_lease_held. The lease is fenced by `expiresAt`, so a holder past
 * it cannot write anyway; reclaiming it cannot create a second writer.
 */

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zcode-t664-lease-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  const db = new DatabaseSync(dbPath);
  return {
    db,
    close() {
      db.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A lease row left behind by a holder that is gone, with its PID now recycled. */
function persistAbandonedLease(
  db: DatabaseSync,
  options: { pid: number; ageMs: number; ownerId?: string },
): void {
  const now = Date.now();
  const acquiredAt = now - options.ageMs - 60_000;
  const expiresAt = now - options.ageMs;
  db.prepare(
    "INSERT INTO local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated) VALUES ('global', 'default', 'storage', 'coordinator_lease', ?, 1, 0, 0)",
  ).run(
    JSON.stringify({
      ownerId: options.ownerId ?? "dead_cleanup",
      token: "abandoned-token",
      pid: options.pid,
      acquiredAt,
      expiresAt,
    }),
  );
}

test("an abandoned lease with a recycled live PID is reclaimable after its TTL", () => {
  const f = fixture();
  try {
    // PID = this test process: alive, but it is not the recorded holder.
    persistAbandonedLease(f.db, { pid: process.pid, ageMs: 10 * 60_000 });
    const lease = acquireCoordinatorLease(f.db, "new_cleanup", 60_000);
    assert.ok(lease, "a recycled PID cannot hold an expired lease forever");
    assert.equal(lease?.ownerId, "new_cleanup");
  } finally {
    f.close();
  }
});

test("durable activity publication is not refused forever by a recycled PID", () => {
  const f = fixture();
  try {
    persistAbandonedLease(f.db, { pid: process.pid, ageMs: 10 * 60_000 });
    assert.doesNotThrow(() => publishProcessActivity(f.db, "resident-1", ["session-1"]));
  } finally {
    f.close();
  }
});

test("a lease inside its grace window still protects a live holder", (t) => {
  const f = fixture();
  try {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const lease = acquireCoordinatorLease(f.db, "long_owner", 100);
    assert.ok(lease);
    now += 101;
    assert.equal(
      acquireCoordinatorLease(f.db, "other_owner", 100),
      null,
      "a live owner is not displaced the millisecond its TTL passes",
    );
    now += COORDINATOR_LEASE_RECLAIM_GRACE_MS;
    assert.ok(
      acquireCoordinatorLease(f.db, "other_owner", 100),
      "past the grace window the expired lease is reclaimable even if the PID is alive",
    );
  } finally {
    f.close();
  }
});

test("a lease that has not expired is never stolen", (t) => {
  const f = fixture();
  try {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const lease = acquireCoordinatorLease(f.db, "active_owner", 60_000);
    assert.ok(lease);
    assert.equal(acquireCoordinatorLease(f.db, "contender", 60_000), null);
  } finally {
    f.close();
  }
});
