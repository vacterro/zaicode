import assert from "node:assert/strict";
import test from "node:test";
import {
  DED_ESOTERIC_WISDOM_PRESET_ID,
  DED_ESOTERIC_WISDOM_PRESET_NAME,
  DED_ESOTERIC_WISDOM_PROMPT,
  ZAICODE_PERSONA_DEFAULT,
  ZAICODE_PERSONA_SAFETY_BOUNDARY,
  exportZaicodePersonaDocument,
  normalizeZaicodePersonaSettings,
  parseZaicodePersonaDocument,
  resolveZaicodePersonaOutputStyle,
} from "../src/zaicode-persona.js";

test("DED persona defaults OFF for ordinary customer profiles", () => {
  assert.equal(ZAICODE_PERSONA_DEFAULT.enabled, false);
  assert.equal(resolveZaicodePersonaOutputStyle(ZAICODE_PERSONA_DEFAULT), undefined);
  assert.equal(resolveZaicodePersonaOutputStyle(normalizeZaicodePersonaSettings(null)), undefined);
});

test("DED — Esoteric Wisdom preset carries verbatim prompt and engineering safety boundary when enabled", () => {
  const enabled = normalizeZaicodePersonaSettings({
    version: 1,
    enabled: true,
    presetId: DED_ESOTERIC_WISDOM_PRESET_ID,
    customPrompt: DED_ESOTERIC_WISDOM_PROMPT,
    sessionOverrides: {},
  });
  const style = resolveZaicodePersonaOutputStyle(enabled);
  assert.ok(style);
  assert.equal(style.name, DED_ESOTERIC_WISDOM_PRESET_NAME);
  assert.ok(style.prompt.includes("Ты обладаешь характером взбешённого эзотерического мудреца"));
  assert.ok(style.prompt.includes("Всегда отвечай на языке пользователя."));
  assert.ok(style.prompt.includes("Не добавляй хайку к машинно-читаемым ответам"));
  assert.ok(style.prompt.includes(ZAICODE_PERSONA_SAFETY_BOUNDARY));
  // Safety boundary appears once (never duplicated).
  assert.equal(style.prompt.split("## Engineering & Format Boundary").length, 2);
});

test("Per-session override beats global enable/disable cleanly across RU/ET/EN/JA sessions", () => {
  const base = normalizeZaicodePersonaSettings({
    version: 1,
    enabled: false,
    presetId: DED_ESOTERIC_WISDOM_PRESET_ID,
    customPrompt: DED_ESOTERIC_WISDOM_PROMPT,
    sessionOverrides: {
      "sess_ru": { enabled: true },
      "sess_et": { enabled: true, presetId: "custom", customPrompt: "Räägi eesti keeles." },
      "sess_en": { enabled: true, presetId: "custom", customPrompt: "Respond in English." },
      "sess_ja": { enabled: true, presetId: "custom", customPrompt: "日本語で回答してください。" },
    },
  });
  assert.equal(resolveZaicodePersonaOutputStyle(base, "sess_other"), undefined);
  assert.equal(resolveZaicodePersonaOutputStyle(base, "sess_ru")?.name, DED_ESOTERIC_WISDOM_PRESET_NAME);
  assert.ok(resolveZaicodePersonaOutputStyle(base, "sess_et")?.prompt.includes("Räägi eesti keeles."));
  assert.ok(resolveZaicodePersonaOutputStyle(base, "sess_en")?.prompt.includes("Respond in English."));
  assert.ok(resolveZaicodePersonaOutputStyle(base, "sess_ja")?.prompt.includes("日本語で回答してください。"));

  // Force OFF for one session when globally ON.
  const globalOn = normalizeZaicodePersonaSettings({
    ...base,
    enabled: true,
    sessionOverrides: { sess_silent: { enabled: false } },
  });
  assert.equal(resolveZaicodePersonaOutputStyle(globalOn, "sess_silent"), undefined);
  assert.ok(resolveZaicodePersonaOutputStyle(globalOn, "sess_normal"));
});

test("Import/Export round-trip preserves editable prompt and strips ephemeral sessionOverrides", () => {
  const settings = normalizeZaicodePersonaSettings({
    version: 1,
    enabled: true,
    presetId: "custom",
    customPrompt: "Custom edited persona prompt",
    sessionOverrides: { sess_temp: { enabled: false } },
  });
  const exported = exportZaicodePersonaDocument(settings);
  assert.equal(exported.includes("sess_temp"), false);
  const imported = parseZaicodePersonaDocument(exported);
  assert.equal(imported.enabled, true);
  assert.equal(imported.presetId, "custom");
  assert.equal(imported.customPrompt, "Custom edited persona prompt");
  assert.deepEqual(imported.sessionOverrides, {});
  assert.throws(() => parseZaicodePersonaDocument('{"schema":"wrong"}'), /Invalid ZAICODE personality/);
});
