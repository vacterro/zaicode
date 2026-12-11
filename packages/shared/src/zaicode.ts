export const ZAICODE_PRODUCT_MODE_ENV = "ZCODE_ZAICODE_MODE";

/**
 * Agent-side ceiling for the window auto-compact plans against. Core reads it at runtime:
 * `0` restores the model's own window, any value above the core minimum moves the ceiling.
 */
export const ZAICODE_COMPACT_CONTEXT_TOKENS_ENV = "ZAICODE_COMPACT_CONTEXT_TOKENS";

/**
 * Settings → agent spawn env. An unset setting returns nothing, which now means "follow the
 * model's own context window"; an explicit `0` says the same thing and must still be passed
 * on, so a later restart cannot resurrect a hidden default ceiling.
 */
export function buildZaicodeCompactContextSpawnEnv(
  ceilingTokens: number | undefined,
): Record<string, string> {
  if (ceilingTokens === undefined) return {};
  return { [ZAICODE_COMPACT_CONTEXT_TOKENS_ENV]: String(ceilingTokens) };
}

interface ZaicodeRuntimeGlobals {
  __ZAICODE_PRODUCT_MODE__?: boolean;
  process?: { env?: Record<string, string | undefined> };
}

function readTruthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

export function isZaicodeProductMode(): boolean {
  const globals = globalThis as ZaicodeRuntimeGlobals;
  if (typeof globals.__ZAICODE_PRODUCT_MODE__ === "boolean") {
    return globals.__ZAICODE_PRODUCT_MODE__;
  }
  return readTruthy(globals.process?.env?.[ZAICODE_PRODUCT_MODE_ENV]);
}
