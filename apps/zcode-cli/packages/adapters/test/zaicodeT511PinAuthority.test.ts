import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

/**
 * T-511 pin authority -- reconciled with the T-551 repair.
 *
 * The original aspiration here was "no canonical pin fact means the Host has
 * not reconciled this session yet, so cleanup must preserve it". T-551 removed
 * exactly that behavior and documented why: with absent pins preserved, every
 * legacy session was skipped on every pass, retention deleted nothing forever,
 * and the pass still reported success. Modern sessions write an explicit
 * `{ pinned: false }` at creation; absence means the session predates the pin
 * fact, not that some future reconciliation will decide.
 *
 * What remains guarded here, against the CURRENT semantics:
 * - a TRUE pin is an authority: nothing about retention may delete the session.
 * - a CORRUPT pin row is fail-closed: the pass refuses to delete it, fails
 *   loudly with `eligibility_unknown_session_pin`, and keeps the history.
 * - an ABSENT pin is not an unknown pin: a past-retention legacy session is
 *   deleted, which is the T-551 regression this file now pins.
 */

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-pin-authority-"));
  const path = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath: path });
  const db = new DatabaseSync(path);
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  retention.writeStorageRetentionConfig(db, { autoCleanupEnabled: true, retentionMinutes: 30 });
  const old = Date.now() - 86_400_000;
  db.prepare(`INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated)
    VALUES('legacy','fixture','legacy',?,'legacy','1',?,?)`).run(root, old, old);
  db.prepare("INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES('history','legacy',0,0,'{}')").run();
  t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, path, store, db };
}

test("a true pin is an authority: no cleanup mode deletes a pinned legacy session", async (t) => {
  const f = fixture(t);
  f.db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
    VALUES('storage_pin:legacy','legacy','storage/pin',0,0,?)`).run(JSON.stringify({ pinned: true, revision: 1 }));
  for (const forceAllEligible of [false, true]) {
    const result = await f.store.runCleanupPass({ forceAllEligible });
    assert.equal(result.deletedSessions, 0, `a pinned session survives cleanup (forceAllEligible=${forceAllEligible})`);
  }
  assert.ok(await f.store.getSession("legacy" as never), "the pinned session row survives");
  assert.ok(f.db.prepare("SELECT 1 FROM message WHERE id='history'").get(), "the pinned session's history survives");
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("a corrupt pin row is fail-closed: no deletion, a loud failure, history kept", async (t) => {
  const f = fixture(t);
  f.db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
    VALUES('storage_pin:legacy','legacy','storage/pin',0,0,?)`).run('{broken');
  const result = await f.store.runCleanupPass({ forceAllEligible: true });
  assert.equal(result.deletedSessions, 0, "an unreadable pin fact can never authorize deletion");
  assert.equal(result.status, "failed", "the corruption is observable, not silently skipped");
  assert.match(result.error ?? "", /eligibility_unknown_session_pin/);
  assert.ok(await f.store.getSession("legacy" as never), "the session row survives the fail-closed refusal");
  assert.ok(f.db.prepare("SELECT 1 FROM message WHERE id='history'").get(), "the history survives the fail-closed refusal");
});

test("T-551 regression: an absent pin is not an unknown pin -- retention still deletes legacy sessions", async (t) => {
  const f = fixture(t);
  const result = await f.store.runCleanupPass({ batchSize: 1, maxExaminedCandidates: 1 });
  assert.equal(result.status, "completed");
  assert.equal(result.deletedSessions, 1, "a past-retention session without any pin fact is deleted");
  assert.equal(result.preservedActive, 0);
  assert.equal(result.cursorPersisted, true);
  assert.equal(await f.store.getSession("legacy" as never), null, "the legacy session is gone");
  assert.equal(f.db.prepare("SELECT 1 FROM message WHERE id='history'").get(), undefined, "its history went with it");
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
});
