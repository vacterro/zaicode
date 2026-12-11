import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-residual-"));
  const dbPath = join(root, "fixture.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  const db = (store as unknown as { db: DatabaseSync }).db;
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  retention.writeStorageRetentionConfig(db, { autoCleanupEnabled: true, retentionMinutes: 30 });
  const old = Date.now() - 86_400_000;
  await store.createSession({ id: "old" as never, projectID: "fixture" as never,
    slug: "old", title: "old", directory: root, version: "1",
    time: { created: old, updated: old } });
  // Known-unpinned history must reach the maintenance/release fault under test.
  await store.setSessionPin({ sessionId: "old", workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { store, db, dbPath };
}

const rejectRelease = `CREATE TRIGGER reject_release BEFORE DELETE ON local_setting
  WHEN OLD.namespace = 'storage' AND OLD.key = 'coordinator_lease'
  BEGIN SELECT RAISE(ABORT, 'release fixture failure'); END;`;

const leaseRow = (db: DatabaseSync) => db.prepare(
  "SELECT value FROM local_setting WHERE namespace='storage' AND key='coordinator_lease'",
).get();

test("independent partial config updates cannot overwrite Never or persisted opt-out", async (t) => {
  const f = await fixture(t);
  await f.store.setStorageRetentionConfig({ retentionMinutes: 30, autoCleanupEnabled: true });
  const policy = new URL("../src/storage/session-store/repositories/storage-retention-policy.js", import.meta.url).href;
  const script = `import { DatabaseSync } from 'node:sqlite';
    import { writeStorageRetentionConfig } from ${JSON.stringify(policy)};
    const db = new DatabaseSync(${JSON.stringify(f.dbPath)}, {timeout: 25});
    try {
      writeStorageRetentionConfig(db, {retentionMinutes: 0, autoCleanupEnabled: false});
      console.log(JSON.stringify({written: true, pid: process.pid}));
    } catch (error) {
      if (!/database is locked/.test(error.message)) throw error;
      console.log(JSON.stringify({written: false, pid: process.pid}));
    } finally { db.close(); }`;
  const competingUpdate = () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 15_000, windowsHide: true });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout) as { written: boolean; pid: number };
    assert.notEqual(result.pid, process.pid);
    return result;
  };
  const prepare = f.db.prepare.bind(f.db);
  let competitor: ReturnType<typeof competingUpdate> | undefined;
  const hook = t.mock.method(f.db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    if (/SELECT value FROM local_setting WHERE scope =/.test(sql)) {
      const get = statement.get.bind(statement);
      statement.get = (...args) => {
        const value = get(...args);
        if (args.includes("retention_config") && !competitor) competitor = competingUpdate();
        return value;
      };
    }
    return statement;
  });
  await f.store.setStorageRetentionConfig({ scanIntervalMinutes: 17 });
  hook.mock.restore();
  assert.ok(competitor);
  if (!competitor.written) assert.equal(competingUpdate().written, true);
  const stored = await f.store.getStorageRetentionConfig();
  assert.equal(stored.retentionMinutes, 0, "an unrelated patch must not undo Never");
  assert.equal(stored.autoCleanupEnabled, false, "an unrelated patch must not undo opt-out");
  assert.equal(stored.scanIntervalMinutes, 17);
  assert.equal((await f.store.runCleanupPass()).deletedSessions, 0);
  assert.ok(await f.store.getSession("old" as never));
});

test("failed explicit maintenance release is observable and the same handle can retry", async (t) => {
  const f = await fixture(t);
  assert.equal(f.store.acquireCoordinatorLease("owner"), true);
  f.db.exec(rejectRelease);
  try {
    assert.throws(() => f.store.releaseCoordinatorLease("owner"), /release fixture failure/);
    assert.ok(leaseRow(f.db));
  } finally { f.db.exec("DROP TRIGGER reject_release"); }
  f.store.releaseCoordinatorLease("owner");
  assert.equal(leaseRow(f.db), undefined);
  assert.equal(f.store.acquireCoordinatorLease("successor"), true);
  f.store.releaseCoordinatorLease("successor");
});

for (const retry of ["cleanup", "activity"] as const) {
  test(`cleanup release failure preserves committed count and retries before ${retry}`, async (t) => {
    const f = await fixture(t);
    f.db.exec(rejectRelease);
    try {
      const result = await f.store.runCleanupPass();
      assert.equal(result.status, "failed");
      assert.equal(result.deletedSessions, 1);
      assert.match(result.error ?? "", /release fixture failure/);
      assert.equal(await f.store.getSession("old" as never), null);
      assert.ok(leaseRow(f.db));
      assert.equal(retention.readStorageCleanupStats(f.db).lastCleanupStatus, "failed");
    } finally { f.db.exec("DROP TRIGGER reject_release"); }
    if (retry === "activity") {
      const release = f.store.protectSessions(["next"]);
      release();
    } else {
      const next = await f.store.runCleanupPass();
      assert.equal(next.status, "completed");
      assert.equal(next.deletedSessions, 0);
    }
    assert.equal(leaseRow(f.db), undefined);
  });
}

test("failed Optimize release rejects and later maintenance retries its terminal release", async (t) => {
  const f = await fixture(t);
  f.db.exec(rejectRelease);
  try { await assert.rejects(f.store.optimizeDatabase(), /release fixture failure/); }
  finally { f.db.exec("DROP TRIGGER reject_release"); }
  assert.equal((await f.store.optimizeDatabase()).vacuumed, true);
  assert.equal(leaseRow(f.db), undefined);
  assert.equal((f.db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
});

for (const failAt of [1, 2]) {
  test(`checkpoint SQL failure ${failAt} is not reported as ordinary contention or success`, async (t) => {
    const f = await fixture(t);
    const prepare = f.db.prepare.bind(f.db);
    let checkpoints = 0;
    const hook = t.mock.method(f.db, "prepare", (sql: string) => {
      if (/PRAGMA wal_checkpoint/.test(sql) && ++checkpoints === failAt) {
        throw new Error("checkpoint fixture failure");
      }
      return prepare(sql);
    });
    const exec = t.mock.method(f.db, "exec");
    assert.throws(() => retention.optimizeDatabase(f.db, f.dbPath), /checkpoint fixture failure/);
    hook.mock.restore();
    assert.equal(exec.mock.calls.filter(call => call.arguments[0] === "VACUUM;").length, failAt - 1);
    assert.equal(leaseRow(f.db), undefined);
    assert.equal((f.db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
  });
}

test("an absent checkpoint result cannot establish successful checkpointing", async (t) => {
  const f = await fixture(t);
  const prepare = f.db.prepare.bind(f.db);
  t.mock.method(f.db, "prepare", (sql: string) => {
    if (/PRAGMA wal_checkpoint/.test(sql)) return { get: () => undefined } as never;
    return prepare(sql);
  });
  assert.throws(() => retention.checkpointWal(f.db, "TRUNCATE"), /checkpoint/);
});
