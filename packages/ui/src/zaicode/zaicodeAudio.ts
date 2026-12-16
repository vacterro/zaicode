/* eslint-disable max-lines -- ZAICODE audio store owns problip counters, ambience playback and their settings in one module so each has a single owner. */
import {
  adoptProblipStorageEvent,
  claimProblipLead,
  createZaicodeProblipScheduler,
  PROBLIP_LAST_CUE_KEY,
  PROBLIP_LAUNCH_KEY,
  PROBLIP_SWITCH_KEY,
  problipRunningAtWindowStart,
  problipSwitchValue,
} from "./zaicodeProblipScheduler.js";
import { LAUNCH_MARKS_QUERY_KEY, parseLaunchMarks } from "@zcode/shared";
import { notifyZaicode } from "./zaicodeNotifications.js";
import { useSyncExternalStore } from "react";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import { listZaicodeAllSoundEntries, zaicodeSoundDisplayName } from "./zaicodeSoundCatalog.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";
import { getTaskNotificationSoundUrl } from "@/lib/taskNotificationSound.js";
import { isZaicodeCustomSoundPending, requestZaicodeCustomSoundUrl, personalOverrideIdFor, resolveZaicodeCustomSoundUrl, subscribeZaicodeCustomSounds } from "./zaicodeCustomSounds.js";
import { zaicodeActiveText } from "../i18n/activeText.js";

/**
 * ZAICODE audio, ported from FastPrompter:
 *
 * AMBIENCE — one looping background layer that fades in when work starts
 * (at least one session running) and fades out when everything is idle.
 * Default: panel_open.wav at volume 0.03. Sound, volume and fades are settings.
 *
 * PROBLIP — a courtesy metronome: one short blip at the chosen interval
 * (random 4-7 s, fixed 5/10/15/20/30 s, pulse 5 s / 10-20 s, or a manual
 * range) from a pool of six sounds. "Skip while busy" never talks over other
 * audio. Start / Stop / Test, counters per day / week / month / total.
 *
 * Settings are renderer-local (localStorage) and apply live.
 */

// ---------------------------------------------------------------------------
// Sound catalog
// ---------------------------------------------------------------------------

