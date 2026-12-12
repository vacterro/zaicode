/**
 * Values and parsing behind Settings → ZAICODE → Context & compaction (T-583 / SRC-423).
 *
 * Kept pure so the rules the settings screen enforces can be tested without a DOM: the
 * presets the screen offers, and the exact boundaries a typed custom ceiling must pass
 * before it is written to `AppSettings.compactContextCeilingTokens`.
 */

/** Unset and 0 both mean "follow the model's own configured context window". */
export const ZAICODE_COMPACT_CEILING_MODEL_WINDOW = 0;

/** Below this the core ignores a ceiling because it would compact on every step. */
export const ZAICODE_COMPACT_CEILING_MIN_TOKENS = 32_000;
export const ZAICODE_COMPACT_CEILING_MAX_TOKENS = 10_000_000;

export interface ZaicodeCompactCeilingPreset {
  value: number;
  label: string;
  title: string;
  titleId: string;
}

/**
 * The 200k preset is what the product used to apply silently. It stays offered, in the
 * operator's words, as an economy choice; it is never a default.
 */
export const ZAICODE_COMPACT_CEILING_PRESETS: readonly ZaicodeCompactCeilingPreset[] = [
  {
    value: ZAICODE_COMPACT_CEILING_MODEL_WINDOW,
    label: "Model window",
    title: "No cap: compact near the model's own context window.", titleId: "zaicode.settings.contextCeiling.model.title",
  },
  { value: 200_000, label: "200k", title: "Economy preset: plan for a 200k window.", titleId: "zaicode.settings.contextCeiling.200k.title" },
  { value: 400_000, label: "400k", title: "Roomier window, fewer compactions.", titleId: "zaicode.settings.contextCeiling.400k.title" },
  { value: 1_000_000, label: "1M", title: "Only compact when the model's own window is almost full.", titleId: "zaicode.settings.contextCeiling.1m.title" },
];

export function isZaicodeCompactCeilingPreset(tokens: number): boolean {
  return ZAICODE_COMPACT_CEILING_PRESETS.some((preset) => preset.value === tokens);
}

export type ZaicodeCompactCeilingInputFailure =
  | "not_a_number"
  | "not_whole"
  | "below_minimum"
  | "above_maximum";

export type ZaicodeCompactCeilingInput =
  | { ok: true; tokens: number }
  | { ok: false; reason: ZaicodeCompactCeilingInputFailure };

/**
 * The custom field is denominated in thousands so a million reads as `1000`, not `1000000`.
 * Only whole thousands are accepted: `100.5` would silently become a ceiling the operator
 * never chose.
 */
export function parseZaicodeCompactCeilingThousands(input: string): ZaicodeCompactCeilingInput {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, reason: "not_a_number" };
  const thousands = Number(trimmed);
  if (!Number.isFinite(thousands)) return { ok: false, reason: "not_a_number" };
  if (!Number.isInteger(thousands)) return { ok: false, reason: "not_whole" };
  const tokens = thousands * 1_000;
  if (tokens < ZAICODE_COMPACT_CEILING_MIN_TOKENS) return { ok: false, reason: "below_minimum" };
  if (tokens > ZAICODE_COMPACT_CEILING_MAX_TOKENS) return { ok: false, reason: "above_maximum" };
  return { ok: true, tokens };
}
