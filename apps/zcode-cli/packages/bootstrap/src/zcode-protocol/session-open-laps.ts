/**
 * T-471: a slow session open could be observed (10s warning, 30s timeout event)
 * but not attributed — the only recorded span covered the whole cold resume, and
 * the cold-merge reads had no timers at all. That made "the cache is the problem"
 * an assumption rather than evidence.
 *
 * One lap timer per open names the phase that owns the time. It measures with
 * `performance.now()` (monotonic, immune to wall-clock jumps) and is reported once
 * on the existing completion/debug line, so a report of "30 seconds" becomes a
 * breakdown instead of a guess.
 */
export interface SessionOpenLaps {
  /** Close the current lap and record its duration under `name`. */
  lap(name: string): void;
  /** Accumulated per-phase milliseconds, in call order. */
  values(): Record<string, number>;
  /** Total across every lap so far. */
  total(): number;
  /**
   * Log the breakdown, but only when the open was slow enough to investigate.
   * A routine open should not add a log line per session switch.
   */
  report(
    log: { debug(message: string, fields: Record<string, unknown>): void } | undefined,
    fields: Record<string, unknown>,
  ): void;
}

/** Below this, an open is normal and its breakdown is not worth a log line. */
export const SESSION_OPEN_SLOW_MS = 1_000;

export function createSessionOpenLaps(): SessionOpenLaps {
  let lapAt = performance.now();
  const laps: Record<string, number> = {};
  const total = (): number => Object.values(laps).reduce((sum, value) => sum + value, 0);
  return {
    lap(name) {
      const now = performance.now();
      laps[name] = Math.max(0, Math.round(now - lapAt));
      lapAt = now;
    },
    values: () => laps,
    total,
    report(log, fields) {
      if (!log || total() < SESSION_OPEN_SLOW_MS) return;
      log.debug("slow session open phase timings", { ...fields, laps, module: "bootstrap.zcode_protocol" });
    },
  };
}
