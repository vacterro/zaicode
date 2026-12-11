/**
 * Inline per-event timing for a tool row: when it started, how long it took.
 *
 * Why it exists: a session transcript answers "which tool ran" but not "when
 * did it start and how long did it take" -- the operator had to open a latency
 * report or a log to learn that a `bash` call sat for 90 s. This is the same
 * fact, rendered on the row itself, derived only from recorded timestamps.
 *
 * Rules, and the reasons:
 *
 * - No recorded start means no label. An absent measurement is not a zero-length
 *   call, and a fabricated `00:00:00` would read as one.
 * - A running call counts up from `now`; a terminal call is frozen at its own
 *   `completedAt - startedAt` and never moves again on re-render or reload.
 * - The clock is local `HH:MM:SS`. The operator compares it against their own
 *   log lines, so it must be the wall clock, not a session-relative offset.
 */

export interface ToolTimingInlineInput {
  /** The stamp the call was admitted at; absent means nothing is known. */
  startedAt?: number | null;
  /** The terminal stamp; absent or null while the call is still running. */
  completedAt?: number | null;
  /** Explicit lifecycle flag: false freezes missing completedAt as unknown rather than age. */
  active?: boolean;
}

export interface ToolTimingInlineText {
  startedAt: number;
  completedAt: number | null;
  running: boolean;
  /** Local wall clock of the start, `HH:MM:SS`. */
  start: string;
  /** Frozen for a terminal call, counted to `now` while running; null when terminal without end. */
  elapsedMs: number | null;
  elapsed: string;
  /** `HH:MM:SS · 1.2s` (or bare `HH:MM:SS` when terminal without end). */
  text: string;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const pad = (value: number): string => String(value).padStart(2, "0");

/** Local `HH:MM:SS`; an unrepresentable stamp yields `--:--:--`, never a wrong time. */
export function formatWallClock(at: number): string {
  if (!finite(at)) return "--:--:--";
  const date = new Date(at);
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return "--:--:--";
  }
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

/** `820ms`, `1.2s`, `2m 05s` -- short enough for a row, exact enough to compare. */
export function formatToolElapsed(ms: number): string {
  const value = Math.max(0, Math.round(finite(ms) ? ms : 0));
  if (value < 1000) return `${value}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  // 59.6 s rounds to 60; carry it instead of printing `2m 60s`.
  if (seconds === 60) return `${minutes + 1}m 00s`;
  return `${minutes}m ${pad(seconds)}s`;
}

/** `04.12.2026` -- the local calendar day of a stamp, for detailed mode. */
export function formatTimingDate(at: number): string {
  if (!finite(at)) return "";
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "";
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
}

export type ToolTimingDisplayMode = "off" | "start" | "elapsed" | "start-elapsed" | "detailed";

/**
 * Paint the recorded stamps according to the operator's column choice
 * (SRC-551 §14). Only visibility changes; the numbers are the same ones the
 * full `text` field carries.
 */
export function formatToolTimingDisplay(
  timing: ToolTimingInlineText,
  mode: ToolTimingDisplayMode,
): string | null {
  switch (mode) {
    case "off":
      return null;
    case "start":
      return timing.start;
    case "elapsed":
      return timing.elapsed.length > 0 ? timing.elapsed : null;
    case "detailed":
      return timing.elapsed.length > 0
        ? `${formatTimingDate(timing.startedAt)} ${timing.start} · ${timing.elapsed}`
        : `${formatTimingDate(timing.startedAt)} ${timing.start}`;
    default:
      return timing.text;
  }
}

export function formatToolTimingInline(
  input: ToolTimingInlineInput,
  now: number,
): ToolTimingInlineText | null {
  const startedAt = input.startedAt;
  if (!finite(startedAt)) return null;
  const completedAt = finite(input.completedAt) && input.completedAt >= startedAt ? input.completedAt : null;
  const start = formatWallClock(startedAt);
  // SRC-556: a terminal call with no terminal stamp has an unknown duration;
  // never derive its elapsed time from `now`.
  if (completedAt === null && input.active === false) {
    return { startedAt, completedAt: null, running: false, start, elapsedMs: null, elapsed: "", text: start };
  }
  const running = completedAt === null;
  const reference = completedAt ?? (finite(now) ? now : startedAt);
  const elapsedMs = Math.max(0, reference - startedAt);
  const elapsed = formatToolElapsed(elapsedMs);
  return { startedAt, completedAt, running, start, elapsedMs, elapsed, text: `${start} · ${elapsed}` };
}
