import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { StorageCoordinator } from "../src/storage/storage-coordinator.js";

// T-551 (P1): retention was inert. `checkSessionCleanupEligibility` treated every
// pin fact except `pinned === false` as ineligible, and a session that never had a
// pin row reads back as `{ pinned: null }`. So with retention configured, an old
// session was preserved on every pass and cleanup reported `completed` with
// `deletedSessions: 0` for ever.
//
// The four cases below are the ticket's own verify clause. Only the ABSENT fact is
// reclaimable: a true pin keeps the session, and a row that carries a value but
// cannot be read (corrupt JSON, or an older schema) stays fail-closed.

function createStore(): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-elig-"));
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

async function seedOldSession(store: SqliteSessionStore, root: string, id: string, ageMinutes: number): Promise<void> {
  const updated = Date.now() - ageMinutes * 60 * 1000;
  await store.createSession({
    id: id as never,
    projectID: "proj_elig" as never,
    slug: id,
    directory: root,
    title: id,
    version: "1",
    time: { created: updated, updated },
  });
}

/** Write a raw pin fact row exactly as `storage-pins.ts` stores one. */
function writePinRow(dbPath: string, sessionId: string, data: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    const now = Date.now();
    db.prepare(
      `INSERT INTO session_entry(id, session_id, type, time_created, time_updated, data)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET time_updated=excluded.time_updated, data=excluded.data`,
    ).run(`storage_pin:${sessionId}`, sessionId, "storage/pin", now, now, data);
  } finally {
    db.close();
  }
}

async function scan(store: SqliteSessionStore) {
  const coordinator = new StorageCoordinator({ store });
  try {
    return await coordinator.triggerScan({ forceAllEligible: true });
  } finally {
    coordinator.stop();
  }
}

test("T-511 eligibility: an absent pin fact is reclaimable while a real pin is not", async () => {
  const { store, root, dbPath } = createStore();
  try {
    // Never pinned, older than retention: no pin row at all.
    await seedOldSession(store, root, "sess_never_pinned", 60);
    // Explicitly unpinned by the modern writer.
    await seedOldSession(store, root, "sess_unpinned", 60);
    writePinRow(dbPath, "sess_unpinned", JSON.stringify({ pinned: false, revision: 2 }));
    // Genuinely pinned.
    await seedOldSession(store, root, "sess_pinned", 60);
    writePinRow(dbPath, "sess_pinned", JSON.stringify({ pinned: true, revision: 1 }));

    const result = await scan(store);

    for (const reclaimed of ["sess_never_pinned", "sess_unpinned"]) {
      assert.ok(!(await store.getSession(reclaimed as never)), `${reclaimed} must be reclaimed`);
    }
    assert.ok(await store.getSession("sess_pinned" as never), "a real pin must be preserved");
    assert.equal(result.status, "completed");
    assert.equal(result.deletedSessions, 2, "both unpinned sessions are reclaimed in one pass");
  } finally {
    store.close();
    cleanup(root);
  }
});

test("T-511 eligibility: a corrupt or legacy pin row keeps its session and stops the pass", async () => {
  const { store, root, dbPath } = createStore();
  try {
    // A row that carries a value but cannot be read: corrupt JSON, and an older
    // schema. Neither may be deleted, and the pass refuses rather than guessing --
    // that is the documented fail-closed behaviour of the coordinator, and it is
    // observable as `status: failed` with the reason, never as a silent deletion.
    await seedOldSession(store, root, "sess_corrupt", 60);
    writePinRow(dbPath, "sess_corrupt", "{not json");
    await seedOldSession(store, root, "sess_legacy", 60);
    writePinRow(dbPath, "sess_legacy", JSON.stringify({ pinned: "unknown", rev: 1 }));

    const result = await scan(store);

    assert.equal(result.status, "failed");
    assert.match(String(result.error ?? ""), /session_pin/);
    assert.equal(result.deletedSessions, 0);
    assert.ok(await store.getSession("sess_corrupt" as never), "a corrupt row is preserved");
    assert.ok(await store.getSession("sess_legacy" as never), "a legacy row is preserved");
  } finally {
    store.close();
    cleanup(root);
  }
});
