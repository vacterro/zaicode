/**
 * What the app would actually play, as bytes (T-416).
 *
 * The acceptance question is not "is the resolver wired up" but "does this build, on this machine, with the
 * operator's own settings, decode the file the operator configured". Only the running renderer can answer it:
 * the customization folder's contents, the legacy-id override map and the persisted sound table all live here.
 *
 * Gated: the caller attaches it to `window` only on an explicit launch flag, exactly like the soak snapshot, so a
 * normal session exposes nothing. Every row carries the SHA-256 of the bytes behind the URL the playback engine
 * would hand to `decodeAudioData`, which is what lets a test compare against the preserved originals.
 */
import { getZaicodeCustomSounds, personalOverrideIdFor } from "./zaicodeCustomSounds.js";
import { expandZaicodeAdpcmWav } from "./zaicodeAdpcm.js";
import { zaicodeSoundEntry } from "./zaicodeSoundCatalog.js";
import { resolveSoundUrl } from "./zaicodeSoundEvents.js";
import { readZaicodeSoundSettings, ZAICODE_SOUND_EVENTS } from "./zaicodeSoundSettingsModel.js";
import type { ZaicodeSoundResolution } from "./zaicodeSoundResolution.js";

export interface ZaicodeSoundAuditSound {
  /** The stored id, exactly as the settings spell it. */
  stored: string;
  /** Which layer answers it (the canonical precedence order). */
  layer: ZaicodeSoundResolution;
  /** The id whose bytes play: the personal file for an overridden legacy id, else the stored id. */
  playedId: string | null;
  /** The URL the engine would fetch, without its blob/file prefix (a blob URL is per-run). */
  urlKind: string;
  bytes: number;
  sha256: string | null;
  /** Seconds the same bytes decode to, through the same decoder playback uses; null when they do not decode. */
  seconds: number | null;
  error?: string;
}

export interface ZaicodeSoundAuditEvent {
  event: string;
  enabled: boolean;
  soundMode: string;
  /** The row's single sound, or the fallback in pool mode. */
  sound: string;
  /** Every id the event can reach (single plus usable pool members). */
  reachable: string[];
  /** Pool members the row carries, whatever their state. */
  pool: readonly string[];
  gainDb: number;
  normalizeDb: number;
  mode: string;
}

export interface ZaicodeSoundAudit {
  at: string;
  customization: {
    available: boolean;
    loaded: boolean;
    root: string | null;
    source: string | null;
    soundsDir: string | null;
    mine: number;
    truncated: boolean;
  };
  settings: {
    masterVolume: number;
    muted: boolean;
    whenFocused: boolean;
    overlap: string;
    overlapLimit: number;
    rows: number;
    /** SHA-256 of the raw stored table: the same value before and after proves nothing rewrote it. */
    storedSha256: string | null;
    storedBytes: number;
    /**
     * SHA-256 of the effective table, canonical JSON of every normalized row. Unlike the raw bytes this does
     * not change when Chromium rewrites its storage encoding, so it can compare two profiles or two runs.
     */
    tableSha256: string;
  };
  sounds: ZaicodeSoundAuditSound[];
  events: ZaicodeSoundAuditEvent[];
}

/** Which layer answers a stored id, asked the same way the playback engine asks it. */
function layerOf(stored: string): ZaicodeSoundResolution {
  if (stored === "default") return "default";
  if (stored.startsWith("custom:")) return "explicit-custom";
  if (stored.startsWith("customization:")) return "explicit-customization";
  if (personalOverrideIdFor(stored) !== null) return "personal-override";
  return zaicodeSoundEntry(stored)?.source === "bundled" ? "bundled-fallback" : "missing";
}

function kindOf(url: string): string {
  if (url.startsWith("blob:")) return "blob";
  if (url.startsWith("file:")) return "file";
  if (url.startsWith("data:")) return "data";
  return "other";
}

/**
 * Decodes one URL the way playback does, on the caller's context.
 *
 * One context for the whole audit is deliberate: Chromium limits how many an origin may hold at once, so a
 * fresh context per file would start refusing the later files and report a format defect that is not there.
 * A decode failure is reported rather than hidden: "the file is there but the decoder refuses it" is a
 * different defect from "the file is missing", and the acceptance must tell them apart.
 */
