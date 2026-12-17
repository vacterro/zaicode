import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/** T-51: fewer rows of controls that are always there, and nothing said when there is nothing to say. */
const source = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

const SIDEBAR = "zaicode-sidebar-prefs-v1";
const PANELS = "zaicode-ui-prefs-v1";
const LEVEL = "zaicode-interface-level-v1";
const values = new Map<string, string>();
let refuses = false;
(globalThis as { localStorage?: unknown }).localStorage = {
  get length() {
    return values.size;
  },
  key: (index: number) => [...values.keys()][index] ?? null,
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (refuses) throw new Error("storage is full");
    values.set(key, value);
  },
  removeItem: (key: string) => void values.delete(key),
  clear: () => values.clear(),
};
const install = (entries: Record<string, unknown>) => {
  values.clear();
  for (const [key, value] of Object.entries(entries)) values.set(key, JSON.stringify(value));
};
const stored = (key: string) => JSON.parse(values.get(key) ?? "{}") as Record<string, unknown>;

install({ [SIDEBAR]: { slots: true, mine: "kept" }, [PANELS]: { transcriptFilterView: "auto" } });
const { reloadZaicodeSidebarPrefs, useZaicodeSidebarPrefs } = await import(
  "../src/zaicode/zaicodeSidebarPrefs.js"
);
const { reloadZaicodeUiPrefs, useZaicodeUiPrefs } = await import("../src/zaicode/zaicodeUiPrefs.js");
const reload = () => {
  reloadZaicodeSidebarPrefs();
  reloadZaicodeUiPrefs();
};
const views = () => [
  useZaicodeSidebarPrefs.getState().projectToolsView,
  useZaicodeUiPrefs.getState().transcriptFilterView,
];

test("T51-1: an installation with the old rows opens with both folded, and keeps the rest", () => {
  assert.deepEqual(views(), ["menu", "menu"]);
  assert.equal(stored(SIDEBAR).projectToolsView, "menu", "kept for the next start too");
  assert.equal(stored(PANELS).transcriptFilterView, "menu");
  assert.deepEqual([stored(SIDEBAR).slots, stored(SIDEBAR).mine], [true, "kept"]);
});

test("T51-2: a row brought back in Settings stays", () => {
  useZaicodeSidebarPrefs.getState().update({ projectToolsView: "row" });
  useZaicodeUiPrefs.getState().update({ transcriptFilterView: "auto" });
  reload();
  assert.deepEqual(views(), ["row", "auto"]);
});

test("T51-3: a chosen interface level keeps the rows it asked for", () => {
  install({
    [LEVEL]: { level: "advanced", previous: null },
    [SIDEBAR]: { projectToolsView: "row" },
    [PANELS]: { transcriptFilterView: "auto" },
  });
  reload();
  assert.deepEqual(views(), ["row", "auto"]);
  values.set(LEVEL, JSON.stringify({ level: null, previous: null }));
  reload();
  assert.deepEqual(views(), ["row", "auto"], "leaving the level is not a first start");
});

test("T51-4: a fold the storage cannot remember is not made", () => {
  install({ [SIDEBAR]: { projectToolsView: "row" }, [PANELS]: { transcriptFilterView: "auto" } });
  refuses = true;
  try {
    reload();
  } finally {
    refuses = false;
  }
  assert.deepEqual(views(), ["row", "auto"]);
  assert.equal(stored(SIDEBAR).projectToolsView, "row");
});

test("T51-5: CONTINUE ALL and the status share one row; with nothing to continue only the status is there", () => {
  const strip = source("zaicode/ZaicodeSessionActionStrip.tsx");
  assert.match(strip, /const folded = view === "summary" \|\| \(plan\.steps\.length === 0 && !running\);/);
  assert.match(strip, /\{folded \? null : continueButton\}/);
  assert.match(strip, /\{\.\.\.\(folded \? \{ lead: continueButton/, "the panel still has the button");
  const block = strip.slice(strip.indexOf('<ZaicodeSidebarBlock block="automationView">'));
  assert.doesNotMatch(block.slice(0, block.indexOf("data-zaicode-session-actions")), /flex-col/);
});

test("T51-6: the free-model scan works without a card, a sound or a setting for either", () => {
  const setup = source("zaicode/useZaicodeRouterAutoSetup.ts");
  assert.match(setup, /await scanZaicodeFreeModelsFromUi\(\)/);
  for (const file of [
    "zaicode/useZaicodeRouterAutoSetup.ts",
    "zaicode/zaicodeNotifications.ts",
    "zaicode/zaicodeSoundSettingsModel.ts",
    "zaicode/zaicodeSettingsDefaults.json",
  ])
    assert.doesNotMatch(source(file), /router\.free|free\.newModel/, file);
});

test("T51-7: the SAIPEN line says a result only when there is one", () => {
  const strip = source("zaicode/ZaicodeSaipenLiveStatusStrip.tsx");
  assert.match(strip, /const reported = !zaicodeResultIsNotReported\(result, fmt\);/);
  assert.match(strip, /\{reported \? \(\s*<div/);
});

test("T51-8: the new-task header has the project and the branch; SAIPEN is in the message box below", () => {
  assert.ok(!source("app-shell/WorkspaceShellLayout.tsx").includes("SaipenMenu"));
  const controls = source("prompt-editor/ZaicodeSaipenControls.tsx");
  assert.match(controls, /<ZaicodeSaipenSwitchMenuItems/, "the switch");
  assert.match(controls, /onOpenState=\{\(\) => openZaicodeSaipenView/, "the SAIPEN files");
});
