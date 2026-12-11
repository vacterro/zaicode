/**
 * Host execution lifecycle recorder (SRC-373 / T-521).
 *
 * The task realtime bus already sees the authoritative execution boundary: the
 * Host utility process that runs a task asks main for a run lease before it
 * executes, releases that lease when its runner is done, and disappears (exit)
 * when it dies. This recorder turns those facts into one validated lifecycle per
 * execution so the Host can settle a lease on real evidence instead of guessing.
 *
 * What it refuses, because guessing is how duplicate external effects happen:
 * - an event whose sequence number is not strictly newer (replay / reorder);
 * - an event from a different owner or fencing token;
 * - a transition the state machine does not allow (for example a terminal event
 *   for an execution that is already terminal, or a terminal outcome that was
 *   never reconciled after the executor became unreachable);
 * - a second live execution of the same session in the same or older
 *   generation.
 *
 * Host loss never settles anything: a runner that disappeared mid-flight may
 * already have committed an external effect, so the record becomes
 * `unknown_requires_reconcile` and only an explicit reconciliation can close it.
 */

import {
  isZaicodeHostExecutionLive,
  isZaicodeHostExecutionTerminal,
  type ZaicodeHostExecutionEvent,
  type ZaicodeHostExecutionObservation,
  type ZaicodeHostExecutionRecord,
  type ZaicodeHostExecutionState,
  type ZaicodeHostExecutionTerminalState,
} from "@zcode/shared";