async function decodeSeconds(context: AudioContext, bytes: ArrayBuffer): Promise<number | null> {
  try {
    const buffer = await context.decodeAudioData(bytes.slice(0));
    return Number.isFinite(buffer.duration) ? Math.round(buffer.duration * 100) / 100 : null;
  } catch {
    // The same fallback playback applies, so the audit measures what the operator will hear rather than what
    // the platform decoder happens to accept.
    const pcm = expandZaicodeAdpcmWav(bytes);
    if (!pcm) return null;
    try {
      const buffer = await context.decodeAudioData(pcm);
      return Number.isFinite(buffer.duration) ? Math.round(buffer.duration * 100) / 100 : null;
    } catch {
      return null;
    }
  }
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const SETTINGS_KEY = "zaicode-sound-events-v1";

/**
 * The table as the app understands it, in a fixed shape: row order is the event list, and every field the
 * operator can change is written out. Storage encoding never enters it, so equal settings give equal text.
 */
function canonicalTable(settings: ReturnType<typeof readZaicodeSoundSettings>): string {
  const rows = Object.keys(settings.events)
    .sort()
    .map((id) => {
      const row = settings.events[id]!;
      return {
        id,
        enabled: row.enabled,
        sound: row.sound,
        gainDb: row.gainDb,
        normalizeDb: row.normalizeDb,
        mode: row.mode,
        soundMode: row.soundMode,
        pool: row.pool.map((entry) => ({ id: entry.id, weight: entry.weight, locked: entry.locked, missing: entry.missing })),
        when: row.when ?? null,
        throughQuiet: row.throughQuiet ?? null,
        cooldownSec: row.cooldownSec ?? null,
      };
    });
  return JSON.stringify({
    masterVolume: settings.masterVolume,
    muted: settings.muted,
    whenFocused: settings.whenFocused,
    overlap: settings.overlap,
    overlapLimit: settings.overlapLimit,
    rows,
  });
}

/**
 * Resolves every stored id the way playback does and hashes the bytes behind it. Failures are reported per row
 * (a sound that cannot be read is evidence, not a crash) so one unreadable file cannot hide the rest.
 */
export async function auditZaicodeSounds(): Promise<ZaicodeSoundAudit> {
  const settings = readZaicodeSoundSettings();
  const folder = getZaicodeCustomSounds();
  const stored = Object.keys(settings.events).length;
  const storedRaw = typeof localStorage === "undefined" ? null : localStorage.getItem(SETTINGS_KEY);

  const reachable: string[] = [];
  const events: ZaicodeSoundAuditEvent[] = ZAICODE_SOUND_EVENTS.map((def) => {
    const row = settings.events[def.id];
    const pool = row?.pool ?? [];
    const usable = pool.filter((entry) => !entry.missing).map((entry) => entry.id);
    const ids = [...new Set([row?.sound ?? "default", ...usable])];
    for (const id of ids) if (!reachable.includes(id)) reachable.push(id);
    return {
      event: def.id,
      enabled: row?.enabled === true,
      soundMode: row?.soundMode ?? "single",
      sound: row?.sound ?? "default",
      reachable: ids,
      pool: pool.map((entry) => entry.id),
      gainDb: row?.gainDb ?? 0,
      normalizeDb: row?.normalizeDb ?? 0,
      mode: row?.mode ?? "overlay",
    };
  });
  // A stored row outside the current event list (a retired event) still has a sound: keep it in the proof.
  for (const id of Object.keys(settings.events)) {
    const sound = settings.events[id]!.sound;
    if (!reachable.includes(sound)) reachable.push(sound);
  }

  const sounds: ZaicodeSoundAuditSound[] = [];
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const decoder = Ctor ? new Ctor() : null;
  for (const id of reachable) {
    const layer = layerOf(id);
    const personal = personalOverrideIdFor(id);
    const playedId = id.startsWith("customization:") ? id : (personal ?? (layer === "missing" ? null : id));
    const row: ZaicodeSoundAuditSound = { stored: id, layer, playedId, urlKind: "none", bytes: 0, sha256: null, seconds: null };
    try {
      const url = await resolveSoundUrl(id);
      if (!url) {
        row.error = "no url";
        sounds.push(row);
        continue;
      }
      row.urlKind = kindOf(url);
      const response = await fetch(url);
      if (!response.ok) {
        row.error = `fetch ${response.status}`;
        sounds.push(row);
        continue;
      }
      const bytes = await response.arrayBuffer();
      row.bytes = bytes.byteLength;
      row.sha256 = await sha256Hex(bytes);
      // The same bytes, through the same decoder playback uses: a file that hashes right but cannot decode
      // would still be a cue the operator never hears.
      row.seconds = decoder ? await decodeSeconds(decoder, bytes) : null;
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error);
    }
    sounds.push(row);
  }

  return {
    at: new Date().toISOString(),
    customization: {
      available: folder.available,
      loaded: folder.loaded,
      root: folder.info?.root ?? null,
      source: folder.info?.source ?? null,
      soundsDir: folder.info?.soundsDir ?? null,
      mine: folder.mine.length,
      truncated: folder.truncated,
    },
    settings: {
      masterVolume: settings.masterVolume,
      muted: settings.muted,
      whenFocused: settings.whenFocused,
      overlap: settings.overlap,
      overlapLimit: settings.overlapLimit,
      rows: stored,
      storedSha256: storedRaw === null ? null : await sha256Hex(new TextEncoder().encode(storedRaw).buffer as ArrayBuffer),
      storedBytes: storedRaw === null ? 0 : new TextEncoder().encode(storedRaw).byteLength,
      tableSha256: await sha256Hex(new TextEncoder().encode(canonicalTable(settings)).buffer as ArrayBuffer),
    },
    sounds,
    events,
  };
}

/** Exposed for the audit harness only; a normal session never sees it. */
export function installZaicodeSoundAuditProbe(): void {
  (window as unknown as Record<string, unknown>).__ZAICODE_SOUND_AUDIT__ = auditZaicodeSounds;
}