const problipFiles = import.meta.glob("../assets/fastprompter-sounds/problip/*.wav", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

function problipUrl(file: string): string | null {
  const entry = Object.entries(problipFiles).find(([path]) => path.toLowerCase().endsWith(`/${file.toLowerCase()}`));
  return entry?.[1] ?? null;
}

/** The Problip cue's file: the operator's own copy of the same path answers first (T-416), the pack after it. */
async function problipSoundUrl(file: string): Promise<string | null> {
  const personal = personalOverrideIdFor(`fastprompter:problip/${file}`);
  if (personal !== null) {
    const url = await resolveZaicodeCustomSoundUrl(personal);
    if (url) return url;
  }
  return problipUrl(file);
}

export const PROBLIP_SOUNDS = [
  { id: "sound_original", labelId: "zaicode.audio.problipSound.sound_original", file: "blip01.wav" },
  { id: "sound_glass", labelId: "zaicode.audio.problipSound.sound_glass", file: "blip_glass.wav" },
  { id: "sound_wood", labelId: "zaicode.audio.problipSound.sound_wood", file: "blip_wood.wav" },
  { id: "sound_soft_bell", labelId: "zaicode.audio.problipSound.sound_soft_bell", file: "blip_soft_bell.wav" },
  { id: "sound_bonk", labelId: "zaicode.audio.problipSound.sound_bonk", file: "blip_bonk.wav" },
  { id: "sound_space", labelId: "zaicode.audio.problipSound.sound_space", file: "blip_space.wav" },
] as const;

export type ProblipIntervalMode =
  | "RANDOM_4_7"
  | "FIXED_5S"
  | "FIXED_10S"
  | "FIXED_15S"
  | "FIXED_20S"
  | "FIXED_30S"
  | "PULSE"
  | "MANUAL";

export const PROBLIP_INTERVALS: readonly { id: ProblipIntervalMode; labelId: string }[] = [
  { id: "RANDOM_4_7", labelId: "zaicode.audio.problipInterval.RANDOM_4_7" },
  { id: "FIXED_5S", labelId: "zaicode.audio.problipInterval.FIXED_5S" },
  { id: "FIXED_10S", labelId: "zaicode.audio.problipInterval.FIXED_10S" },
  { id: "FIXED_15S", labelId: "zaicode.audio.problipInterval.FIXED_15S" },
  { id: "FIXED_20S", labelId: "zaicode.audio.problipInterval.FIXED_20S" },
  { id: "FIXED_30S", labelId: "zaicode.audio.problipInterval.FIXED_30S" },
  { id: "PULSE", labelId: "zaicode.audio.problipInterval.PULSE" },
  { id: "MANUAL", labelId: "zaicode.audio.problipInterval.MANUAL" },
];

/**
 * Ambience candidates: the whole library -- the packaged fallback pack and the operator's own folder -- one
 * row per file, with the layer that answers it (T-416). `current` is listed even when its file is gone, so the
 * panel can show what is selected and say it is missing instead of silently dropping the row.
 */
export function listAmbienceSounds(current?: string): readonly { id: string; label: string; source?: "personal" | "bundled" }[] {
  const rows = listZaicodeAllSoundEntries().map((entry) => ({
    id: entry.id,
    label: entry.folder ? `${entry.name} · ${entry.folder.replace(/^_vault\//, "")}` : entry.name,
    ...(entry.source ? { source: entry.source } : {}),
  }));
  if (current && !rows.some((row) => row.id === current)) {
    rows.push({ id: current, label: zaicodeSoundDisplayName(current) });
  }
  return rows;
}

const ambienceFiles = import.meta.glob("../assets/fastprompter-sounds/**/*.{wav,mp3,ogg}", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

function ambienceUrl(id: string): string | null {
  // A file of the customization folder is read through main; the layer starts when the read lands.
  if (id.startsWith("customization:")) return requestZaicodeCustomSoundUrl(id, reconcileAmbience);
  // The operator's own file answers a legacy id first (T-416); if it is still loading wait for it,
  // otherwise fall back to the bundled sound so a failed personal read never silences ambience.
  const personal = personalOverrideIdFor(id);
  if (personal !== null) {
    const custom = requestZaicodeCustomSoundUrl(personal, reconcileAmbience);
    if (custom || isZaicodeCustomSoundPending(personal)) return custom;
  }
  const rel = id.replace(/^fastprompter:/, "");
  const entry = Object.entries(ambienceFiles).find(([path]) =>
    path.toLowerCase().endsWith(`/fastprompter-sounds/${rel.toLowerCase()}`),
  );
  if (entry?.[1]) return entry[1];
  return getTaskNotificationSoundUrl(id) ?? null;
}

/** The layer's file is being read (the operator's own): not missing, just not ready yet. */
function ambiencePending(id: string): boolean {
  const personal = id.startsWith("customization:") ? id : personalOverrideIdFor(id);
  return personal !== null && isZaicodeCustomSoundPending(personal);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface ZaicodeAmbienceSettings {
  enabled: boolean;
  sound: string;
  /** 0..1 linear gain. */
  volume: number;
  fadeInMs: number;
  fadeOutMs: number;
}

export interface ZaicodeProblipSettings {
  running: boolean;
  runOnLaunch: boolean;
  interval: ProblipIntervalMode;
  manualFrom: number;
  manualTo: number;
  sounds: string[];
  /** 0..100 percent. */
  volume: number;
  skipWhileBusy: boolean;
  showCounter: boolean;
}

export interface ZaicodeAudioSettings {
  ambience: ZaicodeAmbienceSettings;
  problip: ZaicodeProblipSettings;
  /** yyyy-mm-dd -> blips played that day. */
  problipDays: Record<string, number>;
}

const STORAGE_KEY = "zaicode-audio-v1";
const CHANGE_EVENT = "zaicode-audio-changed";

const DEFAULT_SETTINGS: ZaicodeAudioSettings = {
  ambience: {
    enabled: true,
    sound: "fastprompter:panel_open.wav",
    volume: 0.03,
    fadeInMs: 1500,
    fadeOutMs: 2500,
  },
  problip: {
    running: false,
    runOnLaunch: false,
    interval: "RANDOM_4_7",
    manualFrom: 4,
    manualTo: 7,
    sounds: ["sound_original"],
    volume: 5,
    skipWhileBusy: true,
    showCounter: true,
  },
  problipDays: {},
};

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function normalize(raw: Partial<ZaicodeAudioSettings> | null): ZaicodeAudioSettings {
  const a = { ...DEFAULT_SETTINGS.ambience, ...raw?.ambience };
  const p = { ...DEFAULT_SETTINGS.problip, ...raw?.problip };
  const from = Math.round(clamp(p.manualFrom, 1, 3600, 4));
  const to = Math.round(clamp(p.manualTo, 1, 3600, 7));
  const sounds = Array.isArray(p.sounds)
    ? p.sounds.filter((id): id is string => PROBLIP_SOUNDS.some((sound) => sound.id === id))
    : [];
  const days: Record<string, number> = {};
  for (const [day, count] of Object.entries(raw?.problipDays ?? {})) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && typeof count === "number" && count > 0) days[day] = count;
  }
  return {
    ambience: {
      enabled: a.enabled !== false,
      sound: typeof a.sound === "string" && a.sound ? a.sound : DEFAULT_SETTINGS.ambience.sound,
      volume: clamp(a.volume, 0, 1, DEFAULT_SETTINGS.ambience.volume),
      fadeInMs: Math.round(clamp(a.fadeInMs, 0, 10_000, 1500)),
      fadeOutMs: Math.round(clamp(a.fadeOutMs, 0, 10_000, 2500)),
    },
    problip: {
      running: p.running === true,
      runOnLaunch: p.runOnLaunch === true,
      interval: PROBLIP_INTERVALS.some((option) => option.id === p.interval)
        ? p.interval
        : "RANDOM_4_7",
      manualFrom: Math.min(from, to),
      manualTo: Math.max(from, to),
      sounds: sounds.length > 0 ? sounds : ["sound_original"],
      volume: Math.round(clamp(p.volume, 0, 100, 5)),
      skipWhileBusy: p.skipWhileBusy !== false,
      showCounter: p.showCounter !== false,
    },
    problipDays: days,
  };
}

function readLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The decision still applies in this window.
  }
}

