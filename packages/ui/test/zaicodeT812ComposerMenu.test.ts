import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { splitZaicodeMenuHeading } from "../src/prompt-editor/zaicodeComposerMoreMenuModel.js";
import {
  ZAICODE_COMPOSER_DEFAULT_PREFS,
  ZAICODE_COMPOSER_PARTS,
  normalizeZaicodeComposerPrefs,
} from "../src/zaicode/zaicodeComposerPrefs.js";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("T-812 menu heading: the rule after the dash moves beside the heading", () => {
  assert.deepEqual(splitZaicodeMenuHeading("Modes — click: Core · Shift+click: helper"), {
    heading: "Modes",
    rule: "click: Core · Shift+click: helper",
  });
  assert.deepEqual(splitZaicodeMenuHeading("MODES"), { heading: "MODES", rule: null });
  assert.deepEqual(splitZaicodeMenuHeading(" — rule"), { heading: " — rule", rule: null });
});

test("T-812 prefs: the context size and every ⋯ menu section are switchable, on by default", () => {
  for (const key of ["showContextSize", "menuSessionWork", "menuAutoSwitches", "menuStateLink"] as const) {
    assert.equal(ZAICODE_COMPOSER_DEFAULT_PREFS[key], true, key);
    assert.equal(normalizeZaicodeComposerPrefs({ [key]: false })[key], false, key);
    const part = ZAICODE_COMPOSER_PARTS.find((entry) => entry.key === key);
    assert.ok(part?.menu, `${key} is listed under the menu heading`);
  }
  // An old saved value without the new keys keeps them on.
  assert.equal(normalizeZaicodeComposerPrefs({ compact: true }).menuStateLink, true);
});

test("T-812 wiring: the menu, the toolbar and the parts panel read the prefs", () => {
  const menu = source("../src/prompt-editor/ZaicodeComposerMoreMenu.tsx");
  for (const key of ["menuSessionWork", "menuAutoSwitches", "showModes", "menuStateLink"]) {
    assert.ok(menu.includes(`state.${key}`), `the ⋯ menu reads ${key}`);
  }
  const toolbar = source("../src/v4/composer/V4ComposerToolbar.tsx");
  assert.ok(toolbar.includes("state.showContextSize"));
  assert.ok(toolbar.includes("showReadout={showContextSize}"));
  const panel = source("../src/zaicode/ZaicodeComposerPartsPanel.tsx");
  assert.ok(panel.includes("zaicode.composerParts.menuHeading"));
  assert.ok(panel.includes("!part.compact && !part.menu"));
});
