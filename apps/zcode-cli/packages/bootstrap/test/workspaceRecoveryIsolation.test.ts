import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "@zcode/adapters";
import { projectIdFromDirectory } from "../src/app/paths.js";
import {
  createHostPausedSessionLister,
  createHostQueueEligibilityProbe,
  createHostQueuedSessionLister,
  isSessionMarkedDeleted,
  markSessionDeleted,
  resetDeletedSessionFenceForTest,
  sessionArchivedAtDrainBoundary,
} from "../src/zcode-protocol/session-queue-eligibility.js";
import { createDefaultAppRuntimePreferences } from "../src/zcode-protocol/server-types.js";

test("host queue recovery isolates discovery and eligibility strictly to the agent workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-workspace-isolation-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  const wsA = join(root, "workspace-alpha");
  const wsB = join(root, "workspace-beta");
  try {
    await store.createSession({
      id: "sess_a_queued" as never,
      projectID: projectIdFromDirectory(wsA),
      slug: "sess_a_queued",
      directory: wsA,
      title: "alpha queued",
      version: "test",
    });
    await store.createSession({
      id: "sess_b_queued" as never,
      projectID: projectIdFromDirectory(wsB),
      slug: "sess_b_queued",
      directory: wsB,
      title: "beta queued",
      version: "test",
    });
    await store.createSession({
      id: "sess_a_paused" as never,
      projectID: projectIdFromDirectory(wsA),
      slug: "sess_a_paused",
      directory: wsA,
      title: "alpha paused",
      version: "test",
    });
    await store.createSession({
      id: "sess_b_paused" as never,
      projectID: projectIdFromDirectory(wsB),
      slug: "sess_b_paused",
      directory: wsB,
      title: "beta paused",
      version: "test",
    });

    for (const sid of ["sess_a_queued", "sess_b_queued", "sess_a_paused", "sess_b_paused"]) {
      await store.saveSessionInput({
        id: `item_${sid}`,
        sessionID: sid as never,
        kind: "sendText",
        delivery: "queue",
        payload: { text: `msg ${sid}`, intent: { admissionSeq: 0, admittedAt: 0 } },
      });
    }
    const now = Date.now();
    for (const sid of ["sess_a_paused", "sess_b_paused"]) {
      await store.saveSessionEntry({
        id: `v4_queue_state:${sid}`,
        sessionID: sid as never,
        type: "v4/queue_state",
        time: { created: now, updated: now },
        data: { autoDrain: false, pauseReason: "system_error", pauseOrigin: "system" },
      } as never);
    }

    const contextA = {
      deps: { cwd: wsA, env: {}, sessionStore: store } as never,
      appRuntimePreferences: createDefaultAppRuntimePreferences(),
    };
    const contextB = {
      deps: { cwd: wsB, env: {}, sessionStore: store } as never,
      appRuntimePreferences: createDefaultAppRuntimePreferences(),
    };

    const queuedA = await createHostQueuedSessionLister(contextA)();
    const queuedB = await createHostQueuedSessionLister(contextB)();
    const pausedA = await createHostPausedSessionLister(contextA)();
    const pausedB = await createHostPausedSessionLister(contextB)();

    assert.deepEqual(queuedA.map((s) => s.sessionId), ["sess_a_queued"]);
    assert.deepEqual(queuedB.map((s) => s.sessionId), ["sess_b_queued"]);
    assert.deepEqual(pausedA.map((s) => s.sessionId), ["sess_a_paused"]);
    assert.deepEqual(pausedB.map((s) => s.sessionId), ["sess_b_paused"]);

    const eligibleA = createHostQueueEligibilityProbe(contextA);
    assert.equal(await eligibleA("sess_a_queued"), true);
    assert.equal(await eligibleA("sess_b_queued"), false, "foreign workspace session must be ineligible");
    assert.equal(await eligibleA("sess_b_paused"), false, "foreign workspace paused session must be ineligible");

    // S02/S06: deleted session is fenced from queue discovery, eligibility, and drain boundary
    markSessionDeleted("sess_a_queued");
    assert.equal(isSessionMarkedDeleted("sess_a_queued"), true);
    assert.equal(await eligibleA("sess_a_queued"), false, "deleted session is ineligible even if late read sees row");
    assert.deepEqual(await createHostQueuedSessionLister(contextA)(), [], "deleted session excluded from queued lister");
    assert.equal(
      await sessionArchivedAtDrainBoundary(contextA, "sess_a_queued"),
      true,
      "drain boundary blocks deleted session",
    );
    assert.equal(
      await sessionArchivedAtDrainBoundary(contextA, "sess_missing_deleted_from_db"),
      true,
      "missing persisted session in SQLite must NOT be treated as eligible at drain boundary",
    );
    assert.equal(
      await sessionArchivedAtDrainBoundary(contextA, "sess_new_deferred_draft", { allowMissing: true }),
      false,
      "explicitly deferred brand-new draft remains allowed",
    );
  } finally {
    resetDeletedSessionFenceForTest();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
