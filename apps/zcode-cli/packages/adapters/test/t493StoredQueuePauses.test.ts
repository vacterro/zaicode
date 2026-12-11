import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

/**
 * T-493 (handoff 1): a session that has never been opened in this process still has
 * to be enumerated as error-paused, or headless recovery has nothing to pick up.
 * The live projection only exists for subscribed sessions, so the cold seed reads
 * the durable facts: the authorization bit (session_entry) and the queue length
 * (session_input ledger). Both must be joined, or the seed reports a pause with an
 * empty queue that no recovery owner will adopt.
 */

function storeRoot(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t493-queue-pause-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  return { store, root };
}

async function session(store: SqliteSessionStore, id: string, directory: string): Promise<void> {
  await store.createSession({
    id: id as never,
    projectID: "proj_t493" as never,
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
  const now = Date.now();
  await store.saveSessionEntry({
    id: `v4_queue_state:${sessionID}`,
    sessionID: sessionID as never,
    type: "v4/queue_state",
    time: { created: now, updated: now },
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

test("T-493: a paused queue with admitted items is reported with the head and length", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_paused", root);
    await queueState(store, "sess_paused", {
      autoDrain: false,
      pauseReason: "system_error",
      pauseOrigin: "system",
      pauseReasonCode: "provider_error",
    });
    await admit(store, "item_head", "sess_paused");
    await admit(store, "item_second", "sess_paused");

    const facts = (await store.listSessionQueuePauses({ sessionIDs: ["sess_paused" as never] })) ?? [];
    assert.equal(facts.length, 1);
    assert.equal(facts[0]!.autoDrain, false);
    assert.equal(facts[0]!.itemCount, 2, "the ledger supplies the length, not the promise");
    assert.equal(facts[0]!.headItemId, "item_head", "the oldest admitted item is the head");
    assert.equal(facts[0]!.pauseOrigin, "system");
    assert.equal(facts[0]!.pauseReasonCode, "provider_error");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-493: a draining queue and an empty paused queue are not recovery facts", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_draining", root);
    await queueState(store, "sess_draining", { autoDrain: true });
    await admit(store, "item_draining", "sess_draining");

    await session(store, "sess_stale", root);
    await queueState(store, "sess_stale", { autoDrain: false, pauseReason: "error" });

    const facts = (await store.listSessionQueuePauses({
      sessionIDs: ["sess_draining" as never, "sess_stale" as never],
    })) ?? [];
    assert.deepEqual(facts, [], "no admitted work behind the pause means nothing to recover");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-493: the batch read is scoped to the requested sessions", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_in", root);
    await queueState(store, "sess_in", { autoDrain: false, pauseReason: "error" });
    await admit(store, "item_in", "sess_in");

    await session(store, "sess_other", root);
    await queueState(store, "sess_other", { autoDrain: false, pauseReason: "error" });
    await admit(store, "item_other", "sess_other");

    const facts = (await store.listSessionQueuePauses({ sessionIDs: ["sess_in" as never] })) ?? [];
    assert.deepEqual(
      facts.map((fact) => fact.sessionID),
      ["sess_in"],
      "another workspace's pause must not be claimed",
    );
    assert.deepEqual(await store.listSessionQueuePauses({ sessionIDs: [] }), []);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-493: two paused sessions both stay enumerable (entry ids do not collide)", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_first", root);
    await queueState(store, "sess_first", { autoDrain: false, pauseReason: "error" });
    await admit(store, "item_first", "sess_first");

    await session(store, "sess_second", root);
    await queueState(store, "sess_second", { autoDrain: false, pauseReason: "error" });
    await admit(store, "item_second", "sess_second");

    // session_entry.id 是全局主键。若两行共用一个 id，第二次写入会把第一行整条
    // 搬走（session_id 一起改），冷启动只枚举得到其中一个 error-paused 会话。
    const facts = (await store.listSessionQueuePauses({
      sessionIDs: ["sess_first" as never, "sess_second" as never],
    })) ?? [];
    assert.deepEqual(
      facts.map((fact) => fact.sessionID).sort(),
      ["sess_first", "sess_second"],
      "headless recovery must see every paused session, not just the last writer",
    );
    assert.deepEqual(
      facts.map((fact) => fact.itemCount).sort(),
      [1, 1],
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-493: a corrupt queue-state row is skipped, not fatal to the whole seed", async () => {
  const { store, root } = storeRoot();
  try {
    await session(store, "sess_bad", root);
    await queueState(store, "sess_bad", { autoDrain: "not-a-boolean" });
    await admit(store, "item_bad", "sess_bad");

    const facts = (await store.listSessionQueuePauses({ sessionIDs: ["sess_bad" as never] })) ?? [];
    assert.deepEqual(facts, [], "a row that does not say autoDrain=false is not a pause fact");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
