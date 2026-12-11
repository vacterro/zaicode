import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const source = (relative: string) =>
  readFileSync(join(import.meta.dirname, "../src", relative), "utf8");

test("T-596 R007: AI DIRECTOR is a sidebar line and its own main view", () => {
  const nav = source("zaicode/zaicodeLayoutPrefs.ts");
  assert.match(nav, /"aiDirector"/, "nav id exists");
  assert.match(nav, /label: "AI DIRECTOR"/, "compact sidebar label exists");
  const shell = source("app-shell/WorkspaceShellLayout.tsx");
  assert.match(shell, /workspaceMainView === "ai-director"/, "shell renders the director view");
  assert.match(shell, /setOpenDirector\(\(\) => onWorkspaceMainViewChange\("ai-director"\)\)/, "open callback is wired");
  const sidebar = source("zaicode/ZaicodeSidebarNavBlock.tsx");
  assert.match(sidebar, /data-testid="zaicode-sidebar-ai-director"/, "sidebar button has a stable test id");
  assert.match(sidebar, /openAIDirectorView\(\)/, "sidebar button opens the panel");
});

test("T-596 R007: the panel renders host state and never computes a verdict", () => {
  const panel = source("zaicode/director/ZaicodeAIDirectorPage.tsx");
  const dashboard = source("zaicode/director/ZaicodeAIDirectorDashboard.tsx");
  const view = `${panel}\n${dashboard}`;
  assert.match(panel, /data-testid="ai-director-panel"/);
  for (const id of ["start", "pause", "resume", "stop", "off"]) {
    assert.match(view, new RegExp(`data-testid="ai-director-${id}"`), `${id} control exists`);
  }
  assert.match(view, /data-testid="ai-director-dashboard"/);
  assert.match(view, /data-testid="ai-director-report"/);
  // The UI must not contain model dispatch or verdict logic.
  assert.doesNotMatch(view, /verdict\s*[:=]/, "no verdict computation in the view");
  assert.doesNotMatch(view, /generate\(|dispatch\(/, "no dispatch from the view");
});

test("T-596 R007: T14 closing the panel leaves host work untouched", () => {
  const panel = source("zaicode/director/ZaicodeAIDirectorPage.tsx");
  assert.match(panel, /onClose\?: \(\) => void/, "close is optional");
  assert.match(panel, /onClick=\{onClose\}/, "close only calls the caller's handler");
  const snippet = panel.slice(panel.indexOf("onClose ? <Button"), panel.indexOf("onClose ? <Button") + 180);
  assert.doesNotMatch(snippet, /stop|dispatch|cancel/, "closing does not stop or dispatch work");
});

test("T-596 R008: AI Director strings have structural parity across locales", async () => {
  const mod = await import("../src/i18n/aiDirectorStrings.js");
  const { locales, keys } = mod.aiDirectorParity();
  assert.ok(locales.includes("en-US") && locales.includes("et-EE") && locales.includes("ja-JP"));
  for (const locale of locales) {
    const strings = mod.aiDirectorStrings(locale);
    for (const key of keys) {
      assert.equal(typeof strings[key], "string", `${locale}.${key} is a string`);
      assert.ok(strings[key].length > 0, `${locale}.${key} is not empty`);
    }
  }
});

test("SAIHANDOFF-11 D4/§10: Director budget controls round-trip and live dashboard guards overlapping refresh races", async () => {
  const panel = source("zaicode/director/ZaicodeAIDirectorPage.tsx");
  const dashboard = source("zaicode/director/ZaicodeAIDirectorDashboard.tsx");
  assert.match(panel, /data-testid="ai-director-max-model-calls"/);
  assert.match(panel, /data-testid="ai-director-cost-ceiling"/);
  assert.match(panel, /refreshSeq\.current/, "overlapping refresh calls drop stale results");
  assert.match(panel, /autopilots\?\.onDidChange/, "live RPC push subscription present");
  assert.match(dashboard, /data-testid="ai-director-budget"/);
  assert.match(dashboard, /data-testid="ai-director-stop-reason"/);

  const cfg = await import("../src/zaicode/director/directorConfig.js");
  const built = cfg.buildDirectorConfig(
    [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    {
      modelId: "p/m",
      mode: "UNTIL_CLEAN",
      maxIterations: "3",
      maxConcurrency: "2",
      maxModelCalls: "18",
      costCeiling: "4.5",
      projectModels: {},
      criteria: { wk: "tests green" },
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      fallbackAllowed: false,
      fallbackModelId: "",
      customPolicy: false,
      customPrompt: "",
    },
  );
  assert.equal(built.budgets.maxModelCalls, 18);
  assert.equal(built.budgets.costCeiling, 4.5);
  const restored = cfg.restoreConfig(built);
  assert.equal(restored.maxModelCalls, "18");
  assert.equal(restored.costCeiling, "4.5");
});
