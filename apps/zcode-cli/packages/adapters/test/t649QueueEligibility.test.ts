import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

/**
 * T-649 §5/§6: the two automatic recovery entrypoints (the paused index and the
 * ordinary-delivery index) must enumerate ELIGIBLE candidates, not every row
 * that happens to be admitted. Archived sessions are preserved but never
 * activated unattended; a durable pause fact stays with the paused entrypoint;
 * the lane split is reported instead of being silently flattened.
 */

function storeRoot(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t649-eligibility-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  return { store, root };
}

async function session(store: SqliteSessionStore, id: string, directory: string): Promise<void> {
  await store.createSession({
    id: id as never,
    projectID: "proj_t649" as never,
    slug: id,
    directory,
    title: id,
    version: "test",
  });
}

async function queueState(
  store: SqliteSessionStore,
  sessionID: string,
  data: Record<string, unknown>,
): Promise<void> {
  const updated = Date.now();
  await store.saveSessionEntry({
    id: `v4_queue_state:${sessionID}`,
    sessionID: sessionID as never,
    type: "v4/queue_state",
    time: { created: updated, updated },
    data,
  } as never);
}

async function admit(
  store: SqliteSessionStore,
  id: string,
  sessionID: string,
  delivery: "startNow" | "guide" | "queue" = "queue",
): Promise<void> {
  await store.saveSessionInput({
    id,
    sessionID: sessionID as never,
    kind: delivery === "queue" ? "sendText" : "sendText",
    delivery,
    payload: { text: `${delivery} ${id}`, intent: { admissionSeq: 0, admittedAt: 0 } },
  });
}

