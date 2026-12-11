import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { StorageCoordinator } from "../src/storage/storage-coordinator.js";
import { sessionMgmtHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-mgmt.js";
import type { V4CommandCoreHost } from "../src/zcode-protocol-v4/commands/types.js";

test("StorageCoordinator: startup scan, interval scheduling, and manual trigger", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-test-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });

  try {
    const now = Date.now();
    const oldTime = now - 60 * 60 * 1000;

    await store.createSession({
      id: "sess_coord_1" as any,
      projectID: "proj_coord" as any,
      slug: "coord_1",
      directory: root,
      title: "Coord Session 1",
      version: "1",
      time: { created: oldTime, updated: oldTime },
    });

    let activeQueried = false;
    const coordinator = new StorageCoordinator({
      store,
      getActiveSessionIds: () => {
        activeQueried = true;
        return [];
      },
    });

    coordinator.start();
    assert.equal(activeQueried, true, "Startup scan must query active sessions");

    // Check stats
    const stats = await coordinator.getStats();
    assert.ok(stats.storage.totalSizeBytes > 0);
    assert.equal(stats.config.autoCleanupEnabled, true);

    // Manual scan
    const scanResult = await coordinator.triggerScan({ forceAllEligible: true });
    assert.ok(scanResult.status === "completed" || scanResult.status === "skipped_active_work");

    coordinator.stop();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("StorageCoordinator preserves partial deletion truth even when logging fails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-log-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  const result = { status: "failed" as const, deletedSessions: 1, remainingEligible: 0,
    remainingEligibleKnown: false, preservedActive: 0, durationMs: 3, error: "late storage failure" };
  t.mock.method(store, "runCleanupPass", async () => result);
  const log: string[] = [];
  const coordinator = new StorageCoordinator({ store, logger: {
    info(message) { log.push(message); throw new Error("logger failed"); },
    warn(message) { log.push(message); throw new Error("logger failed"); },
  } });
  try {
    assert.deepEqual(await coordinator.triggerScan(), result);
    assert.ok(log.every(message => !message.includes("Completed cleanup")));
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Session commands: closeSession keeps DB history, deleteSession purges DB history and refuses executing work", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-cmd-test-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });

  try {
    await store.createSession({
      id: "sess_close_test" as any,
      projectID: "proj_1" as any,
      slug: "close_test",
      directory: root,
      title: "Close Test",
      version: "1",
    });

    await store.createSession({
      id: "sess_del_test" as any,
      projectID: "proj_1" as any,
      slug: "del_test",
      directory: root,
      title: "Delete Test",
      version: "1",
    });

    let closedSessions: string[] = [];
    let deletedRecords: string[] = [];
    let executingSessionId: string | null = null;

    const mockHost: V4CommandCoreHost = {
      closeSession: async (sessionId: string) => {
        closedSessions.push(sessionId);
      },
      deleteSessionRecord: async (sessionId: string) => {
        closedSessions.push(sessionId);
        deletedRecords.push(sessionId);
        const deleted = await store.deleteSession(sessionId as any);
        assert.equal(deleted, true);
        return "deleted";
      },
      isSessionExecuting: (sessionId: string) => {
        return sessionId === executingSessionId;
      },
      getRecord: (sessionId: string) => {
        return { app: { sessionId } } as any;
      },
    };

    // 1. closeSession: closes runtime, but does not call deleteSessionRecord
    const closeResult = await sessionMgmtHandlers.closeSession(mockHost, {
      commandId: "cmd_close_1",
      sessionId: "sess_close_test",
      type: "closeSession",
      payload: {},
    });
    assert.equal(closeResult, undefined);
    assert.equal(closedSessions.includes("sess_close_test"), true);
    assert.equal(deletedRecords.includes("sess_close_test"), false);

    const closeStillInDb = await store.getSession("sess_close_test" as any);
    assert.ok(closeStillInDb, "closeSession must preserve DB rows");

    // 2. deleteSession while executing: refused
    executingSessionId = "sess_del_test";
    await assert.rejects(
      async () => {
        await sessionMgmtHandlers.deleteSession(mockHost, {
          commandId: "cmd_del_1",
          sessionId: "sess_del_test",
          type: "deleteSession",
          payload: {},
        });
      },
      { message: /cannot delete session while work is actively executing/ },
      "deleteSession must reject when session is actively executing",
    );

    // 3. deleteSession when idle: closes runtime and deletes from DB
    executingSessionId = null;
    const delResult = await sessionMgmtHandlers.deleteSession(mockHost, {
      commandId: "cmd_del_2",
      sessionId: "sess_del_test",
      type: "deleteSession",
      payload: {},
    });
    assert.deepEqual(delResult, {
      type: "deleteSession", sessionId: "sess_del_test", outcome: "deleted",
    });
    assert.equal(closedSessions.includes("sess_del_test"), true);
    assert.equal(deletedRecords.includes("sess_del_test"), true);

    const delInDb = await store.getSession("sess_del_test" as any);
    assert.equal(delInDb, null, "deleteSession must permanently delete DB rows");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
