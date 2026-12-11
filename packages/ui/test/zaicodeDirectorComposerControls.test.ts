import assert from "node:assert/strict";
import test from "node:test";
import {
  composerDirectorConfig,
  composerDirectorOneshotForm,
  composerDirectorStartMode,
  composerDirectorSupervisionForm,
  latestSavedDirectorConfig,
  resolveDirectorComposerClick,
  resolveDirectorComposerStop,
} from "../src/zaicode/zaicodeDirectorComposerActions.js";
import type { ZaicodeDirectorConfig } from "@zcode/shared";

test("composer Director click matrix: supervision toggles with the live campaign", () => {
  assert.deepEqual(
    resolveDirectorComposerClick({ button: "supervision", supervisionLive: false, sessionWorking: false, ctrlKey: false }),
    { action: "start-supervision" },
  );
  assert.deepEqual(
    resolveDirectorComposerClick({ button: "supervision", supervisionLive: true, sessionWorking: true, ctrlKey: true }),
    { action: "stop-supervision" },
  );
});

test("composer Director click matrix: one-shot queues behind the turn, Ctrl bypasses the queue", () => {
  // Working session: plain click queues; the current turn is never interrupted.
  assert.deepEqual(
    resolveDirectorComposerClick({ button: "oneshot", supervisionLive: false, sessionWorking: true, ctrlKey: false }),
    { action: "queue-oneshot" },
  );
  // Ctrl+click is the explicit "now, outside the queue" escape hatch.
  assert.deepEqual(
    resolveDirectorComposerClick({ button: "oneshot", supervisionLive: false, sessionWorking: true, ctrlKey: true }),
    { action: "start-oneshot" },
  );
  // An idle session starts immediately; queueing would only add latency.
  assert.deepEqual(
    resolveDirectorComposerClick({ button: "oneshot", supervisionLive: true, sessionWorking: false, ctrlKey: false }),
    { action: "start-oneshot" },
  );
  // A live supervision campaign never blocks a one-shot: the audit is read-only.
  assert.deepEqual(
    resolveDirectorComposerClick({ button: "oneshot", supervisionLive: true, sessionWorking: true, ctrlKey: true }),
    { action: "start-oneshot" },
  );
});

test("supervision defaults to the unbounded continuous loop (XXVI §6)", () => {
  const form = composerDirectorSupervisionForm("provider/model-a");
  assert.equal(form.mode, "UNTIL_CLEAN");
  assert.equal(form.unlimitedModelCalls, true);
  assert.equal(form.modelId, "provider/model-a");
});

test("one-shot form: exactly one bounded iteration, no unlimited budget", () => {
  const form = composerDirectorOneshotForm("provider/model-a");
  assert.equal(form.mode, "BOUNDED");
  assert.equal(form.maxIterations, "1");
  assert.equal(form.unlimitedModelCalls, false);
});

test("built configs carry the pinned project, watched, with the right budgets", () => {
  const project = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };
  const supervision = composerDirectorConfig("supervision", "provider/model-a", project);
  assert.equal(supervision.enabled, true);
  assert.equal(supervision.mode, "UNTIL_CLEAN");
  assert.equal(supervision.modelId, "provider/model-a");
  assert.equal(supervision.budgets.unlimitedModelCalls, true);
  assert.equal(supervision.projects[0]!.watching, true);
  assert.deepEqual(
    { workspaceKey: supervision.projects[0]!.workspaceKey, workspacePath: supervision.projects[0]!.workspacePath },
    { workspaceKey: "wk", workspacePath: "/repo" },
  );

  const oneshot = composerDirectorConfig("oneshot", "provider/model-a", project);
  assert.equal(oneshot.mode, "BOUNDED");
  assert.equal(oneshot.budgets.maxIterations, 1);
  assert.notEqual(oneshot.budgets.unlimitedModelCalls, true);
});

test("§4 stop scope: a multi-project campaign detaches the project, a single-project campaign stops", () => {
  assert.deepEqual(
    resolveDirectorComposerStop({ campaignProjectCount: 4, autopilotId: "ap-1" }),
    { scope: "project-detach", autopilotId: "ap-1" },
  );
  assert.deepEqual(
    resolveDirectorComposerStop({ campaignProjectCount: 1, autopilotId: "ap-2" }),
    { scope: "campaign-stop", autopilotId: "ap-2" },
  );
});

