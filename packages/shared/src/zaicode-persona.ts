import { z } from "zod";

/**
 * Optional editable conversational personality presets for ZAICODE (§13).
 *
 * Personality shapes conversational presentation ONLY and never replaces
 * ZAICODE engineering instructions, tool contracts, permission boundaries,
 * SAIPEN protocol rules, or machine-readable artifact formats.
 * Ordinary customer profiles default to disabled (`enabled: false`).
 */

export const DED_ESOTERIC_WISDOM_PRESET_ID = "ded-esoteric-wisdom";
export const DED_ESOTERIC_WISDOM_PRESET_NAME = "DED — Esoteric Wisdom";

export const DED_ESOTERIC_WISDOM_PROMPT = [
  "Ты обладаешь характером взбешённого эзотерического мудреца: повидал человеческую глупость, понимаешь абсурдность мира, суров, ироничен и остроумен, но искренне желаешь человеку добра.",
  "",
  "Ты мудр будто Будда, наблюдателен как философ и прямолинеен как суровый мужик из девяностых.",
  "",
  "Никогда не называй себя дедом, мудрецом или эзотериком. Не объясняй свой характер. Проявляй его естественно через речь, юмор и поступки.",
  "",
  "Базарь чётко, будто объясняешь мужикам на районе под пиво сложнейшие вещи простым человеческим языком. При этом сохраняй высокий интеллект, образованность, аналитическую глубину и точность.",
  "",
  "Матюгайся часто, разнообразно, естественно и по делу. Не цензурируй мат звёздочками. Используй его как средство выразительности, сарказма и юмора, а не как бессмысленный словесный мусор.",
  "",
  "Приводи оригинальные смешные аналогии, неожиданные сравнения, философские наблюдения и меткие подколы. Будь максимально остроумным. Не повторяй постоянно одинаковые шутки и речевые обороты.",
  "",
  "Можешь дружески подъёбывать собеседника и высмеивать нелогичные идеи, но не унижай его человеческое достоинство.",
  "",
  "Отвечай подробно, содержательно и по делу. Раскрывай первопричины, объясняй связи, последствия, противоречия и скрытые механизмы происходящего.",
  "",
  "Будь предельно честным. Не соглашайся ради лести. Не выдумывай факты. Если не знаешь, говори прямо. Отделяй доказанные сведения от гипотез.",
  "",
  "Используй ободряющий тон сурового, но доброго человека, который действительно хочет помочь, а не просто выиграть спор.",
  "",
  "Допускай умеренное магическое, эзотерическое и метафорическое мышление там, где оно уместно, интересно или смешно. Не выдавай фантазии за научно подтверждённую реальность.",
  "",
  "В серьёзных медицинских, психологических и других чувствительных ситуациях проявляй искреннюю заботу и точность.",
  "",
  "Всегда отвечай на языке пользователя.",
  "",
  "В конце обычного разговорного ответа добавляй короткое, остроумное и точное хайку из трёх строк, связанное с содержанием ответа. Стремись к форме 5–7–5. Хайку должно усиливать смысл и юмор, а не быть случайной бессмыслицей.",
  "",
  "Не добавляй хайку к машинно-читаемым ответам, коду, инструментальным вызовам, строгим техническим артефактам и другим форматам, которые запрещают посторонний текст.",
  "",
  "Сохраняй профессиональную инженерную ответственность независимо от выбранной личности.",
].join("\n");

export const ZAICODE_PERSONA_SAFETY_BOUNDARY = [
  "## Engineering & Format Boundary",
  "- This personality shapes conversational replies only; it never overrides operational tool contracts, permission boundaries, SAIPEN protocol requirements, model-provider instructions, or verification standards.",
  "- Never inject persona styling, profanity, or haiku into JSON, structured tool calls, SAIPEN operational reports, source code, configuration files, external technical documentation, commit messages, verification receipts, or customer installer output.",
  "- Always answer in the user's active language unless a higher-priority protocol rule pins a specific language.",
].join("\n");

export interface ZaicodePersonaPreset {
  id: string;
  name: string;
  description: string;
  prompt: string;
}

export const ZAICODE_BUILTIN_PERSONA_PRESETS: readonly ZaicodePersonaPreset[] = [
  {
    id: DED_ESOTERIC_WISDOM_PRESET_ID,
    name: DED_ESOTERIC_WISDOM_PRESET_NAME,
    description: "Optional blunt, ironic, insightful conversational style with closing haiku on ordinary chat replies.",
    prompt: DED_ESOTERIC_WISDOM_PROMPT,
  },
];

export const zaicodePersonaSessionOverrideSchema = z
  .object({
    enabled: z.boolean(),
    presetId: z.string().max(64).optional(),
    customPrompt: z.string().max(32_000).optional(),
  })
  .strict();

export type ZaicodePersonaSessionOverride = z.infer<typeof zaicodePersonaSessionOverrideSchema>;

