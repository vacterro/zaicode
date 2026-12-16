import type { ZaicodeProblipSettings } from "./zaicodeAudio.js";

function randomBetween(min: number, max: number): number {
  return Math.round(min + Math.random() * (max - min));
}

/** Next wait for the configured interval. `pulseShort` alternates in PULSE mode. */
export function nextProblipDelayMs(settings: ZaicodeProblipSettings, pulseShort: boolean): number {
  switch (settings.interval) {
    case "FIXED_5S":
      return 5_000;
    case "FIXED_10S":
      return 10_000;
    case "FIXED_15S":
      return 15_000;
    case "FIXED_20S":
      return 20_000;
    case "FIXED_30S":
      return 30_000;
    case "PULSE":
      return pulseShort ? 5_000 : randomBetween(10_000, 20_000);
    case "MANUAL":
      return randomBetween(settings.manualFrom * 1000, settings.manualTo * 1000);
    default:
      return randomBetween(4_000, 7_000);
  }
}

export interface ZaicodeProblipSchedulerDeps {
  read: () => ZaicodeProblipSettings;
  /** Plays one cue. It may change the settings (the day counter) and so call `sync` while it runs. */
  playCue: () => Promise<unknown>;
  setTimer: (callback: () => void, ms: number) => number;
  clearTimer: (timer: number) => void;
  /**
   * T-856: the app-wide owner of the chain. Every main window loads its own
   * copy of this module, so without an owner two windows meant two chains
   * blipping over each other. `ready` settles true once this window owns the
   * chain; `release` gives it up (stop, schedule change). Absent: this window
   * owns its chain alone, as before.
   */
  claimLead?: () => ZaicodeProblipLeadClaim;
  /**
   * T-866: when the last cue played, as the app recorded it (a reload starts a
   * new scheduler). A chain that starts again keeps the gap since that cue.
   */
  lastCueAt?: () => number | null;
  /** T-866: records the time of each cue for `lastCueAt`. */
  recordCue?: (at: number) => void;
  now?: () => number;
}

export interface ZaicodeProblipLeadClaim {
  ready: Promise<boolean>;
  release: () => void;
}

export interface ZaicodeProblipScheduler {
  sync: () => void;
}

/**
 * The single Problip scheduler: one single-shot timer re-armed after every
 * cue, never catching up on missed intervals. Driven by `running`.
 *
 * T-849: a chain is alive from its first timer until its last cue ends, so
 * "no timer pending" is not "no chain". Playing a cue writes the day counter,
 * and the change event it sends reached `sync` mid-cue: that started a second
 * chain, one more per blip. The chain is tracked as live, and every stop or
 * schedule change starts a new generation, so a cue from an older chain that
 * finishes later cannot re-arm.
 */
export function createZaicodeProblipScheduler(deps: ZaicodeProblipSchedulerDeps): ZaicodeProblipScheduler {
  let timer: number | null = null;
  let chainLive = false;
  let generation = 0;
  let pulseShort = true;
  let scheduleKey = "";
  let lead: ZaicodeProblipLeadClaim | null = null;
  let lastCueMs: number | null = null;
  const now = deps.now ?? (() => Date.now());

  /**
   * T-866: the first cue of a chain comes 500 ms after the start, unless a cue
   * played less than one gap ago (a reload, a schedule change, a hand-over):
   * then it waits out that gap. A recorded time in the future is ignored.
   */
  function initialDelayMs(gapMs: number): number {
    const at = now();
    const recorded = deps.lastCueAt?.() ?? null;
    const candidates = [lastCueMs, recorded].filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value) && value <= at,
    );
    if (candidates.length === 0) return 500;
    return Math.min(Math.max(500, Math.max(...candidates) + gapMs - at), gapMs);
  }

  function releaseLead(): void {
    const held = lead;
    lead = null;
    held?.release();
  }

  function arm(initial: boolean, chain: number): void {
    if (chain !== generation) return;
    const problip = deps.read();
    if (!problip.running) {
      chainLive = false;
      releaseLead();
      return;
    }
    const delay = initial
      ? initialDelayMs(nextProblipDelayMs(problip, pulseShort))
      : nextProblipDelayMs(problip, pulseShort);
    if (!initial && problip.interval === "PULSE") pulseShort = !pulseShort;
    timer = deps.setTimer(() => {
      timer = null;
      if (chain !== generation) return;
      // T-856: a stop can land between arming and firing (a hand-over from a
      // window that just stopped): the switch is read again before the cue.
      if (!deps.read().running) {
        chainLive = false;
        releaseLead();
        return;
      }
      lastCueMs = now();
      deps.recordCue?.(lastCueMs);
      void deps.playCue().finally(() => arm(false, chain));
    }, delay);
  }

  function endChain(): void {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    chainLive = false;
    generation += 1;
    releaseLead();
  }

  function sync(): void {
    const problip = deps.read();
    const nextKey = `${problip.interval}:${problip.manualFrom}:${problip.manualTo}`;
    if (!problip.running) {
      if (chainLive) endChain();
      scheduleKey = "";
      return;
    }
    if (chainLive && scheduleKey !== nextKey) endChain();
    if (chainLive) return;
    scheduleKey = nextKey;
    pulseShort = true;
    chainLive = true;
    const chain = generation;
    if (!deps.claimLead) {
      arm(true, chain);
      return;
    }
    const claim = deps.claimLead();
    lead = claim;
    void claim.ready.then(
      (owned) => {
        // A stop or schedule change while waiting already released the claim.
        if (chain !== generation || !owned) return;
        arm(true, chain);
      },
      () => {
        if (chain === generation) arm(true, chain);
      },
    );
  }

  return { sync };
}

