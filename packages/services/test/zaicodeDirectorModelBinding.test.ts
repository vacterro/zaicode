import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeDirectorConfig } from "@zcode/shared";
import {
  isSelectableDirectorModel,
  resolveDirectorModel,
} from "../src/zaicode/zaicodeDirectorModelBinding.js";

const CONFIG: ZaicodeDirectorConfig = {
  enabled: true,
  modelId: "global-model",
  mode: "UNTIL_CLEAN",
  policy: { kind: "default", version: "1.0.0" },
  modelPolicy: {
    projectModelIds: { wk: "project-model" },
    reasoningEffort: "medium",
    fallback: { mode: "fail_closed", modelId: null },
  },
  projects: [
    {
      workspaceKey: "wk",
      workspacePath: "/repo",
      projectName: "Repo",
      watching: true,
      acceptanceCriteria: "tests pass",
    },
  ],
  budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 5, costCeiling: null },
  triggers: {
    onGoalVerifiedComplete: true,
    onTicketCompleted: true,
    onExecutorHandback: true,
    manualReaudit: false,
  },
};

test("project model override wins over the global model", () => {
  const result = resolveDirectorModel(CONFIG, "wk");
  assert.equal(result.modelId, "project-model");
  assert.equal(result.policy.defaultModel, "project-model");
});

test("an unwatched project falls back to the global model", () => {
  const result = resolveDirectorModel(CONFIG, "other");
  assert.equal(result.modelId, "global-model");
  assert.equal(result.failClosed, false);
});

test("fail-closed disallows silent fallback", () => {
  const result = resolveDirectorModel(CONFIG, "wk");
  assert.equal(result.failClosed, false); // has an explicit model
  assert.equal(result.policy.allowFallback, false);
  assert.equal(result.policy.fallbackModel, null);
});

test("a watched project with no model and no fallback fails closed", () => {
  const noModel: ZaicodeDirectorConfig = {
    ...CONFIG,
    modelId: null,
    modelPolicy: { ...CONFIG.modelPolicy, projectModelIds: {} },
  };
  const result = resolveDirectorModel(noModel, "wk");
  assert.equal(result.failClosed, true);
  assert.equal(result.policy.allowFallback, false);
});

test("metrics-only models are not selectable", () => {
  assert.equal(isSelectableDirectorModel({ id: "metrics:usage" }), false);
  assert.equal(isSelectableDirectorModel({ id: "chat-model", capabilities: ["metrics-only"] }), false);
  assert.equal(isSelectableDirectorModel({ id: "chat-model", capabilities: ["chat"] }), true);
});
