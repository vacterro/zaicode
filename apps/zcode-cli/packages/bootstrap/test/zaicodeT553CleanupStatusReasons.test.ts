import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zcodeStorageCleanupResultSchema } from "@zcode/shared";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { StorageCoordinator } from "../src/storage/storage-coordinator.js";

const ENABLED_CONFIG = {
  autoCleanupEnabled: true,
  retentionMinutes: 30,
  scanIntervalMinutes: 5,
  allowManualCleanup: true,
};

function stubStore(overrides: Record<string, unknown>): SqliteSessionStore {
  return {
    getStorageRetentionConfigSync: () => ENABLED_CONFIG,
    runCleanupPass: async () => ({
      status: "completed" as const,
      deletedSessions: 0,
      remainingEligible: 0,
      preservedActive: 0,
      durationMs: 0,
    }),
    ...overrides,
  } as unknown as SqliteSessionStore;
}

test("T-553: a stopped coordinator reports its own reason, not protected work", async () => {
  const coordinator = new StorageCoordinator({ store: stubStore({}) });
  coordinator.stop();

  const result = await coordinator.triggerScan({ forceAllEligible: true });

  assert.equal(result.status, "skipped_active_work");
  assert.equal(result.reason, "disposed");
  assert.equal(result.deletedSessions, 0);
  assert.doesNotThrow(() => zcodeStorageCleanupResultSchema.parse(result));
});

test("T-553: a pass already running reports scan_in_progress, not protected work", async () => {
  let release: (() => void) | undefined;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const coordinator = new StorageCoordinator({
    store: stubStore({
      runCleanupPass: async () => {
        await pending;
        return {
          status: "completed" as const,
          deletedSessions: 0,
          remainingEligible: 0,
          preservedActive: 0,
          durationMs: 1,
        };
      },
    }),
  });

  const first = coordinator.triggerScan({ forceAllEligible: true });
  const second = await coordinator.triggerScan({ forceAllEligible: true });

  assert.equal(second.status, "skipped_active_work");
  assert.equal(second.reason, "scan_in_progress");
  assert.equal(second.deletedSessions, 0);

  release?.();
  const completed = await first;
  assert.equal(completed.status, "completed");
  assert.equal(completed.reason, undefined);
});

test("T-553: a live foreign lease reports foreign_lease through the real store", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-t553-lease-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  try {
    assert.equal(store.acquireCoordinatorLease("foreign_owner", 60_000), true);

    const coordinator = new StorageCoordinator({ store });
    const result = await coordinator.triggerScan({ forceAllEligible: true });

    assert.equal(result.status, "skipped_active_work");
    assert.equal(result.reason, "foreign_lease");
    assert.equal(result.deletedSessions, 0);
    assert.doesNotThrow(() => zcodeStorageCleanupResultSchema.parse(result));
  } finally {
    store.releaseCoordinatorLease("foreign_owner");
    store.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});
