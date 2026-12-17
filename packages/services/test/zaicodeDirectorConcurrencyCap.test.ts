import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCorrectiveResourceLease } from "../src/zaicode/zaicodeDirectorSaipenIntegration.js";
import { ZaicodeResourceLeaseManager } from "../src/zaicode/zaicodeDirectorResourceLease.js";
import { createHostCapacityReader } from "../src/zaicode/zaicodeQueueCapacity.js";
import { availableParallelism } from "node:os";
import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_DIRECTOR_CUSTOM_CONCURRENCY_MAX,
  ZAICODE_DIRECTOR_LEGACY_MAX_CONCURRENCY,
  clampDirectorMaxConcurrency,
  directorConcurrencyCap,
  directorConcurrencyMode,
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConcurrencyMode,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createInitialDirectorBudget } from "../src/zaicode/zaicodeDirectorBudget.js";
import {
  evaluateDirectorDispatchGate,
  validateDirectorStartConfig,
} from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";
import { directorStopForCampaign } from "../src/zaicode/zaicodeDirectorRuntime.js";

const NOW = "2026-11-22T00:00:00.000Z";

function config(
  maxConcurrency: number,
  concurrencyMode?: ZaicodeDirectorConcurrencyMode,
): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      {
        workspaceKey: "wk",
        workspacePath: "/repo",
        projectName: "Repo",
        watching: true,
        acceptanceCriteria: "",
      },
    ],
    budgets: {
      auditDepth: "deep",
      ...(concurrencyMode ? { concurrencyMode } : {}),
      maxConcurrency,
      maxIterations: null,
      costCeiling: null,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

function campaign(
  maxConcurrency = 4,
  openIterations = 0,
  concurrencyMode?: ZaicodeDirectorConcurrencyMode,
): ZaicodeAuditAutopilotCampaign {
  const built = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    directorConfig: config(maxConcurrency, concurrencyMode),
    now: NOW,
  });
  built.directorBudget = createInitialDirectorBudget("UNTIL_CLEAN", null);
  if (openIterations > 0) built.projects[0]!.campaignId = "camp-open";
  return built;
}

test("SAIHANDOFF XXVI: unlimited is the default and the legacy 4 migrates to it", () => {
  assert.equal(directorConcurrencyMode({ maxConcurrency: 4 }), "unlimited");
  assert.equal(directorConcurrencyMode({}), "unlimited");
  assert.equal(directorConcurrencyMode({ concurrencyMode: "unlimited", maxConcurrency: 4 }), "unlimited");
  assert.equal(directorConcurrencyCap({ concurrencyMode: "unlimited", maxConcurrency: 4 }), null);
  assert.equal(ZAICODE_DIRECTOR_LEGACY_MAX_CONCURRENCY, 4);
});

test("a legacy 1..3 value is a deliberate operator limit, not the old ceiling", () => {
  assert.equal(directorConcurrencyMode({ maxConcurrency: 2 }), "custom");
  assert.equal(directorConcurrencyCap({ maxConcurrency: 2 }), 2);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "custom", maxConcurrency: 1 }), 1);
});

test("CUSTOM accepts any positive limit within the safe-integer representation, never four", () => {
  assert.equal(directorConcurrencyCap({ concurrencyMode: "custom", maxConcurrency: 5 }), 5);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "custom", maxConcurrency: 27 }), 27);
  // SAIHANDOFF XXVII §4: no application-selected ceiling remains.
  assert.equal(directorConcurrencyCap({ concurrencyMode: "custom", maxConcurrency: 5000 }), 5000);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "custom", maxConcurrency: 1e21 }), ZAICODE_DIRECTOR_CUSTOM_CONCURRENCY_MAX);
  assert.equal(clampDirectorMaxConcurrency(0), 1);
  assert.equal(clampDirectorMaxConcurrency(4), 4);
  assert.equal(clampDirectorMaxConcurrency(99), 99);
  assert.equal(clampDirectorMaxConcurrency(5000), 5000);
  assert.equal(clampDirectorMaxConcurrency(Number.MAX_SAFE_INTEGER + 2), ZAICODE_DIRECTOR_CUSTOM_CONCURRENCY_MAX);
  assert.equal(clampDirectorMaxConcurrency("3"), 3);
  assert.equal(clampDirectorMaxConcurrency(2.9), 2);
  assert.equal(clampDirectorMaxConcurrency(Number.NaN), 1);
});

test("ADAPTIVE takes a live resource capacity and is unbounded without one", () => {
  assert.equal(directorConcurrencyCap({ concurrencyMode: "adaptive", maxConcurrency: 4 }, null), null);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "adaptive", maxConcurrency: 4 }, 7), 7);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "adaptive", maxConcurrency: 4 }, 0), 1);
});

