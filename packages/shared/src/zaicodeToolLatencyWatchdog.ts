import type { ToolLatencyMark } from "./zaicodeToolLatencyMarks.js";

/**
 * Progress watchdog for a long-running agent turn.
 *
 * A verdict here is an observation, never an action: no function in this
 * module terminates a process, retries a mutation, or declares a task dead.
 * A long valid operation is classified as itself and reported as `OBSERVE`,
 * so a two-hour compile is not mistaken for a dead session.
 */

/** What the session is currently doing, derived only from observed marks. */
export type ToolProgressClass =
  | "PROVIDER_WAITING"
  | "ACTIVE_GENERATION"
  | "TOOL_WAITING"
  | "TOOL_EXECUTION"
  | "RESULT_AWAITING_DELIVERY"
  | "CANCELLATION_PENDING"
  | "BACKGROUND_EXECUTION"
  | "NO_PROGRESS";

/** Observation/reconciliation only: no verb here ends a process or retries work. */
export type ToolProgressRecovery =
  | "OBSERVE"
  | "RECONCILE_QUEUE"
  | "RECONCILE_DELIVERY"
  | "RECONCILE_CANCELLATION"
  | "RECONCILE_SILENCE"
  | "REQUEST_CHECKPOINT";

export interface ToolProgressWatchdogOptions {
  providerWaitMs: number;
  generationMs: number;
  toolQueueMs: number;
  toolExecutionMs: number;
  deliveryMs: number;
  cancellationMs: number;
  backgroundMs: number;
  /** How long the host may report no progress at all before it is a defect. */
  heartbeatMs: number;
}

export const DEFAULT_TOOL_PROGRESS_WATCHDOG: ToolProgressWatchdogOptions = {
  providerWaitMs: 90_000,
  // A long generation is valid; this only makes it visible.
  generationMs: 600_000,
  toolQueueMs: 60_000,
  // A long tool run is valid; this only makes it visible.
  toolExecutionMs: 1_800_000,
  deliveryMs: 30_000,
  cancellationMs: 15_000,
  backgroundMs: 3_600_000,
  heartbeatMs: 120_000,
};

export interface ToolProgressSignal {
  marks: readonly ToolLatencyMark[];
  /** Host-side liveness confirmation, when one exists. */
  heartbeatAt?: number;
  now: number;
}

export interface ToolProgressVerdict {
  progressClass: ToolProgressClass;
  /** Time since the last measurable progress, or since the last mark when the host gave no heartbeat. */
  idleMs: number;
  deadlineMs: number;
  overdue: boolean;
  recovery: ToolProgressRecovery;
  /** The observation the verdict rests on. */
  evidence: string;
}

function progressClassOf(mark: ToolLatencyMark | undefined): ToolProgressClass {
  switch (mark?.kind) {
    case "ingress":
    case "admission":
    case "provider_dispatch":
    case "tool_result_delivered":
      return "PROVIDER_WAITING";
    case "first_output":
      return "ACTIVE_GENERATION";
    case "tool_queued":
      return "TOOL_WAITING";
    case "tool_started":
      return "TOOL_EXECUTION";
    case "tool_ended":
    case "tool_result_serialized":
      return "RESULT_AWAITING_DELIVERY";
    case "cancel_requested":
      return "CANCELLATION_PENDING";
    case "background_entered":
      return "BACKGROUND_EXECUTION";
    default:
      return "NO_PROGRESS";
  }
}

const DEADLINES: Record<ToolProgressClass, keyof ToolProgressWatchdogOptions> = {
  PROVIDER_WAITING: "providerWaitMs",
  ACTIVE_GENERATION: "generationMs",
  TOOL_WAITING: "toolQueueMs",
  TOOL_EXECUTION: "toolExecutionMs",
  RESULT_AWAITING_DELIVERY: "deliveryMs",
  CANCELLATION_PENDING: "cancellationMs",
  BACKGROUND_EXECUTION: "backgroundMs",
  NO_PROGRESS: "heartbeatMs",
};

