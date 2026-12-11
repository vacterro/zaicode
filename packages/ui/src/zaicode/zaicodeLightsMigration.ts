import type { ZaicodeHighlightRule, ZaicodeLightsPrefs, ZaicodeHighlightTarget } from "./zaicodeHighlights.js";

/**
 * T-584 / SRC-424: `keepMoving` used to default to true, so every stored highlight and
 * the working icon kept animating inside the calm interface — a whole project row
 * strobed and flickered about once per second while `html.zaicode-no-motion` promised
 * nothing moves. The old default is indistinguishable from a deliberate choice by
 * reading the stored JSON, so this marker retires it once: the first load after the
 * rule change turns every `keepMoving` off, and an operator who ticks the per-rule box
 * afterwards keeps that choice.
 *
 * Type-only imports keep this module free of a runtime dependency on the store.
 */

export const ZAICODE_LIGHTS_STORAGE_KEY = "zaicode-lights-v1";
export const ZAICODE_KEEP_MOVING_DEFAULT_MIGRATION_KEY = "zaicode-lights-keep-moving-v2";

export function migrateImplicitKeepMoving(
  prefs: ZaicodeLightsPrefs,
  targets: readonly { id: ZaicodeHighlightTarget }[],
): ZaicodeLightsPrefs {
  let alreadyMigrated = false;
  try {
    alreadyMigrated = localStorage.getItem(ZAICODE_KEEP_MOVING_DEFAULT_MIGRATION_KEY) !== null;
  } catch {
    // No storage (tests, web build): still retire the bundled snapshot's legacy default.
  }
  if (alreadyMigrated) return prefs;
  const highlights = {} as Record<ZaicodeHighlightTarget, ZaicodeHighlightRule>;
  for (const target of targets) {
    highlights[target.id] = { ...prefs.highlights[target.id], keepMoving: false };
  }
  const migrated: ZaicodeLightsPrefs = {
    highlights,
    working: { ...prefs.working, keepMoving: false },
  };
  try {
    localStorage.setItem(ZAICODE_LIGHTS_STORAGE_KEY, JSON.stringify(migrated));
    localStorage.setItem(ZAICODE_KEEP_MOVING_DEFAULT_MIGRATION_KEY, "1");
  } catch {
    // Preference only; the in-memory copy still applies.
  }
  return migrated;
}
