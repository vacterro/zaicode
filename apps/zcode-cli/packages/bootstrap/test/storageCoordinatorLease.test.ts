import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { StorageCoordinator } from "../src/storage/storage-coordinator.js";

function createStore(): { store: SqliteSessionStore; root: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-coord-lease-"));
  const dbPath = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath });
  // T-748: automatic deletion is opt-in; these cases prove the coordinator path.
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

async function seedOldSession(
  store: SqliteSessionStore,
  root: string,
  id: string,
  ageMinutes: number,
): Promise<void> {
  const updated = Date.now() - ageMinutes * 60 * 1000;
  await store.createSession({
    id: id as never,
    projectID: "proj_lease" as never,
    slug: id,
    directory: root,
    title: id,
    version: "1",
    time: { created: updated, updated },
  });
}

test("R1: a live foreign lease skips the destructive pass and preserves sessions", async () => {
  const { store, root } = createStore();
  try {
    await seedOldSession(store, root, "sess_foreign_lease", 60);
    assert.equal(store.acquireCoordinatorLease("foreign_owner", 60_000), true);

    const coordinator = new StorageCoordinator({ store });
    try {
      const blocked = await coordinator.triggerScan({ forceAllEligible: true });
      assert.equal(blocked.status, "skipped_active_work");
      assert.equal(blocked.deletedSessions, 0);
      assert.ok(
        await store.getSession("sess_foreign_lease" as never),
        "a foreign lease must block deletion",
      );

      store.releaseCoordinatorLease("foreign_owner");
      const allowed = await coordinator.triggerScan({ forceAllEligible: true });
      assert.equal(allowed.status, "completed");
      assert.equal(allowed.deletedSessions, 1, "the owner may clean once the lease is free");
    } finally {
      coordinator.stop();
    }
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R2: the coordinator releases its own lease after a completed pass", async () => {
  const { store, root } = createStore();
  try {
    await seedOldSession(store, root, "sess_release_after_pass", 60);
    const coordinator = new StorageCoordinator({ store });
    try {
      const result = await coordinator.triggerScan({ forceAllEligible: true });
      assert.equal(result.status, "completed");
    } finally {
      coordinator.stop();
    }
    assert.equal(
      store.acquireCoordinatorLease("probe_owner", 60_000),
      true,
      "the coordinator must not leave its lease behind",
    );
    store.releaseCoordinatorLease("probe_owner");
  } finally {
    store.close();
    cleanup(root);
  }
});

test("R3: a failed pass still releases the lease", async () => {
  const { store, root, dbPath } = createStore();
  try {
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("ALTER TABLE session RENAME TO session_unreadable");
    } finally {
      raw.close();
    }

    const coordinator = new StorageCoordinator({ store });
    try {
      const result = await coordinator.triggerScan({ forceAllEligible: true });
      assert.equal(result.status, "failed");
    } finally {
      coordinator.stop();
    }
    assert.equal(
      store.acquireCoordinatorLease("probe_after_failure", 60_000),
      true,
      "a throwing pass must not strand the lease",
    );
    store.releaseCoordinatorLease("probe_after_failure");
  } finally {
    store.close();
    cleanup(root);
  }
});
