// SRC-556 / T-741 — ONE authoritative event-timing model.
//
// A rendered event keeps exactly one duration. It comes from the recorded
// lifecycle stamps, never from how long ago the event happened:
//
//   completed + durationMs        -> durationMs
//   completed + startedAt/endedAt -> endedAt - startedAt
//   completed + start only        -> unknown (no number at all)
//   active      + startedAt       -> now - startedAt, while the shared clock ticks
//   active      + no start        -> unknown (mount time is not execution time)
//
// Conflicting evidence is reported (`conflict`), not silently reconciled into
// whichever number looks better.

export interface ReasoningTimingInput {
  createdAt?: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  state?: string;
}

export interface ReasoningTimingOptions {
  streaming: boolean;
  now: number;
}

export type ReasoningDurationSource = "durationMs" | "endedAt" | "live" | "unknown";

export interface ResolvedReasoningTiming {
  /** Whole seconds, floored: a partial second is not a duration. */
  seconds: number | undefined;
  source: ReasoningDurationSource;
  /** True only for an event that still runs and is driven by the shared clock. */
  live: boolean;
  /** True when durationMs and the terminal stamps disagree. */
  conflict: boolean;
  conflictNote: string | undefined;
}

const usable = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const secondsBetween = (end: number, start: number): number | undefined =>
  end >= start ? Math.floor((end - start) / 1_000) : undefined;

export function resolveReasoningDurationSeconds(
  input: ReasoningTimingInput,
  options: ReasoningTimingOptions,
): ResolvedReasoningTiming {
  const recorded = usable(input.durationMs) && input.durationMs >= 0 ? input.durationMs : undefined;
  const endedAt = usable(input.endedAt) ? input.endedAt : undefined;
  const startedAt = usable(input.startedAt)
    ? input.startedAt
    : usable(input.createdAt)
      ? input.createdAt
      : undefined;

  if (options.streaming || input.state === "streaming") {
    const seconds = startedAt === undefined ? undefined : secondsBetween(options.now, startedAt);
    return {
      seconds,
      source: seconds === undefined ? "unknown" : "live",
      live: seconds !== undefined,
      conflict: false,
      conflictNote: undefined,
    };
  }

  if (recorded !== undefined) {
    const derived = startedAt !== undefined && endedAt !== undefined ? secondsBetween(endedAt, startedAt) : undefined;
    const recordedSeconds = Math.floor(recorded / 1_000);
    const conflict = derived !== undefined && derived !== recordedSeconds;
    return {
      seconds: recordedSeconds,
      source: "durationMs",
      live: false,
      conflict,
      conflictNote: conflict ? `recorded ${recordedSeconds}s, stamps would say ${derived}s` : undefined,
    };
  }

  if (startedAt !== undefined && endedAt !== undefined) {
    const seconds = secondsBetween(endedAt, startedAt);
    return {
      seconds,
      source: seconds === undefined ? "unknown" : "endedAt",
      live: false,
      conflict: false,
      conflictNote: undefined,
    };
  }

  // A terminal event with no terminal evidence has no duration. Its age is a
  // different quantity and must never be painted in its place.
  return { seconds: undefined, source: "unknown", live: false, conflict: false, conflictNote: undefined };
}

/**
 * The label text beside "Thought", or null when there is no honest duration.
 * The compact second form (`22s`, `2m 04s`, `1h 12m 04s`) is the same shape the
 * right-hand timing column uses, so the two never disagree.
 */
export function renderReasoningTriggerLabel(timing: ResolvedReasoningTiming): string | null {
  if (timing.seconds === undefined) return null;
  return `${formatReasoningSeconds(timing.seconds)}${timing.conflict ? " (recorded)" : ""}`;
}

export function formatReasoningSeconds(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total}s`;
  const totalMinutes = Math.floor(total / 60);
  const rest = total % 60;
  if (totalMinutes < 60) return `${totalMinutes}m ${String(rest).padStart(2, "0")}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(rest).padStart(2, "0")}s`;
}

/** Human sentence for the tooltip, kept separate from the compact label. */
export function describeReasoningAge(timing: ResolvedReasoningTiming): string | undefined {
  if (!timing.conflict) return undefined;
  return timing.conflictNote;
}
