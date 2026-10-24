/**
 * One sound id, one answer (T-416).
 *
 * A stored sound id has to keep meaning the same SOUND when the packaged library
 * changes. Before this module `fastprompter:<path>` was looked up in the bundled
 * folder only, so replacing that library with a redistributable fallback pack
 * silently changed every stored event: the operator's own file with the same
 * relative path sat in `customization\sounds` and was never consulted.
 *
 * The order below is the whole policy, and every surface (event playback, task
 * notifications, ambience, pools, previews, timers) asks it:
 *
 *   1. EXPLICIT_CUSTOM_SOUND          `custom:<row>` in IndexedDB
 *   2. EXPLICIT_CUSTOMIZATION_SOUND   `customization:<path>` chosen by hand
 *   3. PERSONAL_OVERRIDE_FOR_LEGACY_BUNDLED_ID
 *                                     `fastprompter:<path>` with the same path in
 *                                     the customization folder
 *   4. REDISTRIBUTABLE_BUNDLED_FALLBACK
 *                                     `fastprompter:<path>` in the packaged set
 *   5. SAFE_EXISTING_DEFAULT          `default` notification pop
 *
 * The stored id never changes between 3 and 4: deleting the personal copy, or
 * moving to a machine without one, must not rewrite the operator's settings.
 */

export const ZAICODE_SOUND_PRECEDENCE = [
  "explicit-custom",
  "explicit-customization",
  "personal-override",
  "bundled-fallback",
  "default",
] as const;

export type ZaicodeSoundResolutionSource = (typeof ZAICODE_SOUND_PRECEDENCE)[number];

/** Which layer answers a stored sound id; "missing" is the one answer that means nothing will play. */
export type ZaicodeSoundResolution = ZaicodeSoundResolutionSource | "missing";

const LEGACY_PREFIX = "fastprompter:";

/** The relative path of a `fastprompter:<path>` id, or null for any other id. */
export function zaicodeLegacySoundPath(id: string): string | null {
  if (!id.startsWith(LEGACY_PREFIX)) return null;
  const path = id.slice(LEGACY_PREFIX.length);
  return path.length > 0 ? path : null;
}

/** The stored id of a library relative path. */
export function zaicodeLegacySoundId(path: string): string {
  return `${LEGACY_PREFIX}${path.replaceAll("\\", "/")}`;
}

/**
 * Comparison key for relative paths. Windows and macOS read `NEWDAY.wav` and
 * `newday.wav` as the same file, so a stored id must match a personal file
 * whatever its casing.
 */
export function zaicodeSoundPathKey(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
}

/** Whether two legacy ids name the same relative library file, whatever the casing. */
export function zaicodeSameLibraryPath(left: string, right: string): boolean {
  const leftPath = zaicodeLegacySoundPath(left);
  const rightPath = zaicodeLegacySoundPath(right);
  return leftPath !== null && rightPath !== null && zaicodeSoundPathKey(leftPath) === zaicodeSoundPathKey(rightPath);
}

/**
 * Whether two stored ids name the same sound: the same legacy path in any casing, or the same personal
 * path in any casing. The picker uses it so a row never reads as unselected (and the stored id is never
 * rewritten) only because the disk spells its file differently.
 */
export function zaicodeSameSoundId(left: string, right: string): boolean {
  if (left === right) return true;
  if (zaicodeSameLibraryPath(left, right)) return true;
  const personal = "customization:";
  if (!left.startsWith(personal) || !right.startsWith(personal)) return false;
  return zaicodeSoundPathKey(left.slice(personal.length)) === zaicodeSoundPathKey(right.slice(personal.length));
}

export interface ZaicodeSoundResolutionContext {
  /** Comparison keys of the files the customization folder holds right now. */
  personalPaths: ReadonlySet<string>;
  /** Whether the packaged library has this relative path (case-insensitively). */
  bundledPaths: ReadonlySet<string>;
}

/**
 * The policy as a pure function: the stored id and what the two layers hold in,
 * one answer out. Nothing here reads storage, so the callers' caches stay the
 * only mutable state and every branch is testable.
 */
export function decideZaicodeSoundSource(id: string, context: ZaicodeSoundResolutionContext): ZaicodeSoundResolution {
  if (id === "default") return "default";
  if (id.startsWith("custom:")) return "explicit-custom";
  if (id.startsWith("customization:")) return "explicit-customization";
  const path = zaicodeLegacySoundPath(id);
  if (path === null) return "missing";
  const key = zaicodeSoundPathKey(path);
  if (context.personalPaths.has(key)) return "personal-override";
  if (context.bundledPaths.has(key)) return "bundled-fallback";
  return "missing";
}

/** Short label a picker can show next to a row, without implying a settings change. */
export function zaicodeSoundSourceLabel(source: ZaicodeSoundResolution): string | null {
  if (source === "personal-override") return "Personal";
  if (source === "bundled-fallback") return "Bundled";
  return null;
}
