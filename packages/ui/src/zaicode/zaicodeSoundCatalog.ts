import manifest from "./zaicodeSoundManifest.json" with { type: "json" };
import { zaicodeLegacySoundPath, zaicodeSameSoundId, zaicodeSoundPathKey } from "./zaicodeSoundResolution.js";

/**
 * The bundled sound library as a picker sees it: every file with its length
 * and a kind, so a 0.2 s click, a 6 s jingle, a 55 s rain loop and a voice
 * line are never one alphabetical wall. Lengths come from
 * zaicodeSoundManifest.json (scripts/zaicode-sound-manifest.mjs).
 */

export type ZaicodeSoundKind = "click" | "alert" | "jingle" | "long" | "ambience" | "voice";

export const ZAICODE_SOUND_KINDS: readonly { id: ZaicodeSoundKind; label: string; hint: string; labelId: string; hintId: string }[] = [
  { id: "click", label: "Clicks", hint: "Under half a second: clicks, blips, ticks", labelId: "zaicode.soundKind.click.label", hintId: "zaicode.soundKind.click.hint" },
  { id: "alert", label: "Alerts", hint: "Half a second to 1.5 s: pops, chimes, beeps", labelId: "zaicode.soundKind.alert.label", hintId: "zaicode.soundKind.alert.hint" },
  { id: "jingle", label: "Jingles", hint: "1.5 to 5 s: short melodies and stings", labelId: "zaicode.soundKind.jingle.label", hintId: "zaicode.soundKind.jingle.hint" },
  { id: "long", label: "Long", hint: "5 to 15 s: fanfares, themes, music", labelId: "zaicode.soundKind.long.label", hintId: "zaicode.soundKind.long.hint" },
  { id: "ambience", label: "Ambience", hint: "Loops and anything over 15 s: background layers", labelId: "zaicode.soundKind.ambience.label", hintId: "zaicode.soundKind.ambience.hint" },
  { id: "voice", label: "Voice", hint: "Spoken lines (HEV / VOX / G-Man)", labelId: "zaicode.soundKind.voice.label", hintId: "zaicode.soundKind.voice.hint" },
];

const AMBIENCE_NAME = /(^|\/)(loop|computalk|cicada|rain)/i;

