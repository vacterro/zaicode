import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { restoreConfig, validateDirectorBudgets } from "../src/zaicode/director/directorConfig.js";

const source = (relative: string) =>
  readFileSync(join(import.meta.dirname, "../src", relative), "utf8");

function savedConfig(overrides: Record<string, unknown> = {}): never {
  return {
    modelId: "provider/director",
    mode: "UNTIL_CLEAN",
    budgets: {
      maxIterations: 3,
      concurrencyMode: "unlimited",
      maxConcurrency: null,
      maxModelCalls: null,
      unlimitedModelCalls: undefined,
      costCeiling: null,
    },
    projects: [{ workspaceKey: "wk", watching: true, acceptanceCriteria: "" }],
    modelPolicy: { projectModelIds: {}, specialists: {}, reasoningEffort: null, fallback: { mode: "none", modelId: null } },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true },
    policy: { kind: "default" },
    ...overrides,
  } as never;
}

function form(overrides: Record<string, unknown> = {}) {
  return {
    mode: "UNTIL_CLEAN" as const,
    maxIterations: "3",
    concurrencyMode: "unlimited" as const,
    maxConcurrency: "4",
    maxModelCalls: "",
    unlimitedModelCalls: true,
    costCeiling: "",
    customPolicy: false,
    customPrompt: "",
    ...overrides,
  };
}

test("T-759 XXVI §6/§3: a saved UNTIL_CLEAN configuration restores as unlimited by default", () => {
  assert.equal(restoreConfig(savedConfig()).unlimitedModelCalls, true);
  assert.equal(restoreConfig(savedConfig({
    budgets: { ...savedConfig().budgets, unlimitedModelCalls: false, maxModelCalls: 12 },
  })).unlimitedModelCalls, false, "an explicit persisted choice is preserved");
});

test("T-759 XXVI §6: unchecking the continuous loop requires an explicit positive cap", () => {
  assert.equal(
    validateDirectorBudgets(form({ unlimitedModelCalls: false })),
    "zaicode.director.config.modelCallLimitMissing",
  );
  assert.equal(validateDirectorBudgets(form({ unlimitedModelCalls: false, maxModelCalls: "12" })), null);
  assert.equal(validateDirectorBudgets(form({ unlimitedModelCalls: true })), null);
});

test("T-759 XXVI §9: the console shows acknowledged mode, effective limit and queue evidence", () => {
  const panels = source("zaicode/director/ZaicodeDirectorConsolePanels.tsx");
  assert.match(panels, /data-testid="director-admission-evidence"/);
  assert.match(panels, /zaicode\.director\.console\.effectiveLimit/);
  assert.match(panels, /zaicode\.director\.console\.eligibleQueued/);
  assert.match(panels, /zaicode\.director\.console\.providerBlocked/);
  assert.match(panels, /"∞"/, "unlimited is rendered as infinity, not a magic number");
  const chrome = source("zaicode/director/ZaicodeDirectorHistoryPanel.tsx");
  assert.match(chrome, /data-testid="director-admission-summary"/);
  assert.match(chrome, /zaicode\.director\.history\.concurrencyLine/);
});