/** T-860: the main process creation time every window of one launch carries in its URL. */
function currentLaunchKey(): string | null {
  try {
    const marks = parseLaunchMarks(new URLSearchParams(window.location.search).get(LAUNCH_MARKS_QUERY_KEY));
    return marks ? String(marks.createdAt) : null;
  } catch {
    return null;
  }
}

let cached: ZaicodeAudioSettings | null = null;

export function readZaicodeAudio(): ZaicodeAudioSettings {
  if (cached) return cached;
  try {
    cached = normalize(JSON.parse(readZaicodeSetting(STORAGE_KEY) ?? "null"));
    // "Run on launch" starts Problip automatically on boot (even if snapshot stripped running=false)
    // and keeps it off on boot when disabled. T-860: once per app launch; a later window takes the
    // app's current switch.
    const launchKey = currentLaunchKey();
    const start = problipRunningAtWindowStart({
      runOnLaunch: cached.problip.runOnLaunch,
      launchKey,
      storedLaunchKey: readLocal(PROBLIP_LAUNCH_KEY),
      storedSwitch: readLocal(PROBLIP_SWITCH_KEY),
    });
    if (start.claimLaunch && launchKey) {
      writeLocal(PROBLIP_LAUNCH_KEY, launchKey);
      writeLocal(PROBLIP_SWITCH_KEY, problipSwitchValue(start.running, Date.now()));
    }
    cached = { ...cached, problip: { ...cached.problip, running: start.running } };
  } catch {
    cached = normalize(null);
  }
  return cached;
}

/**
 * Reads the settings from storage again (a preset wrote them) and tells every open view. A Problip that is
 * running in this window keeps running: "run on launch" decides about a restart, not about a preset.
 */