/** Kind of one library file from its path and length in seconds. */
export function categorizeZaicodeSound(relativePath: string, seconds: number): ZaicodeSoundKind {
  if (/^_vault\/(fvox|vox|gman)\//i.test(relativePath)) return "voice";
  if (seconds > 15 || AMBIENCE_NAME.test(relativePath)) return "ambience";
  if (seconds < 0) return "alert";
  if (seconds < 0.5) return "click";
  if (seconds < 1.5) return "alert";
  if (seconds < 5) return "jingle";
  return "long";
}

/** "0.4s", "6s", "1:12". */
export function formatZaicodeSoundLength(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "?";
  if (seconds < 1) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export interface ZaicodeSoundEntry {
  /** Stored sound id, `fastprompter:<relative path>` or `customization:<path>`. */
  id: string;
  /** File name without folders or extension. */
  name: string;
  /** Folder inside the library ("" for the root). */
  folder: string;
  seconds: number;
  kind: ZaicodeSoundKind;
  /**
   * Which layer answers this id right now (T-416): the operator's own file or
   * the packaged fallback. Shown only as a label; picking a row never changes
   * the stored id.
   */
  source?: "personal" | "bundled";
}

const lengths = manifest as Record<string, number>;

/** The packaged fallback entries, built once: the folder they describe cannot change while the app runs. */
let bundled: readonly ZaicodeSoundEntry[] | null = null;
let bundledByKey: ReadonlyMap<string, ZaicodeSoundEntry> = new Map();

function listBundledSoundCatalog(): readonly ZaicodeSoundEntry[] {
  if (!bundled) {
    bundled = Object.entries(lengths)
      // The vault keeps a duplicate of the cs_style pack; the root copy is the one to pick.
      .filter(([path]) => !path.startsWith("_vault/cs_style/"))
      .map(([path, seconds]) => {
        const slash = path.lastIndexOf("/");
        const file = path.slice(slash + 1);
        return {
          id: `fastprompter:${path}`,
          name: file.replace(/(\.wav)?\.(wav|mp3|ogg)$/i, ""),
          folder: slash < 0 ? "" : path.slice(0, slash),
          seconds,
          kind: categorizeZaicodeSound(path, seconds),
          source: "bundled" as const,
        };
      });
    // A stored id may spell the file differently than the manifest (`fastprompter:NEWDAY.wav` for
    // `newday.wav`); on the file systems this app runs on that is the same file, so the lookup is keyed on
    // the case-folded path and the manifest's own spelling stays the one the picker shows.
    bundledByKey = new Map(bundled.map((entry) => [zaicodeSoundPathKey(entry.id.slice("fastprompter:".length)), entry]));
  }
  return bundled;
}

/**
 * The operator's own files, published here by zaicodeCustomSounds.ts (T-416).
 *
 * A legacy `fastprompter:<path>` id whose path is in `personalByPath` plays that file, so the picker shows one
 * row for it -- the personal file, under the legacy id the settings already store -- instead of a bundled row
 * plus a second `customization:` row for the same file.
 */
let personalByPath: ReadonlyMap<string, ZaicodeSoundEntry> = new Map();

export function setZaicodePersonalSoundEntries(entries: readonly ZaicodeSoundEntry[]): void {
  const next = new Map<string, ZaicodeSoundEntry>();
  for (const entry of entries) {
    const key = zaicodeSoundPathKey(entry.id.slice("customization:".length));
    const known = next.get(key);
    // Two personal paths that differ only by case: prefer the shallower, then the lexically first.
    if (known === undefined || entry.folder.split("/").length < known.folder.split("/").length) next.set(key, entry);
  }
  const changed =
    next.size !== personalByPath.size ||
    [...next].some(([key, entry]) => personalByPath.get(key)?.id !== entry.id);
  if (!changed) return;
  personalByPath = next;
  catalog = null;
}

/** The personal file standing in for a legacy id, or null. */
export function zaicodePersonalSoundEntryFor(id: string): ZaicodeSoundEntry | null {
  const path = zaicodeLegacySoundPath(id);
  return path === null ? null : (personalByPath.get(zaicodeSoundPathKey(path)) ?? null);
}

let catalog: ZaicodeSoundEntry[] | null = null;
/** Personal ids the library already shows through a bundled row, so the picker does not list them twice. */
let shadowedPersonal: ReadonlySet<string> = new Set();

/**
 * The picker's library. One row per file: a bundled path the operator also keeps in their folder becomes one
 * "Personal" row under its legacy id, so the row already selected in their settings is the one they see.
 */
export function listZaicodeSoundCatalog(): readonly ZaicodeSoundEntry[] {
  if (catalog) return catalog;
  const shadowed = new Set<string>();
  const rows = listBundledSoundCatalog().map((entry): ZaicodeSoundEntry => {
    const personal = personalByPath.get(zaicodeSoundPathKey(entry.id.slice("fastprompter:".length)));
    if (!personal) return entry;
    shadowed.add(personal.id);
    return { ...personal, id: entry.id, source: "personal" };
  });
  shadowedPersonal = shadowed;
  catalog = rows.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
  return catalog;
}

/** A personal file the library already shows as a bundled row's personal version. */
export function isZaicodeShadowedPersonalId(id: string): boolean {
  ensureCatalog();
  return shadowedPersonal.has(id);
}

/**
 * Every file the app can play, one row each: the packaged set and the operator's folder, the personal
 * version of a packaged path taking that path's row. Pickers that list the whole library (ambience) read
 * this, so their list and their playback agree on what "the file" is.
 */
export function listZaicodeAllSoundEntries(): readonly ZaicodeSoundEntry[] {
  const bundledRows = listZaicodeSoundCatalog();
  const shown = new Set(bundledRows.map((entry) => entry.id));
  const own = [...personalByPath.values()].filter((entry) => !shown.has(entry.id) && !shadowedPersonal.has(entry.id));
  return [...bundledRows, ...own.map((entry) => ({ ...entry, source: "personal" as const }))].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
  );
}

function ensureCatalog(): void {
  if (!catalog) listZaicodeSoundCatalog();
}

/**
 * Entries that come and go while the app runs: the files of the customization folder (zaicodeCustomSounds.ts
 * owns them and publishes here). Kept apart from the bundled catalog, which never changes after start.
 */
let extraEntries: ReadonlyMap<string, ZaicodeSoundEntry> = new Map();

export function setZaicodeExtraSoundEntries(entries: readonly ZaicodeSoundEntry[]): void {
  extraEntries = new Map(entries.map((entry) => [entry.id, entry]));
}

/** Whether `id` names a file of the customization folder (`customization:<path>`). */
export function isZaicodeCustomizationSoundId(id: string): boolean {
  return id.startsWith("customization:");
}

/**
 * The entry for a stored id, whatever its casing. A legacy id answered by the operator's own file gets that
 * file's length and kind under the stored id, so a row never says "missing" while the personal copy plays.
 */
export function zaicodeSoundEntry(id: string): ZaicodeSoundEntry | undefined {
  const exact = extraEntries.get(id);
  if (exact) return exact;
  const personal = zaicodePersonalSoundEntryFor(id);
  if (personal) return { ...personal, id, source: "personal" };
  const path = zaicodeLegacySoundPath(id);
  if (path !== null) return bundledByKey.get(zaicodeSoundPathKey(path));
  return listZaicodeSoundCatalog().find((entry) => zaicodeSameSoundId(entry.id, id));
}

/** Human label of any stored sound id. */
export function zaicodeSoundDisplayName(id: string): string {
  if (id === "default") return "notification pop";
  if (id.startsWith("custom:")) return "own file";
  const entry = zaicodeSoundEntry(id);
  if (entry) return entry.folder ? `${entry.name} · ${entry.folder.replace(/^_vault\//, "")}` : entry.name;
  // A file that was in the customization folder and is gone: say so instead of showing the raw id.
  if (isZaicodeCustomizationSoundId(id)) return `${id.slice(id.lastIndexOf("/") + 1).replace(/^customization:/, "")} (missing)`;
  return id.replace(/^fastprompter:/, "");
}
