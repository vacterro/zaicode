import { useEffect, useRef, useState } from "react";
import { subscribeZaicodeSecondClock } from "./zaicodeSecondClock.js";

/**
 * Change-gated 1-second tick (T-67, SRC-049): the timer still fires every
 * second, but `now` only advances when the display's own bucket changed — a
 * minute-granularity clock renders once a minute instead of 60 times.
 * React bails out on the identical value, so renders are what we cut, not
 * timer accuracy: any change lands on the next 1-second tick as before.
 */

export const ZAICODE_NOW_STEP_SECOND_MS = 1_000;
export const ZAICODE_NOW_STEP_MINUTE_MS = 60_000;
/** `formatZaicodeRemaining` starts showing seconds below this (59m59s). */
export const ZAICODE_SECOND_GRANULARITY_MS = 3_600_000;

/**
 * Pure: the step a display needs. `showSeconds` forces seconds; otherwise a
 * countdown under an hour does, because formatZaicodeRemaining shows seconds
 * from 59m59s down.
 */
export function zaicodeNowStepMs(
  input: { showSeconds: boolean; secondTargets: readonly number[] },
  now: number,
): number {
  if (input.showSeconds) return ZAICODE_NOW_STEP_SECOND_MS;
  for (const target of input.secondTargets) {
    if (target - now < ZAICODE_SECOND_GRANULARITY_MS) return ZAICODE_NOW_STEP_SECOND_MS;
  }
  return ZAICODE_NOW_STEP_MINUTE_MS;
}

/** Pure: did the display bucket move between two reads? */
export function zaicodeNowBucketChanged(
  previousNow: number,
  nextNow: number,
  stepMs: number,
  originMs = 0,
): boolean {
  return (
    Math.trunc((previousNow - originMs) / stepMs) !== Math.trunc((nextNow - originMs) / stepMs)
  );
}

/**
 * `now` that only changes when its display bucket changes. `getStepMs` runs on
 * every tick with the freshest clock reading; keep it cheap and read live state
 * through store getters, never stale closures.
 */
const wallClockNow = () => Date.now();
function readClock(reader: () => number | null): number | null {
  const value = reader();
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function useZaicodeGatedNow(getStepMs: (now: number) => number, originMs?: number): number;
export function useZaicodeGatedNow(getStepMs: (now: number) => number, originMs: number, reader: () => number | null): number | null;
export function useZaicodeGatedNow(
  getStepMs: (now: number) => number,
  originMs = 0,
  reader: () => number | null = wallClockNow,
): number | null {
  const [now, setNow] = useState(() => readClock(reader));
  const readerRef = useRef(reader);
  const sourceChanged = readerRef.current !== reader;
  readerRef.current = reader;
  const stepRef = useRef(getStepMs);
  stepRef.current = getStepMs;
  // 消息年龄的分钟边界属于发送时间，不能被墙上时钟的整分钟延迟近一分钟。
  const originRef = useRef(originMs);
  originRef.current = originMs;
  useEffect(() => {
    setNow(readClock(reader));
    // SRC-610:R001: every caller used to own a 1 s interval (one per sidebar
    // project row). They share the window's single clock now, which also stops
    // while the window is hidden and ticks once when it is shown again.
    return subscribeZaicodeSecondClock(() => {
      setNow((previous) => {
        const next = readClock(readerRef.current);
        if (previous === null || next === null) return next;
        const step = stepRef.current(next);
        return zaicodeNowBucketChanged(previous, next, step, originRef.current) ? next : previous;
      });
    });
  }, [reader]);
  return sourceChanged ? readClock(reader) : now;
}