test("T649-E1: a normal queue with no pause fact is an ordinary-delivery candidate", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_live", root);
    await admit(store, "item_a", "sess_live");
    const rows = await store.listAdmittedSessionInputSessions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.sessionID, "sess_live");
    assert.equal(rows[0]!.itemCount, 1);
    assert.equal(rows[0]!.headItemId, "item_a");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E2: an archived session is neither activated nor deleted", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_archived", root);
    await admit(store, "item_archived", "sess_archived");
    await queueState(store, "sess_archived", {
      autoDrain: false,
      pauseReason: "system_error",
      pauseOrigin: "system",
      pauseReasonCode: "TurnToolFailed",
    });
    await store.updateSession({
      id: "sess_archived" as never,
      timeArchived: Date.now(),
    });

    assert.deepEqual(
      await store.listAdmittedSessionInputSessions(),
      [],
      "an archived session is not an unattended ordinary-delivery candidate",
    );
    assert.deepEqual(
      await store.listAllSessionQueuePauses(),
      [],
      "the paused entrypoint applies the same archive fence",
    );
    const ledger = await store.listSessionInputs({
      sessionID: "sess_archived" as never,
      status: "admitted",
    });
    assert.equal(ledger.length, 1, "the queued input is preserved, not discarded");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E3: a durable pause fact excludes the row from ordinary delivery", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_paused", root);
    await admit(store, "item_paused", "sess_paused");
    await queueState(store, "sess_paused", { autoDrain: false, pauseReason: "system_error" });

    assert.deepEqual(await store.listAdmittedSessionInputSessions(), []);
    const paused = await store.listAllSessionQueuePauses();
    assert.equal(paused.length, 1, "the paused index owns the queue instead");
    assert.equal(paused[0]!.sessionID, "sess_paused");
    assert.equal(paused[0]!.autoDrain, false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E4: the lane split is reported, and the head is the admitted FIFO head", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_lanes", root);
    await admit(store, "item_guide", "sess_lanes", "guide");
    await admit(store, "item_queue", "sess_lanes", "queue");
    await admit(store, "item_now", "sess_lanes", "startNow");

    const rows = await store.listAdmittedSessionInputSessions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.itemCount, 3, "every admitted lane is visible to recovery");
    assert.equal(rows[0]!.headItemId, "item_guide", "admitted_sequence decides the head");
    assert.equal(rows[0]!.guideItemCount, 1);
    assert.equal(rows[0]!.startNowItemCount, 1);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E5: an explicit restore makes the queue eligible again", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_restore", root);
    await admit(store, "item_restore", "sess_restore");
    await store.updateSession({ id: "sess_restore" as never, timeArchived: Date.now() });
    assert.deepEqual(await store.listAdmittedSessionInputSessions(), []);

    await store.updateSession({ id: "sess_restore" as never, timeArchived: null });
    const rows = await store.listAdmittedSessionInputSessions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.sessionID, "sess_restore");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E7: 250 stored sessions with 32 pending queues stay a bounded scan", async () => {
  const { store, root } = storeRoot();
  try {
    // §10 says multiday operation must not degrade: a big installation is the
    // profile, not an afterthought. 218 idle sessions, 32 with one pending
    // input, a few archived and a few paused inside the same database.
    for (let index = 0; index < 250; index += 1) {
      const id = `sess_bulk_${index}`;
      await session(store, id, root);
      if (index < 32) await admit(store, `item_bulk_${index}`, id);
      if (index >= 32 && index < 36) {
        await admit(store, `item_archived_${index}`, id);
        await store.updateSession({ id: id as never, timeArchived: Date.now() });
      }
      if (index >= 36 && index < 40) {
        await admit(store, `item_paused_${index}`, id);
        await queueState(store, id, { autoDrain: false, pauseReason: "system_error" });
      }
    }

    const startedQueued = Date.now();
    const queued = await store.listAdmittedSessionInputSessions();
    const queuedMs = Date.now() - startedQueued;
    assert.equal(queued.length, 32, "only the 32 live ordinary queues are candidates");
    assert.ok(
      queuedMs < 500,
      `the ordinary-delivery index stays bounded (${queuedMs} ms for 250 sessions)`,
    );

    const startedPaused = Date.now();
    const paused = await store.listAllSessionQueuePauses();
    const pausedMs = Date.now() - startedPaused;
    assert.equal(paused.length, 4, "the paused entrypoint sees its own four queues");
    assert.ok(
      pausedMs < 500,
      `the paused index stays bounded (${pausedMs} ms for 250 sessions)`,
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E6: a malformed queue_state value is treated as no pause fact", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_malformed", root);
    await admit(store, "item_malformed", "sess_malformed");
    await store.saveSessionEntry({
      id: "v4_queue_state:sess_malformed",
      sessionID: "sess_malformed" as never,
      type: "v4/queue_state",
      time: { created: Date.now(), updated: Date.now() },
      data: "not-an-object" as never,
    } as never);

    const rows = await store.listAdmittedSessionInputSessions();
    assert.equal(rows.length, 1, "the reader that would skip it also skips the pause");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-E8: workspace filter isolates admitted and paused queues to the owning workspace", async () => {
  const { store, root } = storeRoot();
  try {
    await store.createSession({
      id: "sess_alpha_local" as never,
      projectID: "proj_alpha" as never,
      slug: "sess_alpha_local",
      directory: join(root, "alpha"),
      title: "alpha local",
      version: "test",
    });
    await store.createSession({
      id: "sess_alpha_remote" as never,
      projectID: "proj_alpha" as never,
      workspaceID: "remote:box-1" as never,
      slug: "sess_alpha_remote",
      directory: join(root, "alpha"),
      title: "alpha remote",
      version: "test",
    });
    await store.createSession({
      id: "sess_beta_local" as never,
      projectID: "proj_beta" as never,
      slug: "sess_beta_local",
      directory: join(root, "beta"),
      title: "beta local",
      version: "test",
    });
    await store.createSession({
      id: "sess_alpha_paused" as never,
      projectID: "proj_alpha" as never,
      slug: "sess_alpha_paused",
      directory: join(root, "alpha"),
      title: "alpha paused",
      version: "test",
    });
    await store.createSession({
      id: "sess_beta_paused" as never,
      projectID: "proj_beta" as never,
      slug: "sess_beta_paused",
      directory: join(root, "beta"),
      title: "beta paused",
      version: "test",
    });

    await admit(store, "item_alpha_local", "sess_alpha_local");
    await admit(store, "item_alpha_remote", "sess_alpha_remote");
    await admit(store, "item_beta_local", "sess_beta_local");
    await admit(store, "item_alpha_paused", "sess_alpha_paused");
    await admit(store, "item_beta_paused", "sess_beta_paused");
    await queueState(store, "sess_alpha_paused", { autoDrain: false, pauseReason: "system_error" });
    await queueState(store, "sess_beta_paused", { autoDrain: false, pauseReason: "system_error" });

    const alphaLocalQueued = await store.listAdmittedSessionInputSessions({
      projectID: "proj_alpha" as never,
      workspaceID: null,
    });
    assert.deepEqual(
      alphaLocalQueued.map((r) => String(r.sessionID)),
      ["sess_alpha_local"],
      "local alpha agent only discovers local alpha admitted sessions",
    );

    const alphaRemoteQueued = await store.listAdmittedSessionInputSessions({
      projectID: "proj_alpha" as never,
      workspaceID: "remote:box-1" as never,
    });
    assert.deepEqual(
      alphaRemoteQueued.map((r) => String(r.sessionID)),
      ["sess_alpha_remote"],
      "remote alpha agent only discovers remote alpha admitted sessions",
    );

    const alphaLocalPaused = await store.listAllSessionQueuePauses({
      projectID: "proj_alpha" as never,
      workspaceID: null,
    });
    assert.deepEqual(
      alphaLocalPaused.map((f) => String(f.sessionID)),
      ["sess_alpha_paused"],
      "local alpha agent only discovers local alpha paused sessions",
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
