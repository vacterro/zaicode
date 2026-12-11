/* oxlint-disable eslint(max-lines) -- one Host ticker owns cadence, durability and overdue recovery. */
/**
 * Host-owned autonomous sweep ticker (SRC-373 / T-522).
 *
 * The background supervisor swept every 15 s from a React `setInterval`, so a
 * hidden, minimized, occluded or reloaded window stretched or dropped the sweep
 * — and with it every autonomous retry that depended on the sweep noticing a
 * failed session. Chromium throttles renderer timers in the background; a main
 * process timer is not.
 *
 * This ticker owns the cadence. Its next deadline is durable, so a reload or a
 * Host restart resumes the cadence instead of starting a fresh wait, and an
 * overdue deadline fires immediately. The renderer only reacts to the due event;
 * it keeps its own interval solely for runtimes with no Host surface.
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface HostSweepSchedulerLogger {
  warn(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
}

export interface HostSweepSchedulerOptions {
  filePath: string;
  /** Sweep cadence; the supervisor's historical 15 s. */
  intervalMs?: number;
  now?: () => number;
  logger?: HostSweepSchedulerLogger;
  /** Called once per due tick. */
  onDue?: (state: { nextAt: number; tick: number; overdue: boolean }) => void;
}

export interface HostSweepState {
  nextAt: number;
  tick: number;
  intervalMs: number;
  running: boolean;
}

export interface HostSweepScheduler {
  start(): HostSweepState;
  stop(): void;
  /** Fires early when the deadline has already passed (restart recovery). */
  tickNow(): HostSweepState;
  state(): HostSweepState;
}

interface PersistedSweepState {
  schemaVersion: 1;
  nextAt: number;
  tick: number;
}

const DEFAULT_INTERVAL_MS = 15_000;

function readState(filePath: string): PersistedSweepState | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedSweepState>;
    if (parsed.schemaVersion !== 1) return null;
    if (typeof parsed.nextAt !== "number" || typeof parsed.tick !== "number") return null;
    return { schemaVersion: 1, nextAt: parsed.nextAt, tick: parsed.tick };
  } catch {
    return null;
  }
}

function writeState(filePath: string, state: PersistedSweepState): void {
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const handle = openSync(temporary, "w");
    try {
      writeSync(handle, `${JSON.stringify(state, null, 2)}\n`, null, "utf8");
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(temporary, filePath);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // a torn temp file is not authoritative state
    }
    throw error;
  }
}

export function createHostSweepScheduler(
  options: HostSweepSchedulerOptions,
): HostSweepScheduler {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const logger = options.logger;
  const persisted = readState(options.filePath);
  let nextAt = persisted?.nextAt ?? now() + intervalMs;
  let tick = persisted?.tick ?? 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  const state = (): HostSweepState => ({ nextAt, tick, intervalMs, running });

  const arm = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!running) return;
    const wait = Math.max(0, nextAt - now());
    timer = setTimeout(() => {
      timer = null;
      fire();
    }, wait);
    timer.unref?.();
  };

  const fire = (): void => {
    const at = now();
    const overdue = at > nextAt + intervalMs;
    tick += 1;
    nextAt = at + intervalMs;
    try {
      writeState(options.filePath, { schemaVersion: 1, nextAt, tick });
    } catch (error) {
      // A tick that cannot be recorded is still a tick the Host must run: the
      // cadence stays in memory and the failure is reported, never invented as
      // a skipped sweep.
      logger?.warn("[zaicode] host sweep deadline could not be persisted", {
        filePath: options.filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      options.onDue?.({ nextAt, tick, overdue });
    } catch (error) {
      logger?.warn("[zaicode] host sweep due handler failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    arm();
  };

  return {
    start() {
      running = true;
      try {
        // The deadline is durable from the first Host start, so a reload or a
        // restart resumes this cadence instead of inventing a fresh one.
        writeState(options.filePath, { schemaVersion: 1, nextAt, tick });
      } catch (error) {
        logger?.warn("[zaicode] host sweep deadline could not be persisted", {
          filePath: options.filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // A persisted deadline in the past is an overdue sweep: fire it at once
      // instead of restarting a full interval (reload / Host restart recovery).
      if (nextAt <= now()) {
        fire();
      } else {
        arm();
      }
      return state();
    },
    stop() {
      running = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    tickNow() {
      fire();
      return state();
    },
    state,
  };
}
