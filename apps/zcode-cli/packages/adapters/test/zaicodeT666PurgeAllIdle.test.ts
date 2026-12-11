import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

function createStore(): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t666-purge-"));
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

async function seedSession(
  store: SqliteSessionStore,
  root: string,
  id: string,
  ageMinutes: number,
): Promise<void> {
  const updated = Date.now() - ageMinutes * 60 * 1000;
  await store.createSession({
    id: id as never,
    projectID: "proj_t666" as never,
    slug: id,
    directory: root,
    title: id,
    version: "1",
    time: { created: updated, updated },
  });
  await store.setSessionPin({
    sessionId: id,
    workspace: { workspacePath: root, workspaceKey: root },
    pinned: false,
    expectedRevision: 0,
  });
}

test("T-666: Clear All purge ignores the retention window on an explicit request", async () => {
  const { store, root } = createStore();
  try {
    await seedSession(store, root, "recent_idle", 5);
    await seedSession(store, root, "old_idle", 120);

    const automatic = await store.runCleanupPass();
    assert.equal(automatic.status, "completed");
    assert.equal(automatic.deletedSessions, 1, "only the session outside the 30-minute retention window is automatic work");
    assert.ok(await store.getSession("recent_idle" as never));
    assert.equal(await store.getSession("old_idle" as never), null);

    const purged = await store.runCleanupPass({ purgeAllIdle: true });
    assert.equal(purged.status, "completed", purged.error);
    assert.equal(purged.deletedSessions, 1, "explicit purge deletes every idle session regardless of age");
    assert.equal(await store.getSession("recent_idle" as never), null);
    assert.equal(await store.getSession("old_idle" as never), null);
  } finally {
    store.close();
    cleanup(root);
  }
});

test("T-666: purgeAllIdle works when retention is Never, resolves stale work and keeps pins", async () => {
  const { store, root } = createStore();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 0, autoCleanupEnabled: true });
    await seedSession(store, root, "idle_never", 1);
    await seedSession(store, root, "goal_active", 1);
    await seedSession(store, root, "queued_input", 1);
    await seedSession(store, root, "pinned", 1);
    await store.setSessionPin({
      sessionId: "pinned",
      workspace: { workspacePath: root, workspaceKey: root },
      pinned: true,
      expectedRevision: 1,
    });
    const db = new DatabaseSync(join(root, "db.sqlite"));
    try {
      db.prepare(`INSERT INTO session_target(session_id,target_id,objective,status,time_created,time_updated)
        VALUES('goal_active','g','fixture','active',0,0)`).run();
      db.prepare(`INSERT INTO session_input(id,session_id,kind,delivery,payload,admitted_sequence,status,time_created,time_updated)
        VALUES('in_queued','queued_input','text','queue','{}',1,'admitted',0,0)`).run();
    } finally {
      db.close();
    }

    const automatic = await store.runCleanupPass();
    assert.equal(automatic.deletedSessions, 0, "Never stays non-destructive for automatic passes");

    const purged = await store.runCleanupPass({ purgeAllIdle: true });
    assert.equal(purged.status, "completed", purged.error);
    assert.equal(purged.deletedSessions, 3, "explicit Clear All resolves its own queued work and goals");
    assert.equal(await store.getSession("idle_never" as never), null);
    assert.equal(await store.getSession("goal_active" as never), null);
    assert.equal(await store.getSession("queued_input" as never), null);
    assert.ok(await store.getSession("pinned" as never), "a pin protects the session");
  } finally {
    store.close();
    cleanup(root);
  }
});

test("T-666: purgeAllIdle obeys the manual-cleanup switch", async () => {
  const { store, root } = createStore();
  try {
    await store.setStorageRetentionConfig({ allowManualCleanup: false });
    await seedSession(store, root, "idle_manual_off", 60);

    const purged = await store.runCleanupPass({ purgeAllIdle: true });
    assert.equal(purged.status, "disabled");
    assert.equal(purged.deletedSessions, 0);
    assert.ok(await store.getSession("idle_manual_off" as never));
  } finally {
    store.close();
    cleanup(root);
  }
});
