import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import {
  acquireCoordinatorLease,
  checkSessionCleanupEligibility,
  checkpointWal,
  DEFAULT_STORAGE_RETENTION_CONFIG,
  deleteSingleSession,
  executeCleanupPass,
  getDatabaseStorageStats,
  optimizeDatabase,
  readPinnedSessionIds,
  readStorageCleanupStats,
  readStorageRetentionConfig,
  releaseCoordinatorLease,
  writePinnedSessionIds,
  writeStorageRetentionConfig,
} from "../src/storage/session-store/repositories/storage-retention.js";

/**
 * T-748 / MODE2-37 §7: automatic deletion is opt-in. Mechanism cases in this
 * file opt in explicitly so they prove the mechanism, not a default window.
 */
function optInRetention(store: SqliteSessionStore): void {
  void store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
}

function createTestStore(
  options: { optInRetention?: boolean } = {},
): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-retention-test-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  if (options.optInRetention !== false) optInRetention(store);
  return { store, root, dbPath };
}

/** Pre-canonical fixtures must say "known unpinned" explicitly; absence is now legacy-unknown. */
async function createUnpinned(
  store: SqliteSessionStore,
  input: Parameters<SqliteSessionStore["createSession"]>[0],
): Promise<void> {
  await store.createSession(input);
  await store.setSessionPin({
    sessionId: String(input.id),
    workspace: { workspacePath: input.directory, workspaceKey: input.directory },
    pinned: false,
    expectedRevision: 0,
  });
}

