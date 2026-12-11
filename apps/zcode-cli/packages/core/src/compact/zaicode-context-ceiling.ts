/**
 * ZAICODE token economy (T-136 / SRC-100, corrected by the P0 context-window repair).
 *
 * The 200k value is an ECONOMY PRESET, not the product default. An unset ceiling means
 * "follow the model's own context window": a model configured for 1M tokens may use 1M, and
 * compaction only fires near its provider window. `ZAICODE_COMPACT_CONTEXT_TOKENS=<n>` sets
 * an explicit ceiling; `0` restores the model's own window; anything below the sanity minimum
 * is ignored with a diagnostic instead of silently becoming 200k again.
 */

/** Optional economy preset. Only applies when the operator selects it explicitly. */
export const ZAICODE_COMPACT_ECONOMY_PRESET_TOKENS = 200_000;

/** Below this a ceiling would compact on every step; such a value is ignored. */
const MIN_CEILING_TOKENS = 32_000;

export type ZaicodeCompactCeilingSource =
  | "not_zaicode_mode"
  | "unset_model_window"
  | "explicit_model_window"
  | "explicit_setting"
  | "invalid_value"
  | "below_minimum";

export interface ZaicodeCompactCeilingResolution {
  /** `null` means no ZAICODE ceiling: the model's own context window is authoritative. */
  ceilingTokens: number | null;
  source: ZaicodeCompactCeilingSource;
  /** Non-secret, loggable explanation of how the value was decided. */
  detail: string;
}

function zaicodeMode(env: NodeJS.ProcessEnv): boolean {
  return ["1", "true", "on", "yes"].includes((env.ZCODE_ZAICODE_MODE ?? "").trim().toLowerCase());
}

/**
 * Resolve the ceiling together with the reason, so the runtime can log the effective policy
 * instead of only the final number. Invalid values fall back to the model window; they never
 * fall back to the economy preset, because the operator did not choose that preset.
 */
export function resolveZaicodeCompactCeilingPolicy(
  env: NodeJS.ProcessEnv = process.env,
): ZaicodeCompactCeilingResolution {
  if (!zaicodeMode(env)) {
    return {
      ceilingTokens: null,
      source: "not_zaicode_mode",
      detail: "ZCODE_ZAICODE_MODE is off; compaction follows the model context window",
    };
  }
  const raw = env.ZAICODE_COMPACT_CONTEXT_TOKENS?.trim();
  if (!raw) {
    return {
      ceilingTokens: null,
      source: "unset_model_window",
      detail: "no explicit ZAICODE ceiling; compaction follows the model context window",
    };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
    return {
      ceilingTokens: null,
      source: "invalid_value",
      detail: `ignored ZAICODE_COMPACT_CONTEXT_TOKENS=${JSON.stringify(raw)}: expected an integer >= 0`,
    };
  }
  if (parsed === 0) {
    return {
      ceilingTokens: null,
      source: "explicit_model_window",
      detail: "explicit 0 restores the model context window",
    };
  }
  if (parsed < MIN_CEILING_TOKENS) {
    return {
      ceilingTokens: null,
      source: "below_minimum",
      detail: `ignored ceiling ${parsed}: below the ${MIN_CEILING_TOKENS}-token sanity minimum`,
    };
  }
  return {
    ceilingTokens: parsed,
    source: "explicit_setting",
    detail: `explicit ceiling ${parsed} tokens`,
  };
}

export function resolveZaicodeCompactCeiling(env: NodeJS.ProcessEnv = process.env): number | null {
  return resolveZaicodeCompactCeilingPolicy(env).ceilingTokens;
}

/** The window compaction plans for: the model's own, lowered by an explicit ZAICODE ceiling. */
export function zaicodeCompactContextWindowFromCeiling(
  modelContextWindow: number | undefined,
  ceilingTokens: number | null,
): number | undefined {
  if (ceilingTokens === null || modelContextWindow === undefined) return modelContextWindow;
  return Math.min(modelContextWindow, ceilingTokens);
}

export function zaicodeCompactContextWindow(
  modelContextWindow: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  return zaicodeCompactContextWindowFromCeiling(
    modelContextWindow,
    resolveZaicodeCompactCeilingPolicy(env).ceilingTokens,
  );
}
