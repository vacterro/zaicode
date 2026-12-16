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

  function arm(initial: boolean, chain: number): void {
    if (chain !== generation) return;
    const problip = deps.read();
    if (!problip.running) {
      chainLive = false;
      return;
    }
    const delay = initial ? 500 : nextProblipDelayMs(problip, pulseShort);
    if (!initial && problip.interval === "PULSE") pulseShort = !pulseShort;
    timer = deps.setTimer(() => {
      timer = null;
      if (chain !== generation) return;
      void deps.playCue().finally(() => arm(false, chain));
    }, delay);
  }

  function endChain(): void {
    if (timer !== null) deps.clearTimer(timer);
    timer = null;
    chainLive = false;
    generation += 1;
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
    arm(true, generation);
  }

  return { sync };
}
