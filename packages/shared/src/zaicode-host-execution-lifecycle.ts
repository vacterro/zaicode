/**
 * Host-visible execution lifecycle (SRC-373 / T-521).
 *
 * Until now the desktop main process knew only an aggregate
 * `runningTaskCount` per host process, so a lease could never be settled on
 * real execution evidence: an `executing` lease was closed by owner death or by
 * a Host restart, and `markExecuting`/`settle` had no production caller. The
 * renderer's send acknowledgement is not evidence of execution either.
 *
 * This module is the shared vocabulary for the authoritative signal. The Host
 * utility process that actually runs a task requests a run lease from main
 * before it executes and releases it when its runner is done, and main observes
 * those requests on the existing task realtime transport. Every record carries
 * the identity the settlement must prove: the execution (run) id, the session
 * and task it belongs to, the owning renderer/host, a fencing token, the
 * process epoch and session generation, and a monotonic sequence number so a
 * replayed or out-of-order event is refused instead of applied.
 */

import { z } from "zod";

export const ZAICODE_HOST_EXECUTION_STATES = [
  /** A run was requested but the Host has not admitted it yet. */
  "queued",
  /** Admission granted; nothing is executing. */
  "admitted",
  /** The executor accepted the command; still not proof of a running task. */
  "accepted",
  /** The executor's runner is actually running this attempt. */
  "running",
  /** The runner finished or is finishing; the outcome is not settled yet. */
  "settling",
  "succeeded",
  "failed",
  "cancelled",
  /** The executor became unreachable before a terminal outcome was observed. */
  "unknown_requires_reconcile",
] as const;

export type ZaicodeHostExecutionState = (typeof ZAICODE_HOST_EXECUTION_STATES)[number];

export const ZAICODE_HOST_EXECUTION_TERMINAL_STATES = [
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies readonly ZaicodeHostExecutionState[];

export type ZaicodeHostExecutionTerminalState =
  (typeof ZAICODE_HOST_EXECUTION_TERMINAL_STATES)[number];

export const ZAICODE_HOST_EXECUTION_EVENT_KINDS = [
  "queued",
  "admitted",
  "accepted",
  "running",
  "settling",
  "terminal",
  "unknown",
] as const;

export type ZaicodeHostExecutionEventKind =
  (typeof ZAICODE_HOST_EXECUTION_EVENT_KINDS)[number];

export const zaicodeHostExecutionEventSchema = z.strictObject({
  kind: z.enum(ZAICODE_HOST_EXECUTION_EVENT_KINDS),
  executionId: z.string().min(1),
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  workspaceKey: z.string().min(1),
  ownerId: z.string().min(1),
  fencingToken: z.string().min(1),
  hostId: z.string().min(1),
  processEpoch: z.string().min(1),
  sessionGeneration: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
  outcome: z.enum(ZAICODE_HOST_EXECUTION_TERMINAL_STATES).optional(),
  reason: z.string().optional(),
});

export type ZaicodeHostExecutionEvent = z.infer<typeof zaicodeHostExecutionEventSchema>;

export interface ZaicodeHostExecutionRecord {
  readonly executionId: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly workspaceKey: string;
  readonly ownerId: string;
  readonly fencingToken: string;
  readonly hostId: string;
  readonly processEpoch: string;
  readonly sessionGeneration: number;
  /** Highest accepted event sequence; older events are refused. */
  seq: number;
  state: ZaicodeHostExecutionState;
  outcome: ZaicodeHostExecutionTerminalState | null;
  /**
   * The outcome the executor reported while the attempt was still `settling`.
   * A lease released after a `task_error` terminal is a failure, not a success:
   * the release order must never invent the outcome (SRC-373 / T-521).
   */
  pendingOutcome: ZaicodeHostExecutionTerminalState | null;
  reason: string | null;
  readonly queuedAt: number;
  startedAt: number | null;
  settledAt: number | null;
  updatedAt: number;
}

export const zaicodeHostExecutionRecordSchema = z.strictObject({
  executionId: z.string().min(1),
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  workspaceKey: z.string().min(1),
  ownerId: z.string().min(1),
  fencingToken: z.string().min(1),
  hostId: z.string().min(1),
  processEpoch: z.string().min(1),
  sessionGeneration: z.number().int().nonnegative(),
  seq: z.number().int().positive(),
  state: z.enum(ZAICODE_HOST_EXECUTION_STATES),
  outcome: z.enum(ZAICODE_HOST_EXECUTION_TERMINAL_STATES).nullable(),
  pendingOutcome: z.enum(ZAICODE_HOST_EXECUTION_TERMINAL_STATES).nullable().default(null),
  reason: z.string().nullable(),
  queuedAt: z.number().nonnegative(),
  startedAt: z.number().nonnegative().nullable(),
  settledAt: z.number().nonnegative().nullable(),
  updatedAt: z.number().nonnegative(),
});

export const ZAICODE_HOST_EXECUTION_REFUSAL_REASONS = [
  /** An equal or older sequence number: a replay or an out-of-order event. */
  "STALE_SEQUENCE",
  /** A different owner or fencing token tried to advance this execution. */
  "STALE_OWNER",
  /** The state machine does not allow this transition. */
  "ILLEGAL_TRANSITION",
  /** No record for this execution id (not admitted by this Host). */
  "UNKNOWN_EXECUTION",
  /** Another live execution of the same session owns the generation. */
  "FOREIGN_EXECUTION",
  /** The lifecycle cannot be applied while its state is unavailable. */
  "LIFECYCLE_UNAVAILABLE",
] as const;

export type ZaicodeHostExecutionRefusalReason =
  (typeof ZAICODE_HOST_EXECUTION_REFUSAL_REASONS)[number];

export type ZaicodeHostExecutionObservation =
  | { accepted: true; record: ZaicodeHostExecutionRecord; terminal: boolean }
  | { accepted: false; reason: ZaicodeHostExecutionRefusalReason; record: ZaicodeHostExecutionRecord | null };

export function isZaicodeHostExecutionLive(record: ZaicodeHostExecutionRecord): boolean {
  return (
    record.state === "queued" ||
    record.state === "admitted" ||
    record.state === "accepted" ||
    record.state === "running" ||
    record.state === "settling"
  );
}

export function isZaicodeHostExecutionTerminal(
  record: ZaicodeHostExecutionRecord,
): record is ZaicodeHostExecutionRecord & { state: ZaicodeHostExecutionTerminalState } {
  return (
    record.state === "succeeded" || record.state === "failed" || record.state === "cancelled"
  );
}
