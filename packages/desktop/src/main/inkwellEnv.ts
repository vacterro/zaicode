import { ZCODE_INKWELL_DIR_ENV } from "@zcode/services/node";

/**
 * Environment entries that hand agents their inkwell (T-675).
 *
 * `ZCODE_INKWELL_DIR` is always exported: an agent that wants scratch space
 * reads one stable variable instead of guessing. The system temp variables are
 * redirected only when the operator configured a custom root - that redirect is
 * what actually keeps the system drive clean, and leaving it off for the
 * default keeps every existing temp consumer exactly as before.
 *
 * Kept free of Electron imports so the decision is directly testable.
 */
export function buildInkwellHostEnv(
  resolvedDir: string,
  customDir: string | null,
): Record<string, string> {
  return {
    [ZCODE_INKWELL_DIR_ENV]: resolvedDir,
    ...(customDir ? { TMPDIR: resolvedDir, TEMP: resolvedDir, TMP: resolvedDir } : {}),
  };
}
