import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyDirectorConcurrencyPolicy,
  directorConcurrencyCap,
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";

const NOW = "2026-12-08T00:00:00.000Z";

function configFor(key: string, modelId = `provider/${key}`): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId,
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      { workspaceKey: key, workspacePath: `/repo/${key}`, projectName: key, watching: true, acceptanceCriteria: `accept ${key}` },
    ],
    budgets: {
      auditDepth: "deep",
      concurrencyMode: "custom",
      maxConcurrency: 1,
      maxIterations: null,
      costCeiling: null,
      unlimitedModelCalls: true,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

function makeCampaign(key: string): ZaicodeAuditAutopilotCampaign {
  return zaicodeAuditAutopilotNewCampaign({
    autopilotId: `ap-${key}`,
    operatorActionId: `op-${key}`,
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: key, workspacePath: `/repo/${key}`, projectName: key }],
    directorConfig: configFor(key),
    now: NOW,
  });
}

test("XXVII §3: applying a policy changes only the concurrency fields", () => {
  const config = configFor("wk");
  const next = applyDirectorConcurrencyPolicy(config, { concurrencyMode: "custom", maxConcurrency: 5000 });
  assert.notEqual(next, config, "a caller never mutates the live config");
  assert.equal(next.budgets.concurrencyMode, "custom");
  assert.equal(next.budgets.maxConcurrency, 5000, "no application ceiling remains");
  assert.equal(next.budgets.auditDepth, config.budgets.auditDepth);
  assert.equal(next.modelId, config.modelId);
  assert.deepEqual(next.projects, config.projects);
  assert.deepEqual(next.triggers, config.triggers);

  const unlimited = applyDirectorConcurrencyPolicy(config, { concurrencyMode: "unlimited" });
  assert.equal(unlimited.budgets.concurrencyMode, "unlimited");
  assert.equal(unlimited.budgets.maxConcurrency, 1, "the last explicit number is kept for a later CUSTOM switch");
});

test("XXVII §3: one global policy reaches campaigns with different project sets, without rewriting anything else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t764-concurrency-"));
  try {
    const base = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
    // The wake is the scheduler's concern; this test owns the durable projection.
    const store = {
      ...base,
      runDetached: <T,>(_run: () => Promise<T> | T): Promise<T> => Promise.resolve(undefined as T),
    };
    const before = { a: makeCampaign("wk-a"), b: makeCampaign("wk-b") };
    store.save(before.a);
    store.save(before.b);

    const service = new ZaicodeAuditAutopilotService({ store } as unknown as ZaicodeAuditAutopilotDeps);
    const applied = await service.updateConcurrencyPolicy({ concurrencyMode: "custom", maxConcurrency: 7 });
    assert.deepEqual(applied.updated.sort(), ["ap-wk-a", "ap-wk-b"]);
    assert.deepEqual(applied.skipped, []);

    const afterA = store.load("ap-wk-a")!;
    const afterB = store.load("ap-wk-b")!;
    for (const campaign of [afterA, afterB]) {
      assert.equal(campaign.directorConfig?.budgets.concurrencyMode, "custom");
      assert.equal(campaign.directorConfig?.budgets.maxConcurrency, 7);
    }
    assert.equal(afterA.directorConfig?.modelId, before.a.directorConfig?.modelId);
    assert.equal(afterA.missionGeneration, before.a.missionGeneration, "a policy change is not a mission reset");
    assert.deepEqual(afterA.directorConfig?.projects, before.a.directorConfig?.projects);
    assert.equal(directorConcurrencyCap(afterA.directorConfig!.budgets), 7);

    // CUSTOM(1) -> UNLIMITED during execution: both campaigns become uncapped.
    const switched = await service.updateConcurrencyPolicy({ concurrencyMode: "unlimited" });
    assert.deepEqual(switched.updated.sort(), ["ap-wk-a", "ap-wk-b"]);
    assert.equal(directorConcurrencyCap(store.load("ap-wk-a")!.directorConfig!.budgets), null);
    assert.equal(directorConcurrencyCap(store.load("ap-wk-b")!.directorConfig!.budgets), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