export interface HostExecutionLifecycleLogger {
  warn(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
}

export interface HostExecutionLifecycleOptions {
  processEpoch: string;
  now?: () => number;
  logger?: HostExecutionLifecycleLogger;
  /**
   * Called exactly once per execution when it first reaches `running`: the
   * executor's own run lease is the Host's proof that this session is really
   * executing, which is what lets an admitted autonomous lease be bound to it.
   */
  onStarted?: (record: ZaicodeHostExecutionRecord) => void;
  /** Called exactly once per execution when it reaches a terminal state. */
  onTerminal?: (record: ZaicodeHostExecutionRecord) => void;
  /** Called when an execution becomes uncertain (executor unreachable). */
  onUnknown?: (record: ZaicodeHostExecutionRecord) => void;
}

export interface HostExecutionLifecycle {
  readonly processEpoch: string;
  observe(event: ZaicodeHostExecutionEvent): ZaicodeHostExecutionObservation;
  /** Authoritative "this execution cannot continue" signal (host exit/crash). */
  markHostLost(hostId: string, reason: string): ZaicodeHostExecutionRecord[];
  /** Explicit operator/Host reconciliation of an uncertain execution. */
  reconcile(
    executionId: string,
    outcome: ZaicodeHostExecutionTerminalState,
    reason: string,
  ): ZaicodeHostExecutionObservation;
  list(): ZaicodeHostExecutionRecord[];
  get(executionId: string): ZaicodeHostExecutionRecord | undefined;
  /** The live execution of a session, if any. */
  activeForSession(sessionId: string): ZaicodeHostExecutionRecord | undefined;
}

const ALLOWED_TRANSITIONS: Record<ZaicodeHostExecutionState, ZaicodeHostExecutionState[]> = {
  queued: ["admitted", "accepted", "running", "cancelled", "failed", "unknown_requires_reconcile"],
  admitted: ["accepted", "running", "cancelled", "failed", "unknown_requires_reconcile"],
  accepted: ["running", "cancelled", "failed", "unknown_requires_reconcile"],
  running: ["settling", "succeeded", "failed", "cancelled", "unknown_requires_reconcile"],
  settling: ["succeeded", "failed", "cancelled", "unknown_requires_reconcile"],
  // Terminal and uncertain states only change through reconcile(), which is an
  // explicit Host decision and not an executor event.
  succeeded: [],
  failed: [],
  cancelled: [],
  unknown_requires_reconcile: [],
};

function stateForEvent(event: ZaicodeHostExecutionEvent): ZaicodeHostExecutionState {
  switch (event.kind) {
    case "queued":
      return "queued";
    case "admitted":
      return "admitted";
    case "accepted":
      return "accepted";
    case "running":
      return "running";
    case "settling":
      return "settling";
    case "terminal":
      return event.outcome ?? "failed";
    case "unknown":
      return "unknown_requires_reconcile";
  }
}

export function createHostExecutionLifecycle(
  options: HostExecutionLifecycleOptions,
): HostExecutionLifecycle {
  const now = options.now ?? Date.now;
  const logger = options.logger;
  const records = new Map<string, ZaicodeHostExecutionRecord>();

  const refuseWith = (
    reason: Extract<ZaicodeHostExecutionObservation, { accepted: false }>["reason"],
    record: ZaicodeHostExecutionRecord | null,
  ): ZaicodeHostExecutionObservation => ({ accepted: false, reason, record });

  const liveForSession = (sessionId: string): ZaicodeHostExecutionRecord | undefined => {
    for (const record of records.values()) {
      if (record.sessionId !== sessionId) continue;
      if (isZaicodeHostExecutionLive(record)) return record;
    }
    return undefined;
  };

  const emitStarted = (record: ZaicodeHostExecutionRecord): void => {
    try {
      options.onStarted?.(record);
    } catch (error) {
      logger?.warn("[zaicode] execution start handler failed", {
        executionId: record.executionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const emitTerminal = (record: ZaicodeHostExecutionRecord): void => {
    try {
      options.onTerminal?.(record);
    } catch (error) {
      logger?.warn("[zaicode] execution terminal handler failed", {
        executionId: record.executionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return {
    processEpoch: options.processEpoch,

    observe(event) {
      const at = now();
      const existing = records.get(event.executionId);

      if (!existing) {
        if (event.kind !== "queued" && event.kind !== "admitted" && event.kind !== "running") {
          return refuseWith("UNKNOWN_EXECUTION", null);
        }
        const competing = liveForSession(event.sessionId);
        if (
          competing &&
          competing.executionId !== event.executionId &&
          competing.sessionGeneration >= event.sessionGeneration
        ) {
          // A newer generation is allowed to replace; an equal or older one is
          // a foreign attempt at the same session.
          return refuseWith("FOREIGN_EXECUTION", competing);
        }
        const state = stateForEvent(event);
        const record: ZaicodeHostExecutionRecord = {
          executionId: event.executionId,
          sessionId: event.sessionId,
          taskId: event.taskId,
          workspaceKey: event.workspaceKey,
          ownerId: event.ownerId,
          fencingToken: event.fencingToken,
          hostId: event.hostId,
          processEpoch: event.processEpoch,
          sessionGeneration: event.sessionGeneration,
          seq: event.seq,
          state,
          outcome: state === "succeeded" || state === "failed" || state === "cancelled" ? state : null,
          pendingOutcome: event.outcome ?? null,
          reason: event.reason ?? null,
          queuedAt: at,
          startedAt: state === "running" ? at : null,
          settledAt:
            state === "succeeded" || state === "failed" || state === "cancelled" ? at : null,
          updatedAt: at,
        };
        records.set(record.executionId, record);
        if (record.state === "running") emitStarted(record);
        if (isZaicodeHostExecutionTerminal(record)) emitTerminal(record);
        return { accepted: true, record, terminal: isZaicodeHostExecutionTerminal(record) };
      }

      // Identity and ordering first: a stale owner or a replayed sequence must
      // never touch the record even if the transition would be legal.
      if (event.ownerId !== existing.ownerId || event.fencingToken !== existing.fencingToken) {
        return refuseWith("STALE_OWNER", existing);
      }
      if (event.seq <= existing.seq) {
        return refuseWith("STALE_SEQUENCE", existing);
      }
      if (isZaicodeHostExecutionTerminal(existing)) {
        // Duplicate settlement of an already closed execution.
        return refuseWith("ILLEGAL_TRANSITION", existing);
      }

      const next = stateForEvent(event);
      if (!ALLOWED_TRANSITIONS[existing.state].includes(next)) {
        return refuseWith("ILLEGAL_TRANSITION", existing);
      }

      const updated: ZaicodeHostExecutionRecord = {
        ...existing,
        seq: event.seq,
        state: next,
        outcome:
          next === "succeeded" || next === "failed" || next === "cancelled" ? next : existing.outcome,
        pendingOutcome: event.outcome ?? existing.pendingOutcome,
        reason: event.reason ?? existing.reason,
        startedAt: existing.startedAt ?? (next === "running" ? at : null),
        settledAt:
          next === "succeeded" || next === "failed" || next === "cancelled" ? at : existing.settledAt,
        updatedAt: at,
      };
      records.set(updated.executionId, updated);
      if (next === "running" && existing.state !== "running") emitStarted(updated);
      if (isZaicodeHostExecutionTerminal(updated)) emitTerminal(updated);
      if (next === "unknown_requires_reconcile") {
        try {
          options.onUnknown?.(updated);
        } catch (error) {
          logger?.warn("[zaicode] execution unknown handler failed", {
            executionId: updated.executionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { accepted: true, record: updated, terminal: isZaicodeHostExecutionTerminal(updated) };
    },

    markHostLost(hostId, reason) {
      const at = now();
      const uncertain: ZaicodeHostExecutionRecord[] = [];
      for (const record of records.values()) {
        if (record.hostId !== hostId) continue;
        if (!isZaicodeHostExecutionLive(record)) continue;
        if (record.state === "unknown_requires_reconcile") continue;
        const updated: ZaicodeHostExecutionRecord = {
          ...record,
          state: "unknown_requires_reconcile",
          pendingOutcome: null,
          reason,
          updatedAt: at,
        };
        records.set(updated.executionId, updated);
        uncertain.push(updated);
        try {
          options.onUnknown?.(updated);
        } catch (error) {
          logger?.warn("[zaicode] execution unknown handler failed", {
            executionId: updated.executionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (uncertain.length > 0) {
        logger?.warn("[zaicode] executions became uncertain after executor loss", {
          hostId,
          count: uncertain.length,
          reason,
        });
      }
      return uncertain;
    },

    reconcile(executionId, outcome, reason) {
      const existing = records.get(executionId);
      if (!existing) return refuseWith("UNKNOWN_EXECUTION", null);
      if (isZaicodeHostExecutionTerminal(existing)) {
        return refuseWith("ILLEGAL_TRANSITION", existing);
      }
      const at = now();
      const updated: ZaicodeHostExecutionRecord = {
        ...existing,
        state: outcome,
        outcome,
        pendingOutcome: null,
        reason,
        settledAt: at,
        updatedAt: at,
      };
      records.set(updated.executionId, updated);
      logger?.info?.("[zaicode] execution reconciled by the Host", {
        executionId,
        outcome,
        reason,
      });
      emitTerminal(updated);
      return { accepted: true, record: updated, terminal: true };
    },

    list() {
      return [...records.values()];
    },

    get(executionId) {
      return records.get(executionId);
    },

    activeForSession(sessionId) {
      return liveForSession(sessionId);
    },
  };
}