test("start config accepts unlimited/adaptive and bounds only a CUSTOM number", () => {
  const input = {
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN" as const,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    directorConfig: config(4, "unlimited"),
  };
  assert.doesNotThrow(() => validateDirectorStartConfig(input));
  assert.doesNotThrow(() =>
    validateDirectorStartConfig({ ...input, directorConfig: config(4, "adaptive") }),
  );
  assert.doesNotThrow(() =>
    validateDirectorStartConfig({ ...input, directorConfig: config(5, "custom") }),
  );
  assert.doesNotThrow(() =>
    validateDirectorStartConfig({ ...input, directorConfig: config(64, "custom") }),
  );
  for (const invalid of [0, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(
      () =>
        validateDirectorStartConfig({
          ...input,
          directorConfig: config(invalid, "custom"),
        }),
      /positive whole number \(safe integer\)/,
    );
  }
});

test("unlimited: no number of open audits blocks the next eligible project", () => {
  const unlimited = campaign(4, 0, "unlimited");
  assert.equal(directorStopForCampaign(unlimited, unlimited.projects[0], undefined, 0), null);
  assert.equal(directorStopForCampaign(unlimited, unlimited.projects[0], undefined, 4), null);
  assert.equal(directorStopForCampaign(unlimited, unlimited.projects[0], undefined, 27), null);
  // A legacy record (no mode) behaves exactly the same way.
  const legacy = campaign(4, 0);
  assert.equal(directorStopForCampaign(legacy, legacy.projects[0], undefined, 8), null);
});

test("CUSTOM still blocks at its own limit, and the wait is explainable", () => {
  const two = campaign(2, 0, "custom");
  assert.equal(directorStopForCampaign(two, two.projects[0], undefined, 1), null);
  assert.equal(directorStopForCampaign(two, two.projects[0], undefined, 2), "WAITING_FOR_AUDIT_SLOT");
  const aboveFour = campaign(9, 0, "custom");
  assert.equal(directorStopForCampaign(aboveFour, aboveFour.projects[0], undefined, 8), null);
  assert.equal(
    directorStopForCampaign(aboveFour, aboveFour.projects[0], undefined, 9),
    "WAITING_FOR_AUDIT_SLOT",
  );
});

test("the dispatch gate forwards the global count without imposing a product ceiling", () => {
  const unlimited = campaign(4, 0, "unlimited");
  assert.equal(evaluateDirectorDispatchGate(unlimited, unlimited.projects[0]!, 3, 9), null);

  const custom = campaign(4, 0, "custom");
  assert.equal(evaluateDirectorDispatchGate(custom, custom.projects[0]!, 3, 4), "WAITING_FOR_AUDIT_SLOT");
  assert.equal(evaluateDirectorDispatchGate(custom, custom.projects[0]!, 3, 0), null);

  // SAIHANDOFF XXVI §6: UNTIL_CLEAN is unbounded by default, so the gate stops
  // on a model-call count only when an explicit positive limit is recorded.
  const exhausted = campaign(4, 0, "unlimited");
  exhausted.directorBudget!.unlimitedModelCalls = false;
  exhausted.directorBudget!.modelCallLimit = 3;
  exhausted.directorBudget!.modelCallsUsed = 3;
  exhausted.directorBudget!.modelDispatchesCompleted = 3;
  assert.equal(
    evaluateDirectorDispatchGate(exhausted, exhausted.projects[0]!, 3, 0),
    "MODEL_CALL_LIMIT",
  );
});

test("T52: adaptive Director capacity reacts to managed runtimes without cancelling active slots", () => {
  const sample = createHostCapacityReader();
  const cap = sample(availableParallelism(), 2, 60_000);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "adaptive" }, cap), 2);
  assert.equal(directorConcurrencyCap({ concurrencyMode: "custom", maxConcurrency: 7 }, cap), 7);
});

test("T52: corrective work without explicit file scope waits on an editing worker and then resumes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "director-admission-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const leases = new ZaicodeResourceLeaseManager(root);
  const c = campaign();
  const project = c.projects[0]!;
  project.workspacePath = root;
  const other = await leases.acquire({
    workspacePath: root, workspaceKey: project.workspaceKey, ownerId: "editor", laneKind: "repair_worker",
    nowIso: NOW, writePaths: ["src/index.ts"],
  });
  assert.ok(other.acquired);
  const admit = () => acquireCorrectiveResourceLease({
    campaign: c, project, leases, decisionId: "fix", at: NOW, setLifecycle: () => {},
    saipenMission: null, currentMission: null,
  });
  assert.equal((await admit()).ok, false);
  await leases.release({ leaseId: other.lease.leaseId });
  assert.equal((await admit()).ok, true);
});
