import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

function createStore(): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-pagination-"));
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

function countSessions(dbPath: string): number {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("SELECT count(*) as count FROM session").get() as
      | { count: number }
      | undefined;
    return Number(row?.count ?? 0);
  } finally {
    db.close();
  }
}

async function seed(
  store: SqliteSessionStore,
  root: string,
  id: string,
  ageMinutes: number,
): Promise<void> {
  const updated = Date.now() - ageMinutes * 60 * 1000;
  await store.createSession({
    id: id as never,
    projectID: "proj_pagination" as never,
    slug: id,
    directory: root,
    title: id,
    version: "1",
    time: { created: updated, updated },
  });
  // Fixture-supplied IDs need an explicit negative pin fact before retention is tested.
  await store.setSessionPin({ sessionId: id, workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
}

/** 600 protected rows are older than the 200 eligible rows, so they form the blocked prefix. */
async function seedBlockedPrefix(
  store: SqliteSessionStore,
  root: string,
): Promise<string[]> {
  const protectedIds: string[] = [];
  for (let index = 0; index < 600; index += 1) {
    const id = "protected_" + String(index).padStart(4, "0");
    protectedIds.push(id);
    await seed(store, root, id, 120);
  }
  for (let index = 0; index < 200; index += 1) {
    await seed(store, root, "eligible_" + String(index).padStart(4, "0"), 60);
  }
  return protectedIds;
}

test("R1: eligible sessions behind 600 protected rows are cleaned", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const { store, root, dbPath } = createStore();
  try {
    const protectedIds = await seedBlockedPrefix(store, root);

    const result = await store.runCleanupPass({
      activeSessionIds: protectedIds,
      maxExaminedCandidates: 2000,
    });

    assert.equal(result.deletedSessions, 200, "the 200 eligible rows must be reached");
    assert.equal(result.remainingEligibleKnown, true, "a full pass knows its remainder");
    assert.equal(countSessions(dbPath), 600, "only the protected prefix may survive");
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R2: a capped pass persists its cursor and the next pass makes progress", async (t) => {
  t.mock.method(performance, "now", () => 0);
  const { store, root, dbPath } = createStore();
  try {
    const protectedIds = await seedBlockedPrefix(store, root);

    const first = await store.runCleanupPass({
      activeSessionIds: protectedIds,
      maxExaminedCandidates: 500,
    });
    assert.equal(first.deletedSessions, 0, "the first 500 rows are all protected");
    assert.equal(first.remainingEligibleKnown, false, "a capped pass must not claim completeness");

    const second = await store.runCleanupPass({
      activeSessionIds: protectedIds,
      maxExaminedCandidates: 500,
    });
    assert.equal(second.deletedSessions, 200, "the next pass continues past the blocked prefix");
    assert.equal(second.remainingEligibleKnown, true, "the set is exhausted after the resume");
    assert.equal(countSessions(dbPath), 600);

    const third = await store.runCleanupPass({
      activeSessionIds: protectedIds,
      maxExaminedCandidates: 2000,
    });
    assert.equal(third.deletedSessions, 0, "a completed set restarts without deleting anything");
    assert.equal(third.remainingEligibleKnown, true);
  } finally {
    store.close();
    cleanup(root);
  }
});
