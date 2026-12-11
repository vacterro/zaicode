import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { performance } from "node:perf_hooks";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-scale-"));
  const dbPath = join(root, "db.sqlite");
  let store = new SqliteSessionStore({ dbPath });
  const db = new DatabaseSync(dbPath);
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  retention.writeStorageRetentionConfig(db, { autoCleanupEnabled: true, retentionMinutes: 30 });
  t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const settings = [
    ["settings", "preserved", '{"theme":"dark","optOut":true}'],
    ["provider-auth", "fixture-only", '{"token":"disposable-not-a-credential"}'],
  ];
  const put = db.prepare(`INSERT INTO local_setting(scope,scope_id,namespace,key,value,schema_version,time_created,time_updated)
    VALUES('global','default',?,?,?,1,0,0)`);
  for (const [namespace, key, value] of settings) put.run(namespace, key, value);
  return {
    root, dbPath, db, get store() { return store; },
    reopen() { store.close(); store = new SqliteSessionStore({ dbPath }); },
    check() {
      for (const [namespace, key, value] of settings) assert.equal((db.prepare(
        "SELECT value FROM local_setting WHERE scope='global' AND scope_id='default' AND namespace=? AND key=?",
      ).get(namespace, key) as { value: string }).value, value);
      assert.equal((db.prepare("PRAGMA integrity_check").get() as any).integrity_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    },
  };
}

