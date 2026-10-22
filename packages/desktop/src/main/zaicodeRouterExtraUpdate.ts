/**
 * Which 9router_extra upgrade script this installation may run.
 *
 * The location is operator configuration, never a product constant: it used to
 * be a hardcoded absolute path, so every installer named one developer's
 * checkout. The value now comes from this machine's router host config (chosen
 * in Settings -> Router), with an environment override for portable installs.
 *
 * Pure on purpose: the decision is testable without Electron, a real file, or a
 * spawned PowerShell process.
 */

export interface ExtraUpdateScriptSources {
  /** `ZAICODE_ROUTER_EXTRA_UPDATE`, which wins when set. */
  envValue: string | undefined;
  /** The path stored in this machine's router host config. */
  configured: string | null;
  /** File probe; injected so a test can describe a machine without creating one. */
  exists: (path: string) => boolean;
}

/** The script that may run now, or null when there is none (or it is gone). */
export function resolveZaicodeRouterExtraUpdateScript(sources: ExtraUpdateScriptSources): string | null {
  const candidate = sources.envValue?.trim() || sources.configured?.trim() || "";
  if (!candidate) return null;
  return sources.exists(candidate) ? candidate : null;
}

/**
 * Why the button cannot run, given the same sources. Distinguishing "never
 * chosen" from "chosen but missing" matters: the first is a setup hint, the
 * second is a broken path the operator should see verbatim.
 */
export function describeMissingZaicodeRouterExtraUpdateScript(sources: ExtraUpdateScriptSources): string {
  const candidate = sources.envValue?.trim() || sources.configured?.trim() || "";
  if (!candidate) return "Choose the 9router_extra apply-update.ps1 in Settings -> Router to enable this.";
  return `Not found: ${candidate}`;
}
