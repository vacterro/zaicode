import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

test("Optimize preserves the primary checkpoint error while a failed terminal release remains retryable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-maintenance-errors-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  const db = (store as unknown as { db: DatabaseSync }).db;
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  db.exec(`CREATE TRIGGER reject_release BEFORE DELETE ON local_setting
    WHEN OLD.namespace = 'storage' AND OLD.key = 'coordinator_lease'
    BEGIN SELECT RAISE(ABORT, 'release fixture failure'); END;`);
  const primary = new Error("checkpoint fixture failure");
  const prepare = db.prepare.bind(db);
  const hook = t.mock.method(db, "prepare", (sql: string) => {
    if (/PRAGMA wal_checkpoint/.test(sql)) throw primary;
    return prepare(sql);
  });
  try {
    assert.throws(() => retention.optimizeDatabase(db, dbPath), error => error === primary);
    assert.ok(db.prepare("SELECT 1 FROM local_setting WHERE namespace='storage' AND key='coordinator_lease'").get());
  } finally {
    hook.mock.restore();
    db.exec("DROP TRIGGER reject_release");
  }
  assert.equal((await store.optimizeDatabase()).vacuumed, true);
  assert.equal(db.prepare("SELECT 1 FROM local_setting WHERE namespace='storage' AND key='coordinator_lease'").get(), undefined);
  assert.equal((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
});