/**
 * T-856: one Problip chain for the whole app. Each main window runs its own
 * renderer, so the chain is held under a Web Lock every window shares; the
 * others wait and take over only when the owner stops or its window closes.
 * A renderer without the Locks API keeps the earlier per-window chain.
 */
const PROBLIP_LEAD_LOCK = "zaicode-problip-chain";

export function claimProblipLead(
  locks: Pick<LockManager, "request"> | undefined,
): ZaicodeProblipLeadClaim {
  if (!locks || typeof locks.request !== "function") {
    return { ready: Promise.resolve(true), release: () => {} };
  }
  let released = false;
  let letGo: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const ready = new Promise<boolean>((resolve) => {
    locks
      .request(PROBLIP_LEAD_LOCK, async () => {
        if (released) return;
        resolve(true);
        await held;
      })
      .catch(() => resolve(true));
  });
  return {
    ready,
    release: () => {
      released = true;
      letGo();
    },
  };
}

/**
 * T-856: the Problip switch, kept under its own key. Only the operator's own
 * toggle (and Stop all sounds) writes it. The settings key also changes at
 * every blip (the day counter), so adopting `running` from it let a counter
 * write from a window that had not yet seen a stop turn the stop back off.
 */
export const PROBLIP_SWITCH_KEY = "zaicode-problip-switch";

export function problipSwitchValue(running: boolean, nowMs: number): string {
  // The time makes every toggle a change: an equal value fires no storage event.
  return JSON.stringify({ running, at: nowMs });
}

/**
 * What a window adopts when ANOTHER window wrote storage. The settings key
 * brings everything except the switch; the switch key brings only `running`.
 * Undefined: nothing to adopt.
 */
export function adoptProblipStorageEvent<T extends { problip: { running: boolean } }>(
  current: T,
  event: { key: string | null; newValue: string | null },
  settingsKey: string,
  normalize: (raw: unknown) => T,
): T | undefined {
  if (event.newValue === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.newValue);
  } catch {
    return undefined;
  }
  if (event.key === settingsKey) {
    const next = normalize(parsed);
    return { ...next, problip: { ...next.problip, running: current.problip.running } };
  }
  if (event.key === PROBLIP_SWITCH_KEY) {
    const running = (parsed as { running?: unknown } | null)?.running;
    if (typeof running !== "boolean" || running === current.problip.running) return undefined;
    return { ...current, problip: { ...current.problip, running } };
  }
  return undefined;
}

/** T-866: when the last cue played, kept across a renderer reload. */
export const PROBLIP_LAST_CUE_KEY = "zaicode-problip-last-cue";

/** T-860: which app launch last decided the switch (the main process creation time). */
export const PROBLIP_LAUNCH_KEY = "zaicode-problip-launch";

/**
 * T-860: "Run on launch" decides once per app launch, not once per window.
 * The first window of a launch applies it and records the launch; a window
 * opened later in the same launch (or a reload) takes the app's current switch,
 * so opening a window after a stop does not start Problip again.
 */
export function problipRunningAtWindowStart(input: {
  runOnLaunch: boolean;
  launchKey: string | null;
  storedLaunchKey: string | null;
  storedSwitch: string | null;
}): { running: boolean; claimLaunch: boolean } {
  if (!input.launchKey) return { running: input.runOnLaunch, claimLaunch: false };
  if (input.storedLaunchKey !== input.launchKey) {
    return { running: input.runOnLaunch, claimLaunch: true };
  }
  try {
    const running = (JSON.parse(input.storedSwitch ?? "null") as { running?: unknown } | null)
      ?.running;
    if (typeof running === "boolean") return { running, claimLaunch: false };
  } catch {
    // An unreadable switch falls back to the launch setting.
  }
  return { running: input.runOnLaunch, claimLaunch: false };
}
