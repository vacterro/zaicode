import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-coordination-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  const db = new DatabaseSync(dbPath);
  return { root, dbPath, store, db, close() { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("VACUUM cannot bypass a cleanup owner's durable lease", async () => {
  const f = fixture();
  try {
    const lease = retention.acquireCoordinatorLease(f.db, "foreign_cleanup");
    assert.ok(lease);
    await assert.rejects(f.store.optimizeDatabase(), /coordinator_lease_held/);
    retention.releaseCoordinatorLease(f.db, lease as never);
  } finally { f.close(); }
});

for (const value of ["{broken", "", "null", '{}', '{"ownerId":"other","expiresAt":"bad"}']) {
  test(`corrupt persisted maintenance lease blocks destruction: ${value}`, async () => {
    const f = fixture();
    try {
      f.db.prepare("INSERT INTO local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated) VALUES ('global', 'default', 'storage', 'coordinator_lease', ?, 1, 0, 0)").run(value);
      assert.throws(() => retention.acquireCoordinatorLease(f.db, "new_owner"), /coordinator_lease_unknown/);
      await assert.rejects(f.store.optimizeDatabase(), /coordinator_lease_unknown/);
    } finally { f.close(); }
  });
}

test("a live owner cannot be displaced when its TTL passes", (t) => {
  const f = fixture();
  try {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const lease = retention.acquireCoordinatorLease(f.db, "long_owner", 100);
    assert.ok(lease);
    now += 101;
    assert.equal(retention.acquireCoordinatorLease(f.db, "other_owner", 100), null);
    assert.equal((retention as any).renewCoordinatorLease(f.db, lease, 100), false, "expired token cannot renew");
    retention.releaseCoordinatorLease(f.db, lease as never);
  } finally { f.close(); }
});

test("renewal is fenced; a released old token cannot release its successor", (t) => {
  const f = fixture();
  try {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const old = retention.acquireCoordinatorLease(f.db, "same_owner", 100);
    assert.ok(old);
    now += 50;
    assert.equal((retention as any).renewCoordinatorLease(f.db, old, 100), true);
    retention.releaseCoordinatorLease(f.db, old as never);
    const next = retention.acquireCoordinatorLease(f.db, "same_owner", 100);
    assert.ok(next);
    assert.notDeepEqual(old, next);
    retention.releaseCoordinatorLease(f.db, old as never);
    assert.equal(retention.acquireCoordinatorLease(f.db, "contender", 100), null);
    retention.releaseCoordinatorLease(f.db, next as never);
  } finally { f.close(); }
});
