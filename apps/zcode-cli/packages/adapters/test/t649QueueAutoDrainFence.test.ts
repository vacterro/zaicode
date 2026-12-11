import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

/**
 * T-649 §8/§9: the Host recovery sweep may flip the queue authorization bit
 * only while the pause episode it read is still current. A comment claiming
 * atomicity is not a fence: this is a real compare-and-set against the durable
 * row, and a Stop/Pause/new head that lands after the read wins.
 *
 * §9: paused-queue enumeration must not be capped by a 200-session page first.
 */

function storeRoot(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t649-queue-fence-"));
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
  updated = Date.now(),
): Promise<void> {
  await store.saveSessionEntry({
    id: `v4_queue_state:${sessionID}`,
    sessionID: sessionID as never,
    type: "v4/queue_state",
    time: { created: updated, updated },
    data,
  } as never);
}

async function admit(store: SqliteSessionStore, id: string, sessionID: string): Promise<void> {
  await store.saveSessionInput({
    id,
    sessionID: sessionID as never,
    kind: "sendText",
    delivery: "queue",
    payload: { text: "queued work" },
  });
}

test("T649-F1: a matching pause episode is authorized atomically", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_fence", root);
    await queueState(store, "sess_fence", {
      autoDrain: false,
      pauseReason: "system_error",
      pauseOrigin: "system",
      pauseReasonCode: "TurnToolFailed",
    });
    await admit(store, "item_head", "sess_fence");

    const before = (await store.listSessionQueuePauses({ sessionIDs: ["sess_fence" as never] }))[0]!;
    assert.equal(typeof before.pausedAt, "number", "the durable episode time is observable");

    const written = await store.compareAndSetSessionQueueAutoDrain({
      sessionID: "sess_fence" as never,
      expected: {
        pauseReasonCode: before.pauseReasonCode ?? null,
        ...(before.headItemId ? { headItemId: before.headItemId } : {}),
        ...(before.pausedAt !== undefined ? { pausedAt: before.pausedAt } : {}),
      },
    });
    assert.equal(written, true);
    assert.deepEqual(
      await store.listSessionQueuePauses({ sessionIDs: ["sess_fence" as never] }),
      [],
      "the row is no longer a paused queue",
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-F2: a newer operator Stop makes the stale authorization a no-op", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_stop", root);
    await queueState(store, "sess_stop", {
      autoDrain: false,
      pauseReason: "system_error",
      pauseOrigin: "system",
      pauseReasonCode: "TurnToolFailed",
    });
    await admit(store, "item_head", "sess_stop");
    const before = (await store.listSessionQueuePauses({ sessionIDs: ["sess_stop" as never] }))[0]!;

    // The operator Stop lands after the sweep read the fact.
    await queueState(
      store,
      "sess_stop",
      {
        autoDrain: false,
        pauseReason: "stopped",
        pauseOrigin: "user",
        pauseReasonCode: "operator_stopped",
      },
      (before.pausedAt ?? Date.now()) + 5_000,
    );

    const written = await store.compareAndSetSessionQueueAutoDrain({
      sessionID: "sess_stop" as never,
      expected: {
        pauseReasonCode: before.pauseReasonCode ?? null,
        ...(before.headItemId ? { headItemId: before.headItemId } : {}),
        ...(before.pausedAt !== undefined ? { pausedAt: before.pausedAt } : {}),
      },
    });
    assert.equal(written, false, "a stale recovery decision cannot override a Stop");
    const after = (await store.listSessionQueuePauses({ sessionIDs: ["sess_stop" as never] }))[0]!;
    assert.equal(after.pauseReasonCode, "operator_stopped");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-F3: a new queue head invalidates the authorization", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_head", root);
    await queueState(store, "sess_head", {
      autoDrain: false,
      pauseReason: "system_error",
      pauseOrigin: "system",
      pauseReasonCode: "TurnToolFailed",
    });
    await admit(store, "item_old", "sess_head");
    const before = (await store.listSessionQueuePauses({ sessionIDs: ["sess_head" as never] }))[0]!;
    // The planned head is promoted by another path, so a different item is the
    // durable head when the stale recovery tries to authorize.
    await store.markSessionInputPromoted({
      id: "item_old",
      sessionID: "sess_head" as never,
      promotedMessageID: "msg_old",
    });
    await admit(store, "item_newer", "sess_head");

    const written = await store.compareAndSetSessionQueueAutoDrain({
      sessionID: "sess_head" as never,
      expected: {
        pauseReasonCode: before.pauseReasonCode ?? null,
        headItemId: before.headItemId,
        ...(before.pausedAt !== undefined ? { pausedAt: before.pausedAt } : {}),
      },
    });
    assert.equal(written, false, "the planned head is not the durable head any more");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-F5: the admitted-input index sees normal queues with no pause row", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_normal", root);
    await admit(store, "item_normal", "sess_normal");
    await session(store, "sess_paused_2", root);
    await queueState(store, "sess_paused_2", {
      autoDrain: false,
      pauseReason: "system_error",
      pauseOrigin: "system",
      pauseReasonCode: "TurnToolFailed",
    });
    await admit(store, "item_paused_2", "sess_paused_2");

    const rows = await store.listAdmittedSessionInputSessions();
    assert.deepEqual(
      rows.map((row) => row.sessionID),
      ["sess_normal"],
      "a normal queue has no queue_state row; the ledger is its only index, and a paused fact keeps its own owner",
    );
    for (const row of rows) {
      assert.equal(row.itemCount, 1);
      assert.ok(row.headItemId);
    }
    const paused = await store.listAllSessionQueuePauses();
    assert.deepEqual(
      paused.map((fact) => fact.sessionID),
      ["sess_paused_2"],
      "the paused entrypoint still sees the held queue",
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T649-F4: paused-queue enumeration is not capped by a session page", async () => {
  const { store, root } = storeRoot();
  try {
    for (let index = 0; index < 3; index += 1) {
      const id = `sess_all_${index}`;
      await session(store, id, root);
      await queueState(store, id, {
        autoDrain: false,
        pauseReason: "system_error",
        pauseOrigin: "system",
        pauseReasonCode: "TurnToolFailed",
      });
      await admit(store, `item_${index}`, id);
    }
    // A draining queue and an empty pause are not recovery facts, even when
    // they share the queue_state table.
    await session(store, "sess_draining", root);
    await queueState(store, "sess_draining", { autoDrain: true });
    await admit(store, "item_draining", "sess_draining");
    await session(store, "sess_empty", root);
    await queueState(store, "sess_empty", { autoDrain: false, pauseReason: "error" });

    const all = await store.listAllSessionQueuePauses();
    assert.deepEqual(
      all.map((fact) => fact.sessionID).sort(),
      ["sess_all_0", "sess_all_1", "sess_all_2"],
      "every paused queue with admitted input is reachable without a session page",
    );
    for (const fact of all) {
      assert.equal(fact.itemCount, 1);
      assert.equal(typeof fact.pausedAt, "number");
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