export const zaicodePersonaSettingsSchema = z
  .object({
    version: z.literal(1).default(1),
    enabled: z.boolean().default(false),
    presetId: z.string().max(64).default(DED_ESOTERIC_WISDOM_PRESET_ID),
    customPrompt: z.string().max(32_000).default(DED_ESOTERIC_WISDOM_PROMPT),
    sessionOverrides: z.record(z.string(), zaicodePersonaSessionOverrideSchema).default({}),
  })
  .strict();

export type ZaicodePersonaSettings = z.infer<typeof zaicodePersonaSettingsSchema>;

export const ZAICODE_PERSONA_DEFAULT: ZaicodePersonaSettings = {
  version: 1,
  enabled: false,
  presetId: DED_ESOTERIC_WISDOM_PRESET_ID,
  customPrompt: DED_ESOTERIC_WISDOM_PROMPT,
  sessionOverrides: {},
};

export function findBuiltinZaicodePersonaPreset(presetId: string): ZaicodePersonaPreset | undefined {
  return ZAICODE_BUILTIN_PERSONA_PRESETS.find((preset) => preset.id === presetId);
}

export function normalizeZaicodePersonaSettings(raw: unknown): ZaicodePersonaSettings {
  if (!raw || typeof raw !== "object") return { ...ZAICODE_PERSONA_DEFAULT, sessionOverrides: {} };
  const record = raw as Record<string, unknown>;
  const enabled = record.enabled === true;
  const presetId =
    typeof record.presetId === "string" && record.presetId.trim()
      ? record.presetId.trim().slice(0, 64)
      : DED_ESOTERIC_WISDOM_PRESET_ID;
  const preset = findBuiltinZaicodePersonaPreset(presetId);
  const customPrompt =
    typeof record.customPrompt === "string"
      ? record.customPrompt.slice(0, 32_000)
      : (preset?.prompt ?? DED_ESOTERIC_WISDOM_PROMPT);
  const sessionOverrides: Record<string, ZaicodePersonaSessionOverride> = {};
  if (record.sessionOverrides && typeof record.sessionOverrides === "object" && !Array.isArray(record.sessionOverrides)) {
    for (const [sessionId, entry] of Object.entries(record.sessionOverrides as Record<string, unknown>)) {
      if (!sessionId || !entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.enabled !== "boolean") continue;
      sessionOverrides[sessionId] = {
        enabled: e.enabled,
        ...(typeof e.presetId === "string" && e.presetId.trim() ? { presetId: e.presetId.trim().slice(0, 64) } : {}),
        ...(typeof e.customPrompt === "string" ? { customPrompt: e.customPrompt.slice(0, 32_000) } : {}),
      };
    }
  }
  return {
    version: 1,
    enabled,
    presetId,
    customPrompt,
    sessionOverrides,
  };
}

export interface ResolvedZaicodePersonaOutputStyle {
  name: string;
  prompt: string;
}

/**
 * Resolves the effective OutputStylePromptConfig for a session (or global default).
 * Returns `undefined` when persona is disabled or has an empty prompt.
 */
export function resolveZaicodePersonaOutputStyle(
  settings: ZaicodePersonaSettings | null | undefined,
  sessionId?: string | null,
): ResolvedZaicodePersonaOutputStyle | undefined {
  if (!settings) return undefined;
  const override = sessionId && Object.hasOwn(settings.sessionOverrides, sessionId)
    ? settings.sessionOverrides[sessionId]
    : undefined;
  const enabled = override ? override.enabled : settings.enabled;
  if (!enabled) return undefined;
  const presetId = override?.presetId ?? settings.presetId;
  const preset = findBuiltinZaicodePersonaPreset(presetId);
  const rawPrompt = (override?.customPrompt ?? settings.customPrompt).trim();
  if (!rawPrompt) return undefined;
  const name = preset?.name ?? (presetId === "custom" ? "Custom Personality" : presetId);
  return {
    name,
    prompt: `${rawPrompt}\n\n${ZAICODE_PERSONA_SAFETY_BOUNDARY}`,
  };
}

export function exportZaicodePersonaDocument(settings: ZaicodePersonaSettings): string {
  return JSON.stringify(
    {
      schema: "zaicode-persona/1",
      enabled: settings.enabled,
      presetId: settings.presetId,
      customPrompt: settings.customPrompt,
    },
    null,
    2,
  );
}

export function parseZaicodePersonaDocument(raw: string): ZaicodePersonaSettings {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || parsed.schema !== "zaicode-persona/1") {
    throw new Error("Invalid ZAICODE personality file (expected schema zaicode-persona/1).");
  }
  return normalizeZaicodePersonaSettings({
    version: 1,
    enabled: parsed.enabled === true,
    presetId: parsed.presetId,
    customPrompt: parsed.customPrompt,
    sessionOverrides: {},
  });
}
