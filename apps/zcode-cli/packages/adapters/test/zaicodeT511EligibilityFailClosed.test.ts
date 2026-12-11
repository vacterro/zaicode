import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { checkSessionCleanupEligibility, executeCleanupPass } from "../src/storage/session-store/repositories/storage-retention.js";

function createStore(): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-eligibility-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  void store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  return { store, root, dbPath };
}

function cleanup(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // A leftover temp directory after a closed store is harmless on Windows.
  }
}

async function seedSession(store: SqliteSessionStore, root: string, id: string, ageMinutes: number) {
  const updated = Date.now() - ageMinutes * 60 * 1000;
  await store.createSession({
    id: id as never,
    projectID: "proj_t511" as never,
    slug: id,
    directory: root,
    title: id,
    version: "1",
    time: { created: updated, updated },
  });
  // Reach the injected safety predicate instead of stopping at a legacy-unknown pin.
  await store.setSessionPin({ sessionId: id, workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
  return updated;
}

test("R1: a mandatory safety query that fails returns a named UNKNOWN verdict", async () => {
  const { store, root, dbPath } = createStore();
  try {
    const updated = await seedSession(store, root, "sess_unknown", 60);
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("ALTER TABLE model_usage RENAME TO model_usage_unreadable");
    } finally {
      raw.close();
    }

    const check = new DatabaseSync(dbPath);
    try {
      const verdict = checkSessionCleanupEligibility(
        check,
        "sess_unknown",
        updated + 30 * 60 * 1000,
      );
      assert.equal(verdict.eligible, false, "unknown activity must never be eligible");
      assert.equal(verdict.reason, "eligibility_unknown_model_usage");
    } finally {
      check.close();
    }
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R2: a cleanup pass over a broken safety table deletes nothing", async () => {
  const { store, root, dbPath } = createStore();
  try {
    await seedSession(store, root, "sess_survives_unknown", 60);
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("ALTER TABLE model_usage RENAME TO model_usage_unreadable");
    } finally {
      raw.close();
    }

    const result = await store.runCleanupPass();
    assert.equal(result.deletedSessions, 0, "a failed safety check must block deletion");
    assert.ok(
      await store.getSession("sess_survives_unknown" as never),
      "the session must survive an unreadable safety table",
    );
  } finally {
    store.close();
    cleanup(root);
  }
});


test("R3: healthy databases still clean normally, so fail-closed is not fail-always", async () => {
  const { store, root } = createStore();
  try {
    await seedSession(store, root, "sess_healthy_old", 60);
    const result = await store.runCleanupPass();
    assert.equal(result.deletedSessions, 1, "an idle session past retention must still be removed");
    assert.equal(await store.getSession("sess_healthy_old" as never), null);
  } finally {
    store.close();
    cleanup(root);
  }
});

for (const [predicate, query] of [
  ["session", /SELECT id, time_updated, time_archived FROM session/],
  ["model_usage", /FROM model_usage WHERE session_id/],
  ["turn_usage", /FROM turn_usage WHERE session_id/],
  ["tool_usage", /FROM tool_usage WHERE session_id/],
  ["session_input", /FROM session_input WHERE session_id/],
  ["session_target", /FROM session_target WHERE session_id/],
  ["workflow_run", /FROM workflow_run WHERE parent_session_id/],
  ["dwf_run", /FROM dwf_run r WHERE parent_session_id/],
  ["dwf_actor", /FROM dwf_actor a JOIN dwf_run/],
  ["workflow_activity", /FROM workflow_activity a JOIN workflow_run/],
  ["shared_context_import", /FROM session_entry WHERE session_id/],
  ["child_session", /SELECT id FROM session WHERE parent_id/],
] as const) {
  test(`each failed predicate preserves the session and rolls back its cursor: ${predicate}`, async (t) => {
    const { store, root, dbPath } = createStore();
    const db = new DatabaseSync(dbPath);
    try {
      const updated = await seedSession(store, root, "protected", 60);
      db.prepare("INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES('history','protected',0,0,'{}')").run();
      const prepare = db.prepare.bind(db);
      const fault = t.mock.method(db, "prepare", (sql: string) => {
        if (query.test(sql)) throw new Error(`fixture ${predicate} unavailable`);
        return prepare(sql);
      });
      const expected = `eligibility_unknown_${predicate}`;
      assert.deepEqual(checkSessionCleanupEligibility(db, "protected", updated + 1), {
        eligible: false, reason: expected,
      });
      const result = executeCleanupPass(db, dbPath);
      assert.equal(result.status, "failed");
      assert.equal(result.deletedSessions, 0);
      assert.equal(result.remainingEligibleKnown, false);
      assert.match(result.error ?? "", new RegExp(expected));
      fault.mock.restore();
      assert.ok(await store.getSession("protected" as never));
      assert.ok(db.prepare("SELECT 1 FROM message WHERE id='history'").get());
      assert.equal(db.prepare("SELECT 1 FROM local_setting WHERE namespace='storage' AND key='cleanup_cursor'").get(), undefined);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { db.close(); store.close(); cleanup(root); }
  });
}

