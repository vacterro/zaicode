import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeZaicodeEngineBarPrefs,
  zaicodeEngineBarLabel,
  zaicodeEngineBarPools,
} from "../src/zaicode/zaicodeEngineBarPrefs.js";

// SRC-061: the sidebar engine block is simpler and fully under control:
// by default only SAIFREN and SAIOPP, the operator picks up to four.

const options = ["SAIFREN", "SAIOPP", "ag/claude-opus-4-6-thinking", "kilo/free"].map((modelId) => ({ modelId }));

test("by default only the two ZAICODE pools show", () => {
  assert.deepEqual(zaicodeEngineBarPools(options, { pools: null }).map((option) => option.modelId), ["SAIFREN", "SAIOPP"]);
  // A router without them shows its first two instead of nothing.
  assert.deepEqual(zaicodeEngineBarPools(options.slice(2), { pools: null }).map((option) => option.modelId), [
    "ag/claude-opus-4-6-thinking",
    "kilo/free",
  ]);
});

test("the operator's own list wins; a model that disappeared is skipped", () => {
  assert.deepEqual(
    zaicodeEngineBarPools(options, { pools: ["ag/claude-opus-4-6-thinking", "gone", "SAIFREN"] }).map((option) => option.modelId),
    ["ag/claude-opus-4-6-thinking", "SAIFREN"],
  );
});

// T-847 / SRC-647: "по умолчанию пусть будет вообще выключено это типо subs as models ...
// нужно в настройках сделать включение выключение". The tiles are off until chosen.
test("stored prefs normalize: at most four, no duplicates, subs off by default", () => {
  assert.deepEqual(normalizeZaicodeEngineBarPrefs(null), { pools: null, modelButtons: null, showSubs: false });
  assert.equal(normalizeZaicodeEngineBarPrefs({ showSubs: true }).showSubs, false, "an old stored default is not a choice");
  assert.equal(normalizeZaicodeEngineBarPrefs({ showSubs: true, subsChoice: 2 }).showSubs, true, "a choice made in this version holds");
  assert.deepEqual(normalizeZaicodeEngineBarPrefs({ pools: ["a", "a", "b", "c", "d", "e", 3], showSubs: false }), {
    pools: ["a", "b", "c", "d"],
    modelButtons: null,
    showSubs: false,
  });
  assert.equal(zaicodeEngineBarLabel("ag/claude-opus-4-6-thinking"), "claude-opus-4-6-thinking");
  assert.equal(zaicodeEngineBarLabel("SAIFREN"), "SAIFREN");
});

test("Settings -> Subscriptions as models has the switch for the subscription tiles", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const page = readFileSync(join(import.meta.dirname, "../src/settings/ZaicodeRouterSubscriptions.tsx"), "utf8");
  assert.match(page, /data-zaicode-subscription-tiles-toggle/);
  assert.match(page, /checked=\{barPrefs\.showSubs\}/);
  assert.match(page, /barPrefs\.update\(\{ showSubs \}\)/);
});