export function reloadZaicodeAudio(): void {
  const running = cached?.problip.running ?? false;
  cached = null;
  const next = readZaicodeAudio();
  cached = next.problip.running === running ? next : { ...next, problip: { ...next.problip, running } };
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function write(next: ZaicodeAudioSettings): void {
  cached = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Settings still apply for this window.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function setZaicodeAmbience(patch: Partial<ZaicodeAmbienceSettings>): void {
  const current = readZaicodeAudio();
  write(normalize({ ...current, ambience: { ...current.ambience, ...patch } }));
}

export function setZaicodeProblip(patch: Partial<ZaicodeProblipSettings>): void {
  const current = readZaicodeAudio();
  write(normalize({ ...current, problip: { ...current.problip, ...patch } }));
  if (typeof patch.running === "boolean") {
    writeLocal(PROBLIP_SWITCH_KEY, problipSwitchValue(patch.running, Date.now()));
  }
}

function subscribe(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

export function useZaicodeAudio(): ZaicodeAudioSettings {
  return useSyncExternalStore(subscribe, readZaicodeAudio, readZaicodeAudio);
}

const readProblipRunning = () => readZaicodeAudio().problip.running;

/** T-802: the switch alone. The bars read it, and must not render again at every blip the counters record. */
export function useZaicodeProblipRunning(): boolean {
  return useSyncExternalStore(subscribe, readProblipRunning, readProblipRunning);
}

// ---------------------------------------------------------------------------
// Problip statistics
// ---------------------------------------------------------------------------

function dayKey(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function problipStats(days: Readonly<Record<string, number>>, now = new Date()) {
  const today = dayKey(now);
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  const week = dayKey(weekStart);
  const month = today.slice(0, 7);
  let total = 0;
  let weekCount = 0;
  let monthCount = 0;
  for (const [day, count] of Object.entries(days)) {
    total += count;
    if (day >= week && day <= today) weekCount += count;
    if (day.startsWith(month)) monthCount += count;
  }
  return { today: days[today] ?? 0, week: weekCount, month: monthCount, total };
}

export const PROBLIP_GOAL = 1_000_000;
export const PROBLIP_MAX_STACK = 100_000_000;

export function resetZaicodeProblipCounters(): void {
  const current = readZaicodeAudio();
  write({
    ...current,
    problipDays: {},
  });
}

function recordBlip(): void {
  const current = readZaicodeAudio();
  const key = dayKey(new Date());
  const nextCount = Math.min(PROBLIP_MAX_STACK, (current.problipDays[key] ?? 0) + 1);
  const total = Object.values(current.problipDays).reduce((sum, count) => sum + count, 0) + 1;
  if (total >= 1000 && /^[1-9]0*$/.test(String(total))) {
    playZaicodeSound("problip.goal");
    notifyZaicode("problip.goal", { header: zaicodeActiveText("zaicode.audio.problip"), title: zaicodeActiveText("zaicode.audio.problips", { total }), key: "problip-goal" });
  }
  write({
    ...current,
    problipDays: { ...current.problipDays, [key]: nextCount },
  });
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

/**
 * AMBIENCE ENGINE — one reconciler, one truth.
 *
 * Two reasons can want the layer: `working` (an agent session runs) and
 * `preview` (the operator pressed Preview). reconcileAmbience() compares what
 * should play (reason, sound, volume) with what plays and fixes the difference:
 * a new sound crossfades in right away, a volume change applies within 150 ms,
 * no reason fades out. Every change in the settings calls it, so the sound can
 * be changed while it plays and nothing ever stays "locked" on an old file.
 * The live status (playing / silent / blocked / missing) is published for the UI.
 */
export type ZaicodeAmbienceState = "off" | "silent" | "playing" | "blocked" | "missing";

export interface ZaicodeAmbienceStatus {
  state: ZaicodeAmbienceState;
  reason: "working" | "preview" | null;
  sound: string;
  volume: number;
}

let ambienceWorking = false;
let ambiencePreview = false;
let ambienceAudio: HTMLAudioElement | null = null;
let ambienceSrc = "";
let ambienceTarget = 0;
let ambienceBlocked = false;
let transientPlaying = 0;
const fadeTimers = new Map<HTMLAudioElement, number>();
const statusListeners = new Set<() => void>();
let ambienceStatus: ZaicodeAmbienceStatus = { state: "silent", reason: null, sound: "", volume: 0 };

const FADE_STEP_MS = 50;
const QUICK_FADE_MS = 150;

function publishAmbienceStatus(next: ZaicodeAmbienceStatus): void {
  const current = ambienceStatus;
  if (
    current.state === next.state &&
    current.reason === next.reason &&
    current.sound === next.sound &&
    current.volume === next.volume
  ) {
    return;
  }
  ambienceStatus = next;
  for (const listener of statusListeners) listener();
}

export function useZaicodeAmbienceStatus(): ZaicodeAmbienceStatus {
  return useSyncExternalStore(
    (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    () => ambienceStatus,
    () => ambienceStatus,
  );
}

function fadeTo(audio: HTMLAudioElement, target: number, durationMs: number, onDone?: () => void): void {
  const running = fadeTimers.get(audio);
  if (running !== undefined) window.clearInterval(running);
  const from = audio.volume;
  const steps = Math.max(1, Math.round(durationMs / FADE_STEP_MS));
  let step = 0;
  const timer = window.setInterval(() => {
    step += 1;
    audio.volume = Math.min(1, Math.max(0, from + ((target - from) * step) / steps));
    if (step >= steps) {
      window.clearInterval(timer);
      fadeTimers.delete(audio);
      onDone?.();
    }
  }, FADE_STEP_MS);
  fadeTimers.set(audio, timer);
}

function retireAmbience(audio: HTMLAudioElement, fadeMs: number): void {
  fadeTo(audio, 0, fadeMs, () => {
    audio.pause();
    audio.removeAttribute("src");
  });
}

let gestureRetryInstalled = false;
function retryOnNextGesture(): void {
  if (gestureRetryInstalled) return;
  gestureRetryInstalled = true;
  const retry = () => {
    gestureRetryInstalled = false;
    window.removeEventListener("pointerdown", retry, true);
    window.removeEventListener("keydown", retry, true);
    ambienceBlocked = false;
    reconcileAmbience();
    syncZaicodeProblip();
  };
  window.addEventListener("pointerdown", retry, true);
  window.addEventListener("keydown", retry, true);
}

/** Brings the ambience layer in line with the current reasons and settings. Idempotent. */
export function reconcileAmbience(): void {
  if (typeof Audio === "undefined") return;
  const { ambience } = readZaicodeAudio();
  const reason: ZaicodeAmbienceStatus["reason"] = ambiencePreview
    ? "preview"
    : ambienceWorking && ambience.enabled
      ? "working"
      : null;
  const url = ambienceUrl(ambience.sound);
  // The operator's own file is being read: that is "not ready yet", never "missing".
  const pending = !url && ambiencePending(ambience.sound);
  const idleState: ZaicodeAmbienceState = ambience.enabled ? "silent" : "off";

  if (!reason || !url || ambience.volume <= 0) {
    if (ambienceAudio) {
      retireAmbience(ambienceAudio, reason ? QUICK_FADE_MS : ambience.fadeOutMs);
      ambienceAudio = null;
      ambienceSrc = "";
      ambienceTarget = 0;
    }
    const missing = Boolean(reason) && !url && !pending;
    publishAmbienceStatus({
      state: missing ? "missing" : idleState,
      reason: missing ? reason : null,
      sound: ambience.sound,
      volume: ambience.volume,
    });
    return;
  }

  if (ambienceAudio && ambienceSrc !== url) {
    // 播放中换声音：旧的快速淡出、新的立即接上，不会卡在旧文件上。
    retireAmbience(ambienceAudio, QUICK_FADE_MS);
    ambienceAudio = null;
    ambienceTarget = 0;
  }
  if (!ambienceAudio) {
    const audio = new Audio(url);
    audio.loop = true;
    audio.volume = 0;
    ambienceAudio = audio;
    ambienceSrc = url;
    ambienceTarget = ambience.volume;
    void audio
      .play()
      .then(() => {
        if (ambienceAudio !== audio) return;
        ambienceBlocked = false;
        fadeTo(audio, ambienceTarget, reason === "preview" ? QUICK_FADE_MS : ambience.fadeInMs);
        reconcileAmbience();
      })
      .catch(() => {
        // Autoplay before the first user gesture is refused: say so, retry on the next click/key.
        if (ambienceAudio !== audio) return;
        ambienceAudio = null;
        ambienceSrc = "";
        ambienceBlocked = true;
        retryOnNextGesture();
        reconcileAmbience();
      });
  } else if (ambienceTarget !== ambience.volume) {
    ambienceTarget = ambience.volume;
    fadeTo(ambienceAudio, ambience.volume, QUICK_FADE_MS);
  }
  publishAmbienceStatus({
    state: ambienceBlocked && !ambienceAudio ? "blocked" : ambienceAudio && !ambienceAudio.paused ? "playing" : "silent",
    reason,
    sound: ambience.sound,
    volume: ambience.volume,
  });
}

/** Agents started / stopped working (driven by the sidebar's running-session list). */
export function setZaicodeAmbienceWorking(working: boolean): void {
  if (ambienceWorking === working) return;
  ambienceWorking = working;
  reconcileAmbience();
}

/** Operator preview: plays the selected sound until stopped, regardless of work. */
export function setZaicodeAmbiencePreview(on: boolean): void {
  if (ambiencePreview === on) return;
  ambiencePreview = on;
  reconcileAmbience();
}

export function isZaicodeAmbiencePreviewing(): boolean {
  return ambiencePreview;
}

/** Backwards-compatible entry used by older callers: same as setZaicodeAmbienceWorking. */
export function setZaicodeAmbienceActive(active: boolean): void {
  setZaicodeAmbienceWorking(active);
}

// Settings changes (sound, volume, enabled, problip) apply immediately, even mid-playback
// and even when the sidebar is collapsed.
if (typeof window !== "undefined") {
  window.addEventListener(CHANGE_EVENT, () => {
    reconcileAmbience();
    syncZaicodeProblip();
  });
  // T-856: another window wrote storage. Its settings and counters are adopted;
  // the Problip switch comes only from the switch key, which only an operator
  // toggle writes, so a stop in one window is a stop in every window and a
  // counter write can never undo it.
  window.addEventListener("storage", (event) => {
    const next = adoptProblipStorageEvent(readZaicodeAudio(), event, STORAGE_KEY, (raw) =>
      normalize(raw as Partial<ZaicodeAudioSettings> | null),
    );
    if (!next) return;
    cached = next;
    window.dispatchEvent(new Event(CHANGE_EVENT));
  });
  // A customization sound that was replaced, removed or dropped in while the layer wants it.
  subscribeZaicodeCustomSounds(() => reconcileAmbience());
}

/** Plays one Problip cue now. Returns false when skipped (busy) or unplayable. */
export async function playProblipCue(options: { test?: boolean } = {}): Promise<boolean> {
  if (typeof Audio === "undefined") return false;
  const { problip } = readZaicodeAudio();
  if (!options.test && problip.skipWhileBusy && transientPlaying > 0) return false;
  const pool = PROBLIP_SOUNDS.filter((sound) => problip.sounds.includes(sound.id));
  const choice = pool[Math.floor(Math.random() * pool.length)] ?? PROBLIP_SOUNDS[0];
  const url = await problipSoundUrl(choice.file);
  if (!url) return false;
  const audio = new Audio(url);
  audio.volume = problip.volume / 100;
  transientPlaying += 1;
  let released = false;
  let safetyTimer: number | null = null;
  const release = () => {
    if (released) return;
    released = true;
    if (safetyTimer !== null) {
      window.clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    transientPlaying = Math.max(0, transientPlaying - 1);
  };
  safetyTimer = window.setTimeout(release, 15_000);
  audio.addEventListener("ended", release, { once: true });
  audio.addEventListener("error", release, { once: true });
  try {
    await audio.play();
  } catch {
    release();
    retryOnNextGesture();
    return false;
  }
  if (!options.test) recordBlip();
  return true;
}

export { nextProblipDelayMs } from "./zaicodeProblipScheduler.js";

const problipScheduler = createZaicodeProblipScheduler({
  read: () => readZaicodeAudio().problip,
  playCue: () => playProblipCue(),
  setTimer: (callback, ms) => window.setTimeout(callback, ms),
  clearTimer: (timer) => window.clearTimeout(timer),
  claimLead: () => claimProblipLead(typeof navigator === "undefined" ? undefined : navigator.locks),
  lastCueAt: () => {
    const at = Number(readLocal(PROBLIP_LAST_CUE_KEY));
    return Number.isFinite(at) && at > 0 ? at : null;
  },
  recordCue: (at) => writeLocal(PROBLIP_LAST_CUE_KEY, String(at)),
});

export function syncZaicodeProblip(): void {
  problipScheduler.sync();
}

/** Silences everything at once: ambience (work + preview) and Problip. */
export function stopAllZaicodeAudio(): void {
  setZaicodeProblip({ running: false });
  syncZaicodeProblip();
  ambiencePreview = false;
  if (ambienceAudio) {
    retireAmbience(ambienceAudio, QUICK_FADE_MS);
    ambienceAudio = null;
    ambienceSrc = "";
  }
  ambienceTarget = 0;
  // Work keeps wanting the layer; STOP ALL silences it until work restarts.
  ambienceWorking = false;
  publishAmbienceStatus({ ...ambienceStatus, state: "silent", reason: null });
}