function seed(db: DatabaseSync, count: number, mixed: boolean, payloadBytes = 512) {
  const old = Date.now() - 86_400_000;
  const insert = db.prepare(`INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated)
    VALUES(?,'fixture',?,'fixture','old','1',?,?)`);
  const pin = db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
    VALUES(?,?,'storage/pin',0,0,'{"pinned":false,"revision":0}')`);
  const message = db.prepare("INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES(?,?,0,0,?)");
  const goal = db.prepare(`INSERT INTO session_target(session_id,target_id,objective,status,time_created,time_updated)
    VALUES(?,'goal','fixture','paused',0,0)`);
  const input = db.prepare(`INSERT INTO session_input(id,session_id,kind,delivery,payload,admitted_sequence,status,time_created,time_updated)
    VALUES(?,?,'text','queue','{}',1,'admitted',0,0)`);
  const tool = db.prepare(`INSERT INTO tool_usage(id,session_id,tool_call_id,tool_name,status,started_at)
    VALUES(?,?,'fixture','fixture','running',0)`);
  const pinned: string[] = [];
  const retained = new Set<string>();
  const eligible = new Set<string>();
  const payload = JSON.stringify({ fixture: "x".repeat(payloadBytes) });
  db.exec("BEGIN");
  try {
    for (let i = 0; i < count; i++) {
      const id = `s_${String(i).padStart(5, "0")}`;
      insert.run(id, id, old, old);
      // Seed negative canonical authority only for rows not protected by the legacy pin list.
      if (!mixed || (i >= 600 && i % 5 !== 0)) pin.run(`storage_pin:${id}`, id);
      message.run(`m_${id}`, id, payload);
      if (mixed && (i < 600 || i % 5 === 0)) { pinned.push(id); retained.add(id); }
      else if (mixed && i % 5 === 1) { goal.run(id); retained.add(id); }
      else if (mixed && i % 5 === 2) { input.run(`i_${id}`, id); retained.add(id); }
      else if (mixed && i % 5 === 3) { tool.run(`t_${id}`, id); retained.add(id); }
      else eligible.add(id);
    }
    retention.writePinnedSessionIds(db, pinned);
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return { old, pinned, retained, eligible };
}

test("12000 mixed sessions progress past protected prefixes after restarts and ordering changes", { timeout: 120_000 }, async (t) => {
  const f = fixture(t);
  const rows = seed(f.db, 12_000, true);
  const measured: number[] = [];
  const statsStarted = performance.now();
  const stats = await f.store.getDatabaseStorageStats();
  const statsMs = performance.now() - statsStarted;
  assert.equal(stats.totalSessions, 12_000);
  assert.equal(stats.eligibleSessionsKnown, false);
  const first = await f.store.runCleanupPass({ batchSize: 100, maxExaminedCandidates: 500 });
  assert.equal(first.status, "completed");
  assert.equal(first.deletedSessions, 0);
  assert.equal(first.remainingEligibleKnown, false);
  const cursor = f.db.prepare("SELECT value FROM local_setting WHERE namespace='storage' AND key='cleanup_cursor'").get() as { value: string };
  assert.ok(cursor);
  assert.match(JSON.parse(cursor.value).id, /^s_00[0-4]\d\d$/);
  f.reopen();
  f.db.prepare("UPDATE session SET time_updated=? WHERE id='s_00604'").run(rows.old - 1000);
  f.db.prepare("UPDATE session SET time_updated=? WHERE id='s_00609'").run(Date.now());
  rows.eligible.delete("s_00609"); rows.retained.add("s_00609");
  let deleted = 0;
  let passes = 0;
  while (passes < 400 && deleted < rows.eligible.size) {
    const started = performance.now();
    const result = await f.store.runCleanupPass({ batchSize: 100 });
    measured.push(performance.now() - started);
    assert.equal(result.status, "completed", result.error);
    assert.ok(result.deletedSessions + result.preservedActive <= 2000);
    assert.equal(result.cursorPersisted, true);
    deleted += result.deletedSessions;
    passes++;
    f.reopen();
  }
  assert.ok(deleted > 0, "a persisted protected prefix must not starve later passes");
  assert.equal(deleted, rows.eligible.size, "a row moved behind the cursor must be reconsidered after wraparound");
  const actual = new Set((f.db.prepare("SELECT id FROM session").all() as { id: string }[]).map(row => row.id));
  assert.deepEqual(actual, rows.retained);
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM message").get() as any).n, rows.retained.size);
  f.check();
  t.diagnostic(JSON.stringify({ sessions: 12_000, deleted, retained: actual.size, passes, statsMs, passMs: measured }));
  assert.ok(Math.max(...measured) < 1500, "bounded cleanup must not monopolize the runtime for multiple seconds");
  assert.ok(statsMs < 1500, "bounded statistics must not monopolize the runtime for multiple seconds");
});

test("protected prefixes advance without a write transaction per candidate", (t) => {
  const f = fixture(t);
  seed(f.db, 600, true);
  t.mock.method(performance, "now", () => 0);
  const exec = t.mock.method(f.db, "exec");
  const result = retention.executeCleanupPass(f.db, f.dbPath, { maxExaminedCandidates: 500 });
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.deletedSessions, 0);
  assert.equal(result.preservedActive, 500);
  assert.equal(result.cursorPersisted, true);
  assert.equal(result.remainingEligibleKnown, false);
  const cursor = f.db.prepare("SELECT value FROM local_setting WHERE namespace='storage' AND key='cleanup_cursor'").get() as { value: string };
  assert.equal(JSON.parse(cursor.value).id, "s_00499");
  assert.ok(exec.mock.calls.filter(call => /BEGIN IMMEDIATE/i.test(String(call.arguments[0]))).length <= 3);
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM session").get() as { n: number }).n, 600);
  f.check();
});

test("maintenance keyset and relationship queries use indexes on a large fixture", (t) => {
  const f = fixture(t);
  const rows = seed(f.db, 10_001, false, 0);
  const query = `SELECT id,time_updated FROM session WHERE time_updated <= ?
    AND (time_updated, id) > (?, ?) ORDER BY time_updated,id LIMIT ?`;
  const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(Date.now(), rows.old, "s_05000", 50) as { detail: string }[];
  assert.ok(plan.some(row => /session_time_updated_id_idx/.test(row.detail)));
  assert.ok(plan.every(row => !/TEMP B-TREE/.test(row.detail)));
  for (const [sql, index] of [
    ["SELECT 1 FROM dwf_run WHERE parent_session_id=? AND status='running'", "dwf_run_parent_session_status_idx"],
    ["SELECT 1 FROM dwf_actor WHERE session_id=?", "dwf_actor_session_run_idx"],
    ["SELECT child_session_id FROM session_task_link WHERE parent_session_id=?", "session_task_link_parent_session_child_idx"],
  ]) {
    const details = f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("fixture") as { detail: string }[];
    assert.ok(details.some(row => row.detail.includes(index)), JSON.stringify(details));
  }
  f.check();
  t.diagnostic(JSON.stringify(plan));
});

test("logical deletion differs from measured filesystem reclamation and preserves unrelated settings", { timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  seed(f.db, 800, false, 16_384);
  retention.checkpointWal(f.db, "TRUNCATE");
  const before = retention.getFileStats(f.dbPath);
  let deleted = 0;
  for (let pass = 0; pass < 100 && deleted < 800; pass++) {
    const result = await f.store.runCleanupPass();
    assert.equal(result.status, "completed", result.error);
    deleted += result.deletedSessions;
  }
  assert.equal(deleted, 800);
  const logical = retention.getFileStats(f.dbPath);
  const stats = await f.store.getDatabaseStorageStats();
  assert.ok(stats.freelistCount > 0);
  assert.ok(logical.dbSizeBytes >= before.dbSizeBytes, "row deletion alone must not be used as proof of DB shrink");
  const optimized = await f.store.optimizeDatabase();
  const after = retention.getFileStats(f.dbPath);
  assert.equal(optimized.vacuumed, true);
  assert.equal(optimized.walBusy, 0);
  assert.equal(optimized.beforeBytes, logical.totalSizeBytes);
  assert.equal(optimized.afterBytes, after.totalSizeBytes);
  assert.equal(optimized.reclaimedBytes, Math.max(0, optimized.beforeBytes - optimized.afterBytes));
  assert.ok(after.dbSizeBytes < before.dbSizeBytes);
  assert.ok(optimized.reclaimedBytes > 0);
  f.reopen(); f.check();
  t.diagnostic(JSON.stringify({ before, logical, optimized, after }));
});

for (const failure of ["SQLITE_FULL", "SQLITE_INTERRUPT"]) {
  test(`VACUUM ${failure} releases its lease, keeps rows/settings and permits retry`, async (t) => {
    const f = fixture(t);
    seed(f.db, 20, false);
    const exec = f.db.exec.bind(f.db);
    const fault = t.mock.method(f.db, "exec", (sql: string) => {
      if (sql === "VACUUM;") throw new Error(failure);
      return exec(sql);
    });
    assert.throws(() => retention.optimizeDatabase(f.db, f.dbPath), new RegExp(failure));
    fault.mock.restore();
    assert.equal(f.db.prepare("SELECT 1 FROM local_setting WHERE namespace='storage' AND key='coordinator_lease'").get(), undefined);
    assert.equal((f.db.prepare("SELECT count(*) AS n FROM session").get() as any).n, 20);
    f.check();
    assert.equal((await f.store.optimizeDatabase()).vacuumed, true);
  });
}

test("T-666: databases above 128 MiB are compacted instead of refused by size", { timeout: 180_000 }, async (t) => {
  const f = fixture(t);
  seed(f.db, 1, false);
  const sessionId = "s_00000";
  f.db.prepare("INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES('big_m',?,0,0,'{}')").run(sessionId);
  f.db.prepare("INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES('big_p','big_m',?,0,0,zeroblob(140000000))").run(sessionId);
  f.db.exec("DELETE FROM part WHERE id = 'big_p'");
  f.db.exec("DELETE FROM message WHERE id = 'big_m'");
  retention.checkpointWal(f.db, "TRUNCATE");
  const before = retention.getFileStats(f.dbPath);
  assert.ok(before.dbSizeBytes > 128 * 1024 * 1024, "fixture must exceed the former artificial cap");

  const optimized = await f.store.optimizeDatabase();
  assert.equal(optimized.vacuumed, true);
  assert.equal(optimized.walBusy, 0);
  assert.ok(optimized.reclaimedBytes > 64 * 1024 * 1024, JSON.stringify(optimized));
  const after = retention.getFileStats(f.dbPath);
  assert.ok(after.dbSizeBytes < before.dbSizeBytes);
  assert.notEqual(await f.store.getSession(sessionId as never), null, "compaction preserves live rows");
  f.check();
  t.diagnostic(JSON.stringify({ before, optimized, after }));
});

test("T-666: explicit compaction proceeds while a window still holds an idle session", async (t) => {
  const f = fixture(t);
  seed(f.db, 5, false);
  const now = Date.now();
  const processId = `test_${process.pid}`;
  f.db.prepare(`INSERT INTO local_setting(scope,scope_id,namespace,key,value,schema_version,time_created,time_updated)
    VALUES('global','default','storage',?,?,1,?,?)`).run(
    `process_activity_${processId}`,
    JSON.stringify({ processId, pid: process.pid, sessionIds: ["s_00000"], updatedAt: now, expiresAt: now + 60_000 }),
    now,
    now,
  );

  const deferred = await f.store.optimizeDatabase();
  assert.equal(deferred.vacuumed, false);
  assert.equal(deferred.reason, "active_work");

  const forced = await f.store.optimizeDatabase({ force: true });
  assert.equal(forced.vacuumed, true);
  assert.equal(forced.walBusy, 0);
  f.check();
});
