import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  appSettingsPatchSchema,
  appSettingsSchema,
} from "../../shared/src/validationAppSettings.js";
import {
  ZAICODE_COMPACT_CONTEXT_TOKENS_ENV,
  buildZaicodeCompactContextSpawnEnv,
} from "../../shared/src/zaicode.js";
import {
  createSettingsPageConfig,
  searchSettingsSections,
} from "../src/settings/settingsPageConfig.js";
import {
  ZAICODE_COMPACT_CEILING_MAX_TOKENS,
  ZAICODE_COMPACT_CEILING_MIN_TOKENS,
  ZAICODE_COMPACT_CEILING_MODEL_WINDOW,
  ZAICODE_COMPACT_CEILING_PRESETS,
  isZaicodeCompactCeilingPreset,
  parseZaicodeCompactCeilingThousands,
} from "../src/settings/zaicodeContextCeilingOptions.js";

// The ZAICODE compaction ceiling started as a hardcode in core (T-136 / SRC-100). The setting
// below is the operator control for it; these tests pin the accepted values, the spawn-env
// mapping the host uses, and the fact that the control is actually reachable from settings.

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), "utf8");

test("the ceiling setting is optional, allows the documented off switch, and refuses silent fallbacks", () => {
  // Unset follows the model's own context window; the field must not be materialised into
  // older files, so a model upgrade is never silently clamped by a stale 200k value.
  assert.equal(appSettingsSchema.parse({}).compactContextCeilingTokens, undefined);

  for (const tokens of [0, 32_000, 200_000, 1_000_000, 10_000_000]) {
    assert.equal(appSettingsSchema.parse({ compactContextCeilingTokens: tokens }).compactContextCeilingTokens, tokens);
    assert.equal(appSettingsPatchSchema.parse({ compactContextCeilingTokens: tokens }).compactContextCeilingTokens, tokens);
  }

  // Core ignores ceilings below its minimum, so a value there would be a silent no-op; and a
  // fractional/tokenless value could never round-trip through the agent env faithfully.
  for (const tokens of [-1, 1, 31_999, 10_000_001, 1.5, Number.NaN]) {
    assert.equal(appSettingsSchema.safeParse({ compactContextCeilingTokens: tokens }).success, false, String(tokens));
    assert.equal(appSettingsPatchSchema.safeParse({ compactContextCeilingTokens: tokens }).success, false, String(tokens));
  }
});

test("the setting reaches the agent as the env key the core ceiling reads", () => {
  assert.deepEqual(buildZaicodeCompactContextSpawnEnv(undefined), {});
  assert.deepEqual(buildZaicodeCompactContextSpawnEnv(0), {
    [ZAICODE_COMPACT_CONTEXT_TOKENS_ENV]: "0",
  });
  assert.deepEqual(buildZaicodeCompactContextSpawnEnv(500_000), {
    ZAICODE_COMPACT_CONTEXT_TOKENS: "500000",
  });
  // The name is part of the core contract, not a local detail.
  assert.equal(ZAICODE_COMPACT_CONTEXT_TOKENS_ENV, "ZAICODE_COMPACT_CONTEXT_TOKENS");
});

test("the host injects the setting at agent spawn, where it overrides the inherited shell value", () => {
  const services = readFileSync(
    fileURLToPath(new URL("../../services/src/node.ts", import.meta.url)),
    "utf8",
  );
  assert.match(
    services,
    /\.\.\.buildZaicodeCompactContextSpawnEnv\(settings\.compactContextCeilingTokens\)/,
    "resolveSpawnEnv must carry the setting into the agent env",
  );
});

test("the control is on the ZAICODE page and the page is findable by the words people type", () => {
  const section = read("settings/ZaicodeSettingsSection.tsx");
  assert.match(section, /<ZaicodeContextSettings \/>/, "the ZAICODE page renders the control");

  const entries = createSettingsPageConfig({ isDesktop: true }).settingsSections.map((entry) => ({
    id: entry.id,
    title: String(entry.id),
    keywords: entry.keywords ?? [],
  }));
  for (const query of ["compaction", "context", "tokens"]) {
    assert.ok(
      searchSettingsSections(entries, query).some((entry) => entry.id === "zaicode"),
      `${query} must reach the ZAICODE page`,
    );
  }
});

test("unset and the Model window preset both mean the model's own window", () => {
  assert.equal(ZAICODE_COMPACT_CEILING_MODEL_WINDOW, 0);
  assert.equal(isZaicodeCompactCeilingPreset(ZAICODE_COMPACT_CEILING_MODEL_WINDOW), true);
  assert.equal(ZAICODE_COMPACT_CEILING_PRESETS[0]?.value, ZAICODE_COMPACT_CEILING_MODEL_WINDOW);
  assert.equal(ZAICODE_COMPACT_CEILING_PRESETS[0]?.label, "Model window");
});

test("200k is offered only as an explicit economy preset, and every preset is a usable value", () => {
  const preset = ZAICODE_COMPACT_CEILING_PRESETS.find((entry) => entry.value === 200_000);
  assert.ok(preset, "the 200k economy preset stays available");
  assert.equal(preset.label, "200k");
  assert.match(preset.title, /economy/i);
  for (const entry of ZAICODE_COMPACT_CEILING_PRESETS) {
    assert.equal(Number.isInteger(entry.value), true, entry.label);
    if (entry.value !== ZAICODE_COMPACT_CEILING_MODEL_WINDOW) {
      assert.ok(entry.value >= ZAICODE_COMPACT_CEILING_MIN_TOKENS, entry.label);
      assert.ok(entry.value <= ZAICODE_COMPACT_CEILING_MAX_TOKENS, entry.label);
    }
  }
});

test("a custom ceiling is accepted only as whole thousands between 32k and 10M", () => {
  assert.deepEqual(parseZaicodeCompactCeilingThousands("200"), { ok: true, tokens: 200_000 });
  assert.deepEqual(parseZaicodeCompactCeilingThousands(" 32 "), { ok: true, tokens: 32_000 });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("10000"), { ok: true, tokens: 10_000_000 });
  assert.deepEqual(parseZaicodeCompactCeilingThousands(""), { ok: false, reason: "not_a_number" });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("lots"), { ok: false, reason: "not_a_number" });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("100.5"), { ok: false, reason: "not_whole" });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("31"), { ok: false, reason: "below_minimum" });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("0"), { ok: false, reason: "below_minimum" });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("-32"), { ok: false, reason: "below_minimum" });
  assert.deepEqual(parseZaicodeCompactCeilingThousands("10001"), { ok: false, reason: "above_maximum" });
});

test("the Settings screen writes the setting and never invents a ceiling of its own", () => {
  const component = read("settings/ZaicodeContextSettings.tsx");
  // One owner: the screen reads the host setting and writes it back through useSettings.
  assert.match(component, /settings\?\.compactContextCeilingTokens/);
  assert.match(component, /update\(\{ compactContextCeilingTokens: tokens \}\)/);
  assert.match(component, /parseZaicodeCompactCeilingThousands\(customK\)/);
  assert.match(component, /ZAICODE_COMPACT_CEILING_PRESETS\.map/);
  assert.match(component, /fmt\("zaicode\.settings\.context\.title"\)/);
  // The old hardcode must not survive behind the control.
  assert.doesNotMatch(component, /200_000\s*;/);
});
