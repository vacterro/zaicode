import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

function createStore(): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-retention-"));
  const dbPath = join(root, "db.sqlite");
  return { store: new SqliteSessionStore({ dbPath }), root, dbPath };
}

function cleanup(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    // A leftover temp directory after a closed store is harmless on Windows.
  }
}

async function seedAgedSession(
  store: SqliteSessionStore,
  root: string,
  id: string,
  ageMinutes: number,
): Promise<void> {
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
  // Never/policy protection must not be supplied accidentally by an unknown pin.
  await store.setSessionPin({ sessionId: id, workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
}

test("R1: Never (0) mode deletes nothing on an automatic cleanup pass", async () => {
  const { store, root } = createStore();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 0, autoCleanupEnabled: true });
    for (const age of [1, 15, 30, 60, 1000]) {
      await seedAgedSession(store, root, "never_" + String(age), age);
    }

    const result = await store.runCleanupPass();
    assert.equal(result.deletedSessions, 0, "Never must never delete on an automatic pass");
    for (const age of [1, 15, 30, 60, 1000]) {
      const row = await store.getSession(("never_" + String(age)) as never);
      assert.ok(row, "session aged " + String(age) + " minutes must survive Never mode");
    }
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R2: Never (0) mode still deletes nothing after a restart", async () => {
  const { store: first, root, dbPath } = createStore();
  try {
    await first.setStorageRetentionConfig({ retentionMinutes: 0, autoCleanupEnabled: true });
    await seedAgedSession(first, root, "never_restart", 60);
    const firstPass = await first.runCleanupPass();
    assert.equal(firstPass.deletedSessions, 0);
    first.close();

    const second = new SqliteSessionStore({ dbPath });
    try {
      const secondPass = await second.runCleanupPass();
      assert.equal(secondPass.deletedSessions, 0, "Never must stay non-destructive across restart");
      const config = await second.getStorageRetentionConfig();
      assert.equal(config.retentionMinutes, 0, "Never setting must survive restart");
      assert.ok(await second.getSession("never_restart" as never));
    } finally {
      second.close();
    }
  } finally {
    cleanup(root);
  }
});

test("R3: Never (0) mode reports no retention-eligible sessions", async () => {
  const { store, root } = createStore();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 0, autoCleanupEnabled: true });
    await seedAgedSession(store, root, "never_stats", 1000);
    const stats = await store.getDatabaseStorageStats([]);
    assert.equal(stats.eligibleSessions, 0, "Never mode has no age-eligible session");
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R4: an unreadable persisted config fails safe and never auto-cleans", async () => {
  const { store, root, dbPath } = createStore();
  try {
    const raw = new DatabaseSync(dbPath);
    try {
      raw
        .prepare(
          "INSERT INTO local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated) VALUES ('global', 'default', 'storage', 'retention_config', '{not json', 1, 0, 0)",
        )
        .run();
    } finally {
      raw.close();
    }

    const config = await store.getStorageRetentionConfig();
    assert.equal(config.autoCleanupEnabled, false, "unreadable config must not enable destructive cleanup");
    await seedAgedSession(store, root, "corrupt_config", 1000);
    const result = await store.runCleanupPass();
    assert.equal(result.deletedSessions, 0, "unreadable config must preserve sessions");
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R5: negative, fractional and out-of-range retention is rejected at the boundary", async () => {
  const { store, root } = createStore();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 60 });
    for (const invalid of [-5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 10_000_000_000]) {
      await assert.rejects(store.setStorageRetentionConfig({ retentionMinutes: invalid }));
      const config = await store.getStorageRetentionConfig();
      assert.equal(config.retentionMinutes, 60, "invalid retention " + String(invalid) + " must not be stored");
    }
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R6: Never (0) mode keeps the explicit user delete path working", async () => {
  const { store, root } = createStore();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 0, autoCleanupEnabled: true });
    await seedAgedSession(store, root, "never_manual_delete", 60);
    const deleted = await store.deleteSession("never_manual_delete" as never, { force: true });
    assert.equal(deleted, true, "explicit delete must stay available under Never");
    assert.equal(await store.getSession("never_manual_delete" as never), null);
  } finally {
    store.close();
    cleanup(root);
  }
});
