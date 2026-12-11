import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

async function fixture(t: TestContext, count = 2) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-safety-"));
  const dbPath = join(root, "session.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  const db = new DatabaseSync(dbPath, { timeout: 25 });
  const old = Date.now() - 86_400_000;
  for (let i = 0; i < count; i++) {
    await store.createSession({ id: `old_${i}` as never, projectID: "project_safety" as never,
      slug: `old_${i}`, title: "old", directory: root, version: "1",
      time: { created: old, updated: old } });
    // Keep policy, cursor and safety faults reachable past canonical pin validation.
    await store.setSessionPin({ sessionId: `old_${i}`, workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
  }
  t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, dbPath, store, db };
}

for (const value of ["{broken", "null", "[]", '{"autoCleanupEnabled":"false"}',
  '{"scanIntervalMinutes":0}', '{"scanIntervalMinutes":"bad"}']) {
  test(`manual cleanup cannot override an unreadable policy: ${value}`, async (t) => {
    const f = await fixture(t);
    // T-748: the fixture opts into retention, so replace that row with the
    // intentionally unreadable value under test.
    f.db.prepare(`INSERT INTO local_setting(scope,scope_id,namespace,key,value,schema_version,time_created,time_updated)
      VALUES('global','default','storage','retention_config',?,1,0,0)
      ON CONFLICT(scope,scope_id,namespace,key) DO UPDATE SET value=excluded.value`).run(value);
    const result = await f.store.runCleanupPass({ forceAllEligible: true });
    assert.equal(result.deletedSessions, 0);
    assert.ok(await f.store.getSession("old_0" as never));
  });
}

test("policy changes inside a cleanup pass prevent the next deletion", async (t) => {
  const f = await fixture(t);
  await f.store.setStorageRetentionConfig({ retentionMinutes: 30 });
  f.db.exec(`CREATE TRIGGER stop_retention AFTER DELETE ON session WHEN OLD.id = 'old_0' BEGIN
    UPDATE local_setting SET value = '{"autoCleanupEnabled":true,"retentionMinutes":0,"scanIntervalMinutes":5,"allowManualCleanup":true}'
    WHERE namespace = 'storage' AND key = 'retention_config'; END;`);
  const result = await f.store.runCleanupPass();
  assert.equal(result.deletedSessions, 1);
  assert.ok(await f.store.getSession("old_1" as never));
});

test("cursor failure rolls back its deletion and stops the pass", async (t) => {
  const f = await fixture(t);
  f.db.exec(`CREATE TRIGGER reject_cursor BEFORE INSERT ON local_setting
    WHEN NEW.namespace = 'storage' AND NEW.key = 'cleanup_cursor'
    BEGIN SELECT RAISE(ABORT, 'cursor fixture failure'); END;`);
  const result = await f.store.runCleanupPass({ maxExaminedCandidates: 1, batchSize: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.cursorPersisted, false);
  assert.equal(result.deletedSessions, 0);
  assert.ok(await f.store.getSession("old_0" as never));
});

test("a late deletion failure reports effects already committed", async (t) => {
  const f = await fixture(t);
  f.db.exec(`CREATE TRIGGER reject_second BEFORE DELETE ON session WHEN OLD.id = 'old_1'
    BEGIN SELECT RAISE(ABORT, 'second delete fixture failure'); END;`);
  const result = await f.store.runCleanupPass();
  assert.equal(result.status, "failed");
  assert.equal(result.deletedSessions, 1);
  assert.equal(await f.store.getSession("old_0" as never), null);
  assert.ok(await f.store.getSession("old_1" as never));
});

test("maintenance blocks new activity admission, not just other maintenance", async (t) => {
  const f = await fixture(t);
  const lease = retention.acquireCoordinatorLease(f.db, "maintenance");
  assert.ok(lease);
  try {
    assert.throws(() => f.store.publishActiveSessions(["old_0"]), /coordinator_lease_held/);
  } finally { retention.releaseCoordinatorLease(f.db, lease); }
  f.store.publishActiveSessions(["old_0"]);
  assert.equal((await f.store.runCleanupPass()).deletedSessions, 1);
  assert.ok(await f.store.getSession("old_0" as never));
});

test("VACUUM is deferred while resident work is protected", async (t) => {
  const f = await fixture(t);
  f.store.publishActiveSessions(["old_0"]);
  const result = await f.store.optimizeDatabase();
  assert.equal(result.vacuumed, false);
  assert.equal(result.reclaimedBytes, 0);
});

test("a returned busy checkpoint never proceeds to VACUUM", async (t) => {
  const f = await fixture(t);
  const reader = new DatabaseSync(f.dbPath, { timeout: 25 });
  const exec = t.mock.method(f.db, "exec");
  try {
    reader.exec("BEGIN;");
    reader.prepare("SELECT * FROM session").all();
    f.db.prepare("UPDATE session SET title = 'new'").run();
    const result = retention.optimizeDatabase(f.db, f.dbPath);
    assert.ok(result.walBusy > 0);
    assert.equal(result.vacuumed, false);
    assert.ok(exec.mock.calls.every(call => !/VACUUM/i.test(String(call.arguments[0]))));
  } finally { reader.exec("ROLLBACK;"); reader.close(); }
});

test("owner identity is required in addition to a release token", async (t) => {
  const f = await fixture(t);
  const lease = retention.acquireCoordinatorLease(f.db, "owner");
  assert.ok(lease);
  retention.releaseCoordinatorLease(f.db, { ...lease, ownerId: "wrong" });
  assert.equal(retention.acquireCoordinatorLease(f.db, "contender"), null);
  retention.releaseCoordinatorLease(f.db, lease);
});

test("unknown eligibility is never advertised as an exact count", async (t) => {
  const f = await fixture(t);
  f.db.exec("ALTER TABLE model_usage RENAME TO model_usage_unreadable");
  const stats = await f.store.getDatabaseStorageStats();
  assert.equal(stats.eligibleSessionsKnown, false);
  const result = await f.store.runCleanupPass();
  assert.equal(result.remainingEligibleKnown, false);
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /eligibility_unknown_model_usage/);
});

test("an absent main DB is not a zero-byte measurement", () => {
  assert.throws(() => retention.getFileStats(join(tmpdir(), `missing-t511-${process.pid}`, "db.sqlite")));
});