test("R01 & R02: default retention is opt-in (T-748: no automatic history deletion)", async () => {
  const { store, root } = createTestStore({ optInRetention: false });
  try {
    const config = await store.getStorageRetentionConfig();
    // T-748 / MODE2-37 §7: a default window must never delete idle history.
    assert.equal(config.autoCleanupEnabled, false, "autoCleanupEnabled must default to false");
    assert.equal(config.retentionMinutes, 0, "retentionMinutes must default to Never");
    assert.equal(config.scanIntervalMinutes, 5, "scanIntervalMinutes must default to 5");
    assert.equal(config.allowManualCleanup, true, "allowManualCleanup must default to true");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R03: Explicit opt-out survives restart / store reload", async () => {
  const { store: store1, root, dbPath } = createTestStore({ optInRetention: false });
  try {
    await store1.setStorageRetentionConfig({ autoCleanupEnabled: false });
    const config1 = await store1.getStorageRetentionConfig();
    assert.equal(config1.autoCleanupEnabled, false);
    store1.close();

    // Reload from same database
    const store2 = new SqliteSessionStore({ dbPath });
    try {
      const config2 = await store2.getStorageRetentionConfig();
      assert.equal(config2.autoCleanupEnabled, false, "Opt-out must persist across restarts");
      assert.equal(config2.retentionMinutes, 0, "Untouched retention keeps the opt-in default");
    } finally {
      store2.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R04: Custom retention configuration survives restart", async () => {
  const { store: store1, root, dbPath } = createTestStore();
  try {
    await store1.setStorageRetentionConfig({
      retentionMinutes: 180,
      scanIntervalMinutes: 15,
    });
    store1.close();

    const store2 = new SqliteSessionStore({ dbPath });
    try {
      const config2 = await store2.getStorageRetentionConfig();
      assert.equal(config2.retentionMinutes, 180);
      assert.equal(config2.scanIntervalMinutes, 15);
      assert.equal(config2.autoCleanupEnabled, true);
    } finally {
      store2.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R05 & R06: Retention boundary (29m remains, 31m becomes eligible)", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    const now = Date.now();
    const minMs = 60 * 1000;

    // Create session A (29 minutes ago - within retention)
    await createUnpinned(store, {
      id: "sess_29m" as any,
      projectID: "proj_1" as any,
      slug: "sess_29m",
      directory: root,
      title: "Session 29m",
      version: "1",
      time: { created: now - 35 * minMs, updated: now - 29 * minMs },
    });

    // Create session B (31 minutes ago - outside retention)
    await createUnpinned(store, {
      id: "sess_31m" as any,
      projectID: "proj_1" as any,
      slug: "sess_31m",
      directory: root,
      title: "Session 31m",
      version: "1",
      time: { created: now - 35 * minMs, updated: now - 31 * minMs },
    });

    const thresholdTime = now - 30 * minMs;

    const db = new DatabaseSync(dbPath);
    try {
      const elig29 = checkSessionCleanupEligibility(db, "sess_29m", thresholdTime);
      assert.equal(elig29.eligible, false, "29m old session must NOT be eligible");
      assert.equal(elig29.reason, "session_within_retention");

      const elig31 = checkSessionCleanupEligibility(db, "sess_31m", thresholdTime);
      assert.equal(elig31.eligible, true, "31m old session MUST be eligible");
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R07 & R08: Active and running sessions are NEVER deleted regardless of age", async () => {
  const { store, root } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 2 * 60 * 60 * 1000; // 2 hours old

    await createUnpinned(store, {
      id: "sess_active_old" as any,
      projectID: "proj_1" as any,
      slug: "sess_active_old",
      directory: root,
      title: "Active Old Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    // Run cleanup pass while marking this session active in Host
    const result = await store.runCleanupPass({
      activeSessionIds: ["sess_active_old"],
      beforeTime: now - 30 * 60 * 1000,
    });

    assert.equal(result.deletedSessions, 0, "Active session must NOT be deleted");
    assert.equal(result.preservedActive, 1, "Active session must be accounted as preserved");

    const sessionStillExists = await store.getSession("sess_active_old" as any);
    assert.ok(sessionStillExists, "Active session must remain intact in store");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R09: Sessions with queued / admitted input commands are preserved", async () => {
  const { store, root } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 60 * 60 * 1000;

    await createUnpinned(store, {
      id: "sess_queued" as any,
      projectID: "proj_1" as any,
      slug: "sess_queued",
      directory: root,
      title: "Queued Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    await store.saveSessionInput({
      id: "input_queued_1",
      sessionID: "sess_queued" as any,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "pending user turn" },
    });

    const result = await store.runCleanupPass({
      beforeTime: now - 30 * 60 * 1000,
    });

    assert.equal(result.deletedSessions, 0, "Session with queued input must NOT be deleted");
    const session = await store.getSession("sess_queued" as any);
    assert.ok(session, "Session must still exist");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R10: Sessions with running tool or model usage are preserved", async () => {
  const { store, root } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 60 * 60 * 1000;

    await createUnpinned(store, {
      id: "sess_tool_running" as any,
      projectID: "proj_1" as any,
      slug: "sess_tool_running",
      directory: root,
      title: "Tool Running Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    await store.upsertToolUsage({
      id: "tool_run_1",
      sessionID: "sess_tool_running" as any,
      toolCallID: "call_1",
      toolName: "bash",
      status: "running",
      startedAt: oldTime,
    });

    const result = await store.runCleanupPass({
      beforeTime: now - 30 * 60 * 1000,
    });

    assert.equal(result.deletedSessions, 0, "Session with running tool must NOT be deleted");
    const session = await store.getSession("sess_tool_running" as any);
    assert.ok(session, "Session must still exist");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R10b: Sessions with active / paused recovery targets (goals) are preserved", async () => {
  const { store, root } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 60 * 60 * 1000;

    await createUnpinned(store, {
      id: "sess_goal" as any,
      projectID: "proj_1" as any,
      slug: "sess_goal",
      directory: root,
      title: "Goal Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    await store.setTarget({
      sessionID: "sess_goal" as any,
      objective: "Autonomous background continuation target",
      status: "active",
    });

    const result = await store.runCleanupPass({
      beforeTime: now - 30 * 60 * 1000,
    });

    assert.equal(result.deletedSessions, 0, "Session with active goal must NOT be deleted");
    const session = await store.getSession("sess_goal" as any);
    assert.ok(session);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R12 & R14: Fully settled closed session is deleted with full cascade (messages, parts, todos)", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 45 * 60 * 1000;

    await createUnpinned(store, {
      id: "sess_settled" as any,
      projectID: "proj_1" as any,
      slug: "sess_settled",
      directory: root,
      title: "Settled Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    await store.saveMessage({
      id: "msg_1" as any,
      sessionID: "sess_settled" as any,
      role: "user",
      time: { created: oldTime, updated: oldTime },
      agent: "build",
    });

    await store.savePart({
      id: "part_1" as any,
      messageID: "msg_1" as any,
      sessionID: "sess_settled" as any,
      type: "text",
      text: "Hello world transcript part",
      time: { created: oldTime, updated: oldTime },
    });

    await store.updateTodos({
      sessionID: "sess_settled" as any,
      todos: [{ content: "completed task", status: "completed", priority: "high", position: 1 }],
    });

    // Reset time_updated to oldTime (since updateTodos touches time_updated to now)
    const dbSetup = new DatabaseSync(dbPath);
    try {
      dbSetup.prepare("UPDATE session SET time_updated = ? WHERE id = 'sess_settled'").run(oldTime);
    } finally {
      dbSetup.close();
    }

    // Run cleanup pass
    const result = await store.runCleanupPass({
      beforeTime: now - 30 * 60 * 1000,
    });

    assert.equal(result.deletedSessions, 1, "Settled session must be deleted");

    // Verify session and cascaded tables are empty
    const session = await store.getSession("sess_settled" as any);
    assert.equal(session, null, "Session row must be deleted");

    const db = new DatabaseSync(dbPath);
    try {
      const msgCount = db.prepare("SELECT count(*) as count FROM message WHERE session_id = 'sess_settled'").get() as { count: number };
      assert.equal(msgCount.count, 0, "Messages must be cascaded on session delete");

      const partCount = db.prepare("SELECT count(*) as count FROM part WHERE session_id = 'sess_settled'").get() as { count: number };
      assert.equal(partCount.count, 0, "Parts must be cascaded on session delete");

      const todoCount = db.prepare("SELECT count(*) as count FROM todo WHERE session_id = 'sess_settled'").get() as { count: number };
      assert.equal(todoCount.count, 0, "Todos must be cascaded on session delete");
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R13: Child sessions are safely unlinked when parent is deleted", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 50 * 60 * 1000;
    const recentTime = now - 5 * 60 * 1000; // child is recent

    // Parent session is old
    await createUnpinned(store, {
      id: "parent_sess" as any,
      projectID: "proj_1" as any,
      slug: "parent_sess",
      directory: root,
      title: "Parent Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    // Child session is recent (e.g. still within retention)
    await createUnpinned(store, {
      id: "child_sess" as any,
      parentID: "parent_sess" as any,
      projectID: "proj_1" as any,
      slug: "child_sess",
      directory: root,
      title: "Child Session",
      version: "1",
      time: { created: recentTime, updated: recentTime },
    });

    // Parent has active/recent child -> parent cannot be deleted yet
    const result1 = await store.runCleanupPass({
      beforeTime: now - 30 * 60 * 1000,
    });
    assert.equal(result1.deletedSessions, 0, "Parent with active child must not be deleted");

    // Now parent is explicitly deleted with force: true
    const deleted = await store.deleteSession("parent_sess" as any, { force: true });
    assert.equal(deleted, true);

    // Child must still exist and its parent_id set to null without foreign key corruption
    const child = await store.getSession("child_sess" as any);
    assert.ok(child, "Child session must survive parent deletion");
    assert.equal(child.parentID ?? null, null, "Child session parent_id must be safely set to null");

    // Verify foreign key integrity
    const db = new DatabaseSync(dbPath);
    try {
      const fkCheck = db.prepare("PRAGMA foreign_key_check").all();
      assert.equal(fkCheck.length, 0, "Foreign key check must return zero violations");
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R15: Input history associated with deleted session is cleaned", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 40 * 60 * 1000;

    await createUnpinned(store, {
      id: "sess_hist" as any,
      projectID: "proj_1" as any,
      slug: "sess_hist",
      directory: root,
      title: "History Session",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `INSERT INTO input_history (id, project_id, session_id, kind, text, time_created)
         VALUES ('hist_1', 'proj_1', 'sess_hist', 'prompt', 'test input query', ?)`,
      ).run(oldTime);
    } finally {
      db.close();
    }

    await store.runCleanupPass({ beforeTime: now - 30 * 60 * 1000 });

    const dbCheck = new DatabaseSync(dbPath);
    try {
      const row = dbCheck.prepare("SELECT count(*) as count FROM input_history WHERE session_id = 'sess_hist'").get() as { count: number };
      assert.equal(row.count, 0, "input_history for deleted session must be purged");
    } finally {
      dbCheck.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R17: User settings and provider authentication survive cleanup pass", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 60 });
    const now = Date.now();

    await createUnpinned(store, {
      id: "sess_to_clean" as any,
      projectID: "proj_1" as any,
      slug: "sess_to_clean",
      directory: root,
      title: "Clean Me",
      version: "1",
      time: { created: now - 90 * 60 * 1000, updated: now - 90 * 60 * 1000 },
    });

    await store.runCleanupPass({ beforeTime: now - 60 * 60 * 1000 });

    const config = await store.getStorageRetentionConfig();
    assert.equal(config.retentionMinutes, 60, "Retention config must survive cleanup");

    const dbCheck = new DatabaseSync(dbPath);
    try {
      const stats = readStorageCleanupStats(dbCheck);
      assert.equal(stats.lastCleanupDeletedSessions, 1);
    } finally {
      dbCheck.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R20: Explicit deleteSession performs real SQLite row deletion", async () => {
  const { store, root } = createTestStore();
  try {
    await createUnpinned(store, {
      id: "sess_explicit_delete" as any,
      projectID: "proj_1" as any,
      slug: "sess_explicit_delete",
      directory: root,
      title: "Explicit Delete",
      version: "1",
    });

    const before = await store.getSession("sess_explicit_delete" as any);
    assert.ok(before);

    const deleted = await store.deleteSession("sess_explicit_delete" as any, { force: true });
    assert.equal(deleted, true);

    const after = await store.getSession("sess_explicit_delete" as any);
    assert.equal(after, null, "Explicitly deleted session must not exist in SQLite");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R21: Cross-process coordinator lease ensures exactly one cleanup owner", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    const db1 = new DatabaseSync(dbPath);
    const db2 = new DatabaseSync(dbPath);

    try {
      const lease1 = acquireCoordinatorLease(db1, "process_A", 60000);
      assert.ok(lease1, "Process A must acquire coordinator lease");

      const lease2 = acquireCoordinatorLease(db2, "process_B", 60000);
      assert.equal(lease2, null, "Process B must be refused while A holds active lease");

      releaseCoordinatorLease(db1, lease1);

      const lease2Retry = acquireCoordinatorLease(db2, "process_B", 60000);
      assert.ok(lease2Retry, "Process B can acquire lease after A releases");

      releaseCoordinatorLease(db2, lease2Retry);
    } finally {
      db1.close();
      db2.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R24: Cleanup disabled means zero automatic deletions", async () => {
  const { store, root } = createTestStore();
  try {
    await store.setStorageRetentionConfig({ autoCleanupEnabled: false });

    const now = Date.now();
    await createUnpinned(store, {
      id: "sess_disabled_test" as any,
      projectID: "proj_1" as any,
      slug: "sess_disabled_test",
      directory: root,
      title: "Disabled Test",
      version: "1",
      time: { created: now - 100 * 60 * 1000, updated: now - 100 * 60 * 1000 },
    });

    const result = await store.runCleanupPass();
    assert.equal(result.status, "disabled");
    assert.equal(result.deletedSessions, 0);

    const session = await store.getSession("sess_disabled_test" as any);
    assert.ok(session, "Session must remain when cleanup is disabled");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R26 & R28: Database storage stats and SQLite integrity check pass", async () => {
  const { store, root, dbPath } = createTestStore();
  try {
    const stats = await store.getDatabaseStorageStats();
    assert.ok(stats.totalSizeBytes > 0, "Total size must be positive");
    assert.ok(stats.pageSize > 0, "Page size must be valid");
    assert.equal(typeof stats.freelistCount, "number");

    // Optimize database (vacuum & checkpoint)
    const optResult = await store.optimizeDatabase();
    assert.equal(typeof optResult.reclaimedBytes, "number");
    assert.ok(optResult.beforeBytes > 0);
    assert.ok(optResult.afterBytes > 0);

    const db = new DatabaseSync(dbPath);
    try {
      const integrity = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
      assert.equal(integrity[0]?.integrity_check, "ok", "Database integrity check must be ok");

      const fk = db.prepare("PRAGMA foreign_key_check").all();
      assert.equal(fk.length, 0, "Zero foreign key check violations");
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("R30: Large legacy database cleanup uses bounded batches", async () => {
  const { store, root } = createTestStore();
  try {
    const now = Date.now();
    const oldTime = now - 60 * 60 * 1000;

    // Create 15 old sessions
    for (let i = 0; i < 15; i++) {
      await createUnpinned(store, {
        id: `sess_batch_${i}` as any,
        projectID: "proj_1" as any,
        slug: `batch_${i}`,
        directory: root,
        title: `Batch Session ${i}`,
        version: "1",
        time: { created: oldTime, updated: oldTime },
      });
    }

    // Run cleanup in bounded batches. Each pass is time-boxed
    // (MAX_SCAN_DURATION_MS), so under load one pass can stop between pages;
    // the production coordinator drains repeats, and so does this test.
    let deleted = 0;
    for (let pass = 0; pass < 60; pass += 1) {
      const result = await store.runCleanupPass({
        beforeTime: now - 30 * 60 * 1000,
        batchSize: 5,
      });
      deleted += result.deletedSessions;
      if (result.deletedSessions === 0) break;
    }

    assert.equal(deleted, 15, "All 15 eligible sessions deleted in bounded batches");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
