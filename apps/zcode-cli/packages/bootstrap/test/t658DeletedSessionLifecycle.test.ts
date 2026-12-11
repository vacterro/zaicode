import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { projectIdFromDirectory } from "../src/app/paths.js";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import {
  createHostQueueEligibilityProbe,
  createHostQueuedSessionLister,
  isSessionMarkedDeleted,
  resetDeletedSessionFenceForTest,
  sessionArchivedAtDrainBoundary,
} from "../src/zcode-protocol/session-queue-eligibility.js";
import { createDefaultAppRuntimePreferences } from "../src/zcode-protocol/server-types.js";

/**
 * T-658 (S01-S08) end-to-end durable SQLite + V4 lifecycle acceptance:
 * Proves that deleting a session with pending admitted input and an active goal
 * permanently removes it from SQLite, fences late resumes/callbacks, survives
 * Host restart with zero resurrection, preserves archived sessions as inactive,
 * and leaves unrelated active sessions and new session creation intact.
 */
test("T-658 S01-S08: deleted session with admitted input + goal never resurrects across late callbacks or Host restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t658-lifecycle-"));
  const dbPath = join(root, "db.sqlite");
  const ws = join(root, "workspace-main");
  const projectID = projectIdFromDirectory(ws);

  const deletedId = "sess_t658_deleted" as never;
  const archivedId = "sess_t658_archived" as never;
  const healthyId = "sess_t658_healthy" as never;

  const store1 = new SqliteSessionStore({ dbPath });
  let gateway1: ReturnType<typeof createConversationV4Gateway> | null = null;
  try {
    for (const [id, title] of [
      [deletedId, "Deleted session with pending queue + goal"],
      [archivedId, "Archived session preserved inactive"],
      [healthyId, "Healthy unrelated session"],
    ] as const) {
      await store1.createSession({
        id,
        projectID,
        directory: ws,
        slug: String(id),
        title,
        version: "test",
      });
      await store1.saveSessionInput({
        id: `input_${String(id)}`,
        sessionID: id,
        kind: "sendText",
        delivery: "queue",
        payload: { text: `queued for ${String(id)}`, intent: { admissionSeq: 0, admittedAt: 1 } },
      });
    }
    // Give the deleted session an active goal (reproducing real T-658 cleanup blocker).
    await store1.setTarget({
      sessionID: deletedId,
      objective: "long-running goal that must not resurrect after delete",
    });
    // Archive archivedId (S01).
    await store1.updateSession({ id: archivedId, timeArchived: Date.now() });

    const context1: any = {
      deps: { cwd: ws, env: {}, sessionStore: store1 },
      sessions: new Map(),
      v4Interactions: { hasPendingForSession: () => false },
      appRuntimePreferences: createDefaultAppRuntimePreferences(),
      notify: () => {},
    };
    gateway1 = createConversationV4Gateway(context1);
    context1.v4Gateway = gateway1;

    // S01: archived session is preserved in SQLite but excluded from queue discovery & drain boundary.
    assert.ok(await store1.getSession(archivedId), "S01: archived row stays preserved");
    assert.equal(await createHostQueueEligibilityProbe(context1)(archivedId), false);
    assert.equal(await sessionArchivedAtDrainBoundary(context1, archivedId), true);

    // Before delete: both deletedId and healthyId show as eligible queued sessions.
    const beforeDelete = (await createHostQueuedSessionLister(context1)()).map((s) => s.sessionId).sort();
    assert.deepEqual(beforeDelete, [deletedId, healthyId].sort());

    // Delete deletedId through real V4 deleteSession command (even with admitted input + active goal!).
    const ack = await gateway1.handleCommand({
      commandId: "cmd-delete-t658",
      clientId: "client-t658",
      issuedAt: 10,
      sessionId: deletedId,
      type: "deleteSession",
      payload: {},
    });
    assert.equal(ack.status, "accepted", `expected accepted delete ACK, got ${JSON.stringify(ack)}`);
    assert.equal((ack.result as { outcome?: string })?.outcome, "deleted");

    // S02/S03/S04: deletion fence active, SQLite row gone, late resumePersistedSession returns notFound.
    assert.equal(isSessionMarkedDeleted(deletedId), true);
    assert.equal(await store1.getSession(deletedId), null);
    assert.equal(await createHostQueueEligibilityProbe(context1)(deletedId), false);
    assert.equal(await sessionArchivedAtDrainBoundary(context1, deletedId), true);
    const lateResume = await (gateway1 as any).host.resumePersistedSession(deletedId);
    assert.equal(lateResume.status, "notFound", "late callback/resume cannot revive deleted session");

    // S08: healthy unrelated session stays intact & eligible.
    const afterDelete = (await createHostQueuedSessionLister(context1)()).map((s) => s.sessionId);
    assert.deepEqual(afterDelete, [healthyId]);
  } finally {
    gateway1?.dispose();
    store1.close();
  }

  // S06: Simulate full Host restart (fresh process memory -> reset in-memory deletion fence + fresh SqliteSessionStore).
  resetDeletedSessionFenceForTest();
  const store2 = new SqliteSessionStore({ dbPath });
  try {
    const context2: any = {
      deps: { cwd: ws, env: {}, sessionStore: store2 },
      sessions: new Map(),
      appRuntimePreferences: createDefaultAppRuntimePreferences(),
    };
    assert.equal(await store2.getSession(deletedId), null, "S06: deleted session stays absent after restart");
    assert.deepEqual(
      (await createHostQueuedSessionLister(context2)()).map((s) => s.sessionId),
      [healthyId],
      "S06: cold restart recovery discovers ONLY healthy session, never deleted or archived",
    );
    assert.equal(
      await sessionArchivedAtDrainBoundary(context2, deletedId),
      true,
      "S06: drain boundary stays closed for deleted session even without in-memory fence",
    );
    // S07: User-requested brand new session creation still works cleanly.
    const createdId = "sess_t658_new_user_session" as never;
    await store2.createSession({
      id: createdId,
      projectID,
      directory: ws,
      slug: "new-user-session",
      title: "New intentional session",
      version: "test",
    });
    assert.ok(await store2.getSession(createdId), "S07: intentional new session works normally");
  } finally {
    resetDeletedSessionFenceForTest();
    store2.close();
    rmSync(root, { recursive: true, force: true });
  }
});
