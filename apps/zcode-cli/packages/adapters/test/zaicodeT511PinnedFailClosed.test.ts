import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { readPinnedSessionIds, writePinnedSessionIds } from "../src/storage/session-store/repositories/storage-retention.js";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-pins-"));
  const dbPath = join(root, "session.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  const old = Date.now() - 60 * 60_000;
  await store.createSession({ id: "pinned_old" as never, projectID: "pins_project" as never,
    slug: "pinned_old", directory: root, title: "pinned", version: "1",
    time: { created: old, updated: old } });
  await store.saveMessage({ id: "pin_message" as never, sessionID: "pinned_old" as never,
    role: "user", agent: "build", time: { created: old, updated: old } });
  await store.savePart({ id: "pin_part" as never, messageID: "pin_message" as never,
    sessionID: "pinned_old" as never, type: "text", text: "retained transcript",
    time: { created: old, updated: old } });
  await store.updateTodos({ sessionID: "pinned_old" as never,
    todos: [{ content: "completed", status: "completed", priority: "high", position: 0 }] });
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE session SET time_updated = ? WHERE id = 'pinned_old'").run(old);
  db.prepare("INSERT INTO input_history (id, project_id, session_id, kind, text, time_created) VALUES ('pin_history', 'pins_project', 'pinned_old', 'prompt', 'retained input', ?)").run(old);
  writePinnedSessionIds(db, ["pinned_old"]);
  return { store, db, root, close() { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); } };
}

for (const value of ["{broken JSON", "", "null", "{}", '["pinned_old", 123]', '[""]']) {
  test(`unknown persisted pins block all cleanup: ${JSON.stringify(value)}`, async () => {
    const f = await fixture();
    try {
      f.db.prepare("UPDATE local_setting SET value = ? WHERE namespace = 'storage' AND key = 'pinned_sessions'").run(value);
      const result = await f.store.runCleanupPass({ forceAllEligible: true });
      assert.equal(result.status, "failed");
      assert.match(result.error ?? "", /pinned_sessions_unknown/);
      assert.equal(result.deletedSessions, 0);
      for (const table of ["session", "message", "part", "todo", "input_history"]) {
        assert.equal((f.db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number }).count, 1, `${table} must survive unknown pins`);
      }
    } finally { f.close(); }
  });
}

test("read errors differ from a genuinely absent pin record", async () => {
  const f = await fixture();
  try {
    f.db.prepare("DELETE FROM local_setting WHERE namespace = 'storage' AND key = 'pinned_sessions'").run();
    assert.deepEqual(readPinnedSessionIds(f.db), []);
    const closed = new DatabaseSync(":memory:");
    closed.close();
    assert.throws(() => readPinnedSessionIds(closed), /pinned_sessions_unknown/);
  } finally { f.close(); }
});

test("caller empty pins cannot override persisted protection", async () => {
  const f = await fixture();
  try {
    const result = await f.store.runCleanupPass({ pinnedSessionIds: [] });
    assert.equal(result.deletedSessions, 0);
    assert.ok(await f.store.getSession("pinned_old" as never));
  } finally { f.close(); }
});

for (const absent of [true, false]) {
  test(`${absent ? "absent" : "valid empty"} pins permit normal cleanup`, async () => {
    const f = await fixture();
    try {
      if (absent) f.db.prepare("DELETE FROM local_setting WHERE namespace = 'storage' AND key = 'pinned_sessions'").run();
      else writePinnedSessionIds(f.db, []);
      // These cases remove the legacy list, not canonical pin authority; unknown-pin cases above stay unknown.
      await f.store.setSessionPin({ sessionId: "pinned_old", workspace: { workspacePath: f.root, workspaceKey: f.root }, pinned: false, expectedRevision: 0 });
      const result = await f.store.runCleanupPass();
      assert.equal(result.status, "completed");
      assert.equal(result.deletedSessions, 1);
      assert.equal(await f.store.getSession("pinned_old" as never), null);
    } finally { f.close(); }
  });
}

test("valid pins protect; explicit force delete remains authorized", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.store.runCleanupPass()).deletedSessions, 0);
    f.db.prepare("UPDATE local_setting SET value = '{broken' WHERE namespace = 'storage' AND key = 'pinned_sessions'").run();
    assert.equal(await f.store.deleteSession("pinned_old" as never, { force: true }), true);
  } finally { f.close(); }
});
