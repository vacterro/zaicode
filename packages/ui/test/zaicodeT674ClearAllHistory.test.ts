import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { IZCodeAgentService, ZCodeStorageCleanupPassResult, ZCodeStorageOptimizeResult } from "@zcode/services";
import { purgeAllSessionsHistory } from "../src/zaicode/zaicodeClearAllStorageSweep.js";

type StorageAgent = Pick<IZCodeAgentService, "cleanStorageNow" | "optimizeStorage">;

function cleanup(partial: Partial<ZCodeStorageCleanupPassResult> = {}): ZCodeStorageCleanupPassResult {
  return {
    status: "completed",
    deletedSessions: 94,
    remainingEligible: 0,
    remainingEligibleKnown: true,
    cursorPersisted: true,
    preservedActive: 2,
    durationMs: 41,
    reclaimedBytes: 0,
    ...partial,
  };
}

function optimize(partial: Partial<ZCodeStorageOptimizeResult> = {}): ZCodeStorageOptimizeResult {
  return {
    beforeBytes: 3_700_000_000,
    afterBytes: 1_600_000_000,
    reclaimedBytes: 2_100_000_000,
    vacuumed: true,
    walBusy: 0,
    ...partial,
  };
}

function makeAgent(options: {
  cleanupResult?: ZCodeStorageCleanupPassResult | Error;
  optimizeResult?: ZCodeStorageOptimizeResult | Error;
} = {}) {
  const calls: string[] = [];
  const service: StorageAgent = {
    cleanStorageNow: async (params) => {
      calls.push(`clean:${params?.purgeAllIdle === true ? "all" : "eligible"}`);
      const value = options.cleanupResult ?? cleanup();
      if (value instanceof Error) throw value;
      return value;
    },
    optimizeStorage: async (params) => {
      calls.push(`optimize:${params?.force === true ? "force" : "auto"}`);
      const value = options.optimizeResult ?? optimize();
      if (value instanceof Error) throw value;
      return value;
    },
  };
  return { calls, service };
}

test("T-674: Clear All purges every idle session regardless of the retention window", async () => {
  const { calls, service } = makeAgent();
  const result = await purgeAllSessionsHistory(service);

  assert.deepEqual(calls, ["clean:all", "optimize:force"]);
  assert.equal(result.deletedSessions, 94, "reports the sessions really deleted");
  assert.equal(result.preservedSessions, 2, "reports protected work that survived");
  assert.equal(result.reclaimedBytes, 2_100_000_000, "reports measured physical reclamation");
  assert.equal(result.vacuumed, true);
  assert.deepEqual(result.problems, []);
});

test("T-674: Clear All still attempts compaction when the purge fails", async () => {
  const { calls, service } = makeAgent({ cleanupResult: new Error("database is locked") });
  const result = await purgeAllSessionsHistory(service);

  assert.deepEqual(calls, ["clean:all", "optimize:force"]);
  assert.equal(result.deletedSessions, 0);
  assert.equal(result.vacuumed, true);
  assert.match(result.problems.join(" "), /Storage purge failed: database is locked/);
});

test("T-674: Clear All reports a deferred compaction instead of claiming reclaimed space", async () => {
  const { service } = makeAgent({
    optimizeResult: optimize({ vacuumed: false, reclaimedBytes: 0, walBusy: 2, reason: "wal_busy" }),
  });
  const result = await purgeAllSessionsHistory(service);

  assert.equal(result.vacuumed, false);
  assert.equal(result.reclaimedBytes, 0);
  assert.match(result.problems.join(" "), /compaction deferred: wal_busy/);
});

test("T-674: Clear All reports a purge that did not run instead of a silent success", async () => {
  const { service } = makeAgent({
    cleanupResult: cleanup({ status: "skipped_active_work", reason: "foreign_lease", deletedSessions: 0 }),
  });
  const result = await purgeAllSessionsHistory(service);

  assert.equal(result.deletedSessions, 0);
  assert.match(result.problems.join(" "), /Purge did not run \(skipped_active_work: foreign_lease\)/);
});

test("T-674: Settings maintenance exposes the irreversible Clear All control", () => {
  const source = readFileSync(
    join(import.meta.dirname, "../src/settings/ZaicodeStorageSettingsSection.tsx"),
    "utf8",
  );

  assert.ok(source.includes("purgeAllSessionsHistory"), "reuses the Clear All purge helper");
  assert.ok(!source.includes("useConfirmDialog"), "deletes without asking for confirmation");
  assert.ok(source.includes("data-zaicode-clear-all-history"), "the control is addressable in the UI");
  assert.ok(source.includes("Projects, the workspace list, settings and project files are kept"), "projects are explicitly preserved");
  assert.ok(
    source.includes("variant=\"destructive\""),
    "the button itself carries the destructive variant",
  );
});
