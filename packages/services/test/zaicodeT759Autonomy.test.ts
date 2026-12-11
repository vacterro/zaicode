import assert from "node:assert/strict";
import test from "node:test";
import { createInitialDirectorBudget } from "../src/zaicode/zaicodeDirectorBudget.js";
import { evaluateDirectorDispatchGate } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";
import {
  createDirectorMissionPolicy,
  syncDirectorMissionPolicy,
} from "../src/zaicode/zaicodeDirectorMission.js";

function config(budgets: Record<string, unknown>, mode: "UNTIL_CLEAN" | "BOUNDED" = "UNTIL_CLEAN"): never {
  return {
    modelId: "provider/director",
    mode,
    budgets: {
      maxIterations: 3,
      concurrencyMode: "unlimited",
      maxConcurrency: null,
      maxModelCalls: null,
      unlimitedModelCalls: false,
      costCeiling: null,
      ...budgets,
    },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true },
    modelPolicy: { projectModelIds: {}, specialists: {}, reasoningEffort: null, fallback: { mode: "none", modelId: null } },
    policy: { kind: "default" },
    projects: [],
  } as never;
}

test("T-759 XXVI §6: UNTIL_CLEAN is unbounded by default, without an auto number", () => {
  const budget = createInitialDirectorBudget("UNTIL_CLEAN", null, config({}));
  assert.equal(budget.unlimitedModelCalls, true, "no artificial default model-call cap");
  const policy = createDirectorMissionPolicy({
    authorityId: "op", config: config({}), startedAt: "2026-12-07T09:00:00.000Z",
  });
  assert.equal(policy.maxModelCalls, null, "mission policy records unlimited rather than a magic number");
});

test("T-759 XXVI §6: an explicit positive limit still caps the mission", () => {
  const budget = createInitialDirectorBudget("UNTIL_CLEAN", null, config({ maxModelCalls: 12, unlimitedModelCalls: false }));
  assert.notEqual(budget.unlimitedModelCalls, true);
  assert.equal(budget.modelCallLimit, 12);
  const policy = createDirectorMissionPolicy({
    authorityId: "op", config: config({ maxModelCalls: 12, unlimitedModelCalls: false }),
    startedAt: "2026-12-07T09:00:00.000Z",
  });
  assert.equal(policy.maxModelCalls, 12);
  const synced = syncDirectorMissionPolicy(policy, config({ maxModelCalls: 12, unlimitedModelCalls: false }));
  assert.equal(synced.maxModelCalls, 12);
});

test("T-759 XXVI §6: BOUNDED keeps its operator-chosen iteration budget", () => {
  const budget = createInitialDirectorBudget("BOUNDED", 2, config({}, "BOUNDED"));
  assert.notEqual(budget.unlimitedModelCalls, true);
  assert.equal(budget.modelCallLimit, 6, "two iterations x three Quick3 waves");
});

test("T-759 XXVI §2: ADAPTIVE uses the live resource sample as its effective cap", () => {
  const project = {
    workspaceKey: "wk", workspacePath: "V:\workspace", projectName: "Repo",
    state: "RUNNING", campaignId: null, iteration: 0, findings: [], iterations: [], stop: null,
  };
  const campaign = {
    autopilotId: "ap-adaptive", state: "RUNNING", mode: "UNTIL_CLEAN", maxIterations: null,
    stop: null,
    directorConfig: {
      enabled: true,
      budgets: { maxIterations: null, concurrencyMode: "adaptive", maxConcurrency: null, maxModelCalls: null, unlimitedModelCalls: true, costCeiling: null },
    },
    directorBudget: {
      modelCallsUsed: 0, modelCallLimit: 24, unlimitedModelCalls: true,
      costKnown: false, cost: null, costActual: null, reservations: [],
    },
    projects: [
      { ...project, campaignId: "audit-1" },
      { ...project, workspaceKey: "wk-2", campaignId: "audit-2" },
    ],
  } as never;
  const gate = evaluateDirectorDispatchGate as unknown as (
    c: unknown, p: unknown, calls: number, open: number, adaptive: number | null,
  ) => string | null;
  assert.equal(gate(campaign, project, 3, 0, 2), "WAITING_FOR_AUDIT_SLOT", "the sampled cap is real admission pressure");
  assert.equal(gate(campaign, project, 3, 0, 3), null, "available capacity admits the next project");
  assert.equal(gate(campaign, project, 3, 0, null), null, "no sample means unlimited, never a fake number");
});