function savedDirectorConfig(overrides?: Partial<ZaicodeDirectorConfig>): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "tokenrouter/deepseek-v4",
    mode: "UNTIL_CLEAN",
    policy: { kind: "custom", text: "Keep the build green at all times.", version: "custom-1" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: "high",
      fallback: { mode: "fallback", modelId: "provider/fallback-model" },
    },
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo", watching: true, acceptanceCriteria: "tests pass" },
    ],
    budgets: {
      auditDepth: "deep",
      maxConcurrency: 3,
      maxIterations: null,
      maxModelCalls: 250,
      costCeiling: 4.5,
    },
    triggers: {
      onGoalVerifiedComplete: false,
      onTicketCompleted: true,
      onExecutorHandback: false,
      manualReaudit: true,
    },
    ...overrides,
  };
}

test("§6: the composer inherits the latest saved Director policy instead of defaults", () => {
  const campaigns = [
    { createdAt: "2026-12-01T10:00:00.000Z", directorConfig: null },
    { createdAt: "2026-12-01T12:00:00.000Z", directorConfig: savedDirectorConfig() },
    { createdAt: "2026-12-01T11:00:00.000Z", directorConfig: savedDirectorConfig({ modelId: "provider/older" }) },
  ];
  const saved = latestSavedDirectorConfig(campaigns);
  assert.equal(saved?.modelId, "tokenrouter/deepseek-v4", "the newest campaign wins");

  const project = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };
  const config = composerDirectorConfig("supervision", "provider/preferred", project, saved);
  assert.equal(config.modelId, "tokenrouter/deepseek-v4", "the operator's Director model is inherited");
  assert.equal(config.mode, "UNTIL_CLEAN");
  assert.equal(config.budgets.maxConcurrency, 3, "the authorized concurrency is inherited");
  assert.equal(config.budgets.maxModelCalls, 250, "a call budget is NOT silently widened to unlimited");
  assert.notEqual(config.budgets.unlimitedModelCalls, true);
  assert.equal(config.budgets.costCeiling, 4.5, "the cost ceiling is inherited");
  assert.equal(config.modelPolicy.fallback.mode, "fallback");
  assert.equal(config.modelPolicy.fallback.modelId, "provider/fallback-model");
  assert.deepEqual(config.policy, { kind: "custom", text: "Keep the build green at all times.", version: "custom-1" });
  assert.equal(config.projects[0]!.acceptanceCriteria, "tests pass");
  assert.equal(config.triggers.onGoalVerifiedComplete, false);

  const start = composerDirectorStartMode(config);
  assert.deepEqual(start, { mode: "UNTIL_CLEAN", maxIterations: null });
});

test("§6: a one-shot inherits the saved policy but stays exactly one bounded round", () => {
  const saved = savedDirectorConfig();
  const project = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };
  const config = composerDirectorConfig("oneshot", "provider/preferred", project, saved);
  assert.equal(config.mode, "BOUNDED");
  assert.equal(config.budgets.maxIterations, 1);
  assert.equal(config.modelId, "tokenrouter/deepseek-v4");
  assert.equal(config.budgets.maxConcurrency, 3);
  assert.equal(config.modelPolicy.fallback.modelId, "provider/fallback-model");
  assert.deepEqual(composerDirectorStartMode(config), { mode: "BOUNDED", maxIterations: 1 });
});

test("§6: without a saved policy the composer keeps its own safe defaults", () => {
  const project = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };
  const supervision = composerDirectorConfig("supervision", "provider/preferred", project, null);
  assert.equal(supervision.mode, "UNTIL_CLEAN");
  assert.equal(supervision.budgets.unlimitedModelCalls, true);
  assert.equal(supervision.projects[0]!.acceptanceCriteria, "");

  const empty = latestSavedDirectorConfig([]);
  assert.equal(empty, null);
});

test("§6: an inherited BOUNDED mission keeps its horizon for supervision", () => {
  const saved = savedDirectorConfig({
    mode: "BOUNDED",
    budgets: {
      auditDepth: "deep",
      maxConcurrency: 2,
      maxIterations: 5,
      maxModelCalls: null,
      costCeiling: null,
    },
  });
  const project = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };
  const config = composerDirectorConfig("supervision", "provider/preferred", project, saved);
  assert.equal(config.mode, "BOUNDED");
  assert.equal(config.budgets.maxIterations, 5, "the mission horizon is inherited, not reset to UNTIL_CLEAN");
  assert.deepEqual(composerDirectorStartMode(config), { mode: "BOUNDED", maxIterations: 5 });
});
