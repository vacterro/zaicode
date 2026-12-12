import { useSyncExternalStore } from "react";

/**
 * ONE shared, visibility-aware 1-second clock for every live display.
 *
 * SRC-556 / T-741 built it for the event timeline. SRC-610:R001 (performance
 * audit H1) found 15+ other components still running their own
 * `setInterval(() => setNow(Date.now()), 1000)`, none of them paused while the
 * window was hidden, and a main renderer thread that never went idle. They all
 * subscribe here now: one interval for the whole window, none while it is
 * hidden or nothing is live, and an immediate tick when it becomes visible.
 */

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let now = 0;
const readClock = () => now;
const noClock = () => 0;
const idleSubscribe = () => () => {};

export function readZaicodeSecondClock(): number {
  return now;
}

export function getZaicodeSecondClockListenerCount(): number {
  return listeners.size;
}

/** Whether the shared interval is running (false while hidden or with no listener). */
export function isZaicodeSecondClockRunning(): boolean {
  return timer !== undefined;
}

export function tickZaicodeSecondClock(at: number = Date.now()): void {
  now = at;
  for (const listener of listeners) listener();
}

function isHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function syncClock() {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
  if (listeners.size === 0 || isHidden()) return;
  tickZaicodeSecondClock();
  timer = setInterval(tickZaicodeSecondClock, 1_000);
}

export function subscribeZaicodeSecondClock(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", syncClock);
    syncClock();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", syncClock);
      syncClock();
    }
  };
}

/** The raw shared reading while `live`, 0 otherwise. The event timeline's contract (T-741). */
export function useZaicodeSharedClock(live: boolean): number {
  return useSyncExternalStore(
    live ? subscribeZaicodeSecondClock : idleSubscribe,
    live ? readClock : noClock,
    noClock,
  );
}

/**
 * Wall-clock `now` for a component that shows a live duration: re-renders once
 * per shared tick while `live`, never while the window is hidden. Before the
 * first tick after mounting (or after a long idle, when the last reading is
 * old) and while not live it reads the wall clock, exactly like the
 * `useState(() => Date.now())` it replaces.
 */
export function useZaicodeSecondNow(live: boolean): number {
  const shared = useZaicodeSharedClock(live);
  const wall = Date.now();
  return live && shared > 0 && wall - shared < 2_000 ? shared : wall;
}