const OVERDUE_RECOVERY: Record<ToolProgressClass, ToolProgressRecovery> = {
  PROVIDER_WAITING: "REQUEST_CHECKPOINT",
  // Long but legitimate: making it visible is not the same as ending it.
  ACTIVE_GENERATION: "OBSERVE",
  TOOL_WAITING: "RECONCILE_QUEUE",
  TOOL_EXECUTION: "OBSERVE",
  RESULT_AWAITING_DELIVERY: "RECONCILE_DELIVERY",
  CANCELLATION_PENDING: "RECONCILE_CANCELLATION",
  BACKGROUND_EXECUTION: "OBSERVE",
  NO_PROGRESS: "RECONCILE_SILENCE",
};

/**
 * Classify a stall without inventing one.
 *
 * A fresh host heartbeat is progress in its own right: it moves `progressAt`
 * forward, so an idle-but-alive tool does not read as overdue. Provider-time
 * internals stay unknown -- the verdict names the observed boundary, not a
 * cause the host cannot see.
 */
export function evaluateToolProgress(
  signal: ToolProgressSignal,
  options: ToolProgressWatchdogOptions = DEFAULT_TOOL_PROGRESS_WATCHDOG,
): ToolProgressVerdict {
  const ordered = signal.marks.filter((mark) => Number.isFinite(mark.at)).sort((left, right) => left.at - right.at);
  const last = ordered[ordered.length - 1];
  const heartbeatAt =
    signal.heartbeatAt !== undefined && Number.isFinite(signal.heartbeatAt) ? signal.heartbeatAt : undefined;
  if (last === undefined && heartbeatAt === undefined) {
    // Nothing observed is not the same as "nothing is happening for 0 ms".
    return {
      progressClass: "NO_PROGRESS",
      idleMs: 0,
      deadlineMs: options.heartbeatMs,
      overdue: false,
      recovery: "RECONCILE_SILENCE",
      evidence: "no marks observed",
    };
  }
  const progressAt = Math.max(
    last?.at ?? Number.NEGATIVE_INFINITY,
    heartbeatAt ?? Number.NEGATIVE_INFINITY,
  );
  const idleMs = Number.isFinite(progressAt) ? Math.max(0, signal.now - progressAt) : 0;
  const progressClass = progressClassOf(last);
  const deadlineMs = options[DEADLINES[progressClass]];
  const overdue = idleMs > deadlineMs;
  const recovery: ToolProgressRecovery = overdue ? OVERDUE_RECOVERY[progressClass] : "OBSERVE";
  const evidence = last
    ? `last mark ${last.kind}${"toolId" in last ? ` ${last.toolId}` : ""} at ${last.at}` +
      (heartbeatAt !== undefined ? `; heartbeat at ${heartbeatAt}` : "; no host heartbeat")
    : `no marks observed; heartbeat at ${heartbeatAt}`;
  return { progressClass, idleMs, deadlineMs, overdue, recovery, evidence };
}

export interface ToolMutationAttempt {
  toolId: string;
  mutation: boolean;
  status: "started" | "succeeded" | "failed" | "cancelled" | "unknown";
}

export interface ToolMutationRetryDecision {
  allowed: boolean;
  reason: "NO_PENDING_MUTATION" | "RECONCILE_FIRST" | "TERMINAL_REACHED";
  blockingToolIds: readonly string[];
}

/**
 * Re-dispatching a non-idempotent mutation before its previous outcome is
 * reconciled can apply it twice. An unknown or still-running attempt blocks.
 */
export function mutationRetryDecision(
  attempts: readonly ToolMutationAttempt[],
): ToolMutationRetryDecision {
  const unresolved = attempts.filter(
    (attempt) => attempt.mutation && (attempt.status === "started" || attempt.status === "unknown"),
  );
  if (unresolved.length > 0) {
    return {
      allowed: false,
      reason: "RECONCILE_FIRST",
      blockingToolIds: unresolved.map((attempt) => attempt.toolId),
    };
  }
  const mutations = attempts.filter((attempt) => attempt.mutation);
  return {
    allowed: true,
    reason: mutations.length === 0 ? "NO_PENDING_MUTATION" : "TERMINAL_REACHED",
    blockingToolIds: [],
  };
}
