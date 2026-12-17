import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { normalizeZaicodeEngineBarPrefs, zaicodeEngineBarLabel } from "../src/zaicode/zaicodeEngineBarPrefs.js";

const src = join(import.meta.dirname, "../src");
const read = (path: string) => readFileSync(join(src, path), "utf8");

// T-847 / SRC-647: "по умолчанию пусть будет вообще выключено это типо subs as models ...
// нужно в настройках сделать включение выключение". The tiles are off until chosen.
test("the subscription tiles are off until the operator turns them on", () => {
  assert.deepEqual(normalizeZaicodeEngineBarPrefs(null), { showSubs: false });
  assert.equal(normalizeZaicodeEngineBarPrefs({ showSubs: true }).showSubs, false, "an old stored default is not a choice");
  assert.equal(normalizeZaicodeEngineBarPrefs({ showSubs: true, subsChoice: 2 }).showSubs, true, "a choice made in this version holds");
  assert.deepEqual(
    normalizeZaicodeEngineBarPrefs({ pools: ["SAIFREN"], modelButtons: [{ providerId: "router", modelId: "SAIFREN" }], showSubs: false }),
    { showSubs: false },
    "the pool choices of older versions are ignored",
  );
});

test("a model is named without its route prefix", () => {
  assert.equal(zaicodeEngineBarLabel("ag/claude-opus-4-6-thinking"), "claude-opus-4-6-thinking");
  assert.equal(zaicodeEngineBarLabel("SAIFREN"), "SAIFREN");
});

test("Settings -> Subscriptions as models has the switch for the subscription tiles", () => {
  const page = read("settings/ZaicodeRouterSubscriptions.tsx");
  assert.match(page, /data-zaicode-subscription-tiles-toggle/);
  assert.match(page, /checked=\{barPrefs\.showSubs\}/);
  assert.match(page, /barPrefs\.update\(\{ showSubs \}\)/);
});

// T51: the operator never used the model pools and asked for them to go, with everything around them.
test("the model pools have no row in the sidebar and no page in the settings", () => {
  for (const gone of ["zaicode/ZaicodeEngineModelRow.tsx", "settings/ZaicodeRouterPools.tsx", "settings/ZaicodeRouterRecovery.tsx"]) {
    assert.equal(existsSync(join(src, gone)), false, `${gone} is gone`);
  }
  assert.doesNotMatch(read("zaicode/ZaicodeEngineBar.tsx"), /ZaicodeEngineModelRow|modelButtons/);
  assert.doesNotMatch(read("settings/ZaicodeRouterSettings.tsx"), /tabPools|poolsStat|ZaicodeRouterPools|ZaicodeRouterRecovery/);
});

test("the engine block leaves no empty frame when nothing in it is wanted", () => {
  assert.match(
    read("zaicode/ZaicodeSidebarBlocks.tsx"),
    /if \(view === "hidden" \|\| \(!showTiles && !showQuotas\)\) return null;/,
  );
});
