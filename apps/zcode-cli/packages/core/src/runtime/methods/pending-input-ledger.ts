// Settling session_input ledger rows the runtime's own queue no longer holds.
//
// The v4 Host seeds queue rows from the durable ledger. A row the runtime has
// no pending input for (a promotion whose turn failed before persisting the
// prompt, a model-only turn that consumed its input without a user message)
// must still reach a terminal state, or the Host shows a queue head that can be
// neither promoted nor removed. Every refusal is logged with the branch that
// refused, so a stuck row names its owner.

import type { SessionInputRecord } from "@zcode/contracts";
import { SessionEventType, createSessionEvent, traceContextToLogContext } from "../deps.js";
import type { MessageId, SessionEvent, TraceContext, TurnId } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  intentOf,
  promotedMessageForLedgerRow,
  sourceCommandIdOf,
} from "./pending-input-recovery.js";
import { settleRemovedSessionInput } from "./queue-state-persistence.js";

/** Why a queued input was not removed; logged so a stuck queue row names its owner. */
export type PendingInputRemovalRefusal =
  | "reserved_by_other_dispatch"
  | "edit_in_progress"
  | "drain_in_progress"
  | "not_user_removed"
  | "ledger_unavailable"
  | "ledger_unreadable"
  | "ledger_row_missing"
  | "ledger_row_other_session"
  | "ledger_row_settled"
  | "owned_by_active_turn"
  | "already_promoted";

export function refusePendingInputRemoval(
  runtime: AgentRuntimeInternal,
  pendingInputId: string,
  traceContext: TraceContext,
  refusal: PendingInputRemovalRefusal,
  detail?: Record<string, unknown>,
): false {
  runtime.logger?.info("Turn steer item removal refused", {
    ...traceContextToLogContext(traceContext),
    ...detail,
    event: "turn.steer.remove_refused",
    module: "core.runtime",
    pendingInputId,
    refusal,
  });
  return false;
}

/**
 * An admitted ledger row the runtime no longer projects can still be cancelled:
 * its queue item was removed before the started turn failed to persist the user
 * prompt, and the Host re-seeded the row from the ledger. Cancelling settles the
 * durable row and lets the projection drop the row instead of claiming an
 * "unknown" disposition forever. Promotion never takes this path: a promotion
 * that has not consumed its input still belongs to its owner.
 */
export async function discardAdmittedLedgerGhost(
  this: AgentRuntimeInternal,
  pendingInputId: string,
  traceContext: TraceContext,
  reason: "user_removed" | "promoted",
): Promise<boolean> {
  const refuse = (refusal: PendingInputRemovalRefusal, detail?: Record<string, unknown>) =>
    refusePendingInputRemoval(this, pendingInputId, traceContext, refusal, detail);
  if (reason !== "user_removed") return refuse("not_user_removed", { reason });
  const store = this.sessionStore;
  if (!store?.getSessionInputById) return refuse("ledger_unavailable");
  let record: SessionInputRecord | null;
  try {
    record = await store.getSessionInputById(pendingInputId);
  } catch (error) {
    return refuse("ledger_unreadable", {
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  if (!record) return refuse("ledger_row_missing");
  if (String(record.sessionID) !== String(this.sessionId)) {
    return refuse("ledger_row_other_session", { ledgerSessionId: String(record.sessionID) });
  }
  if (record.status !== "admitted") {
    return refuse("ledger_row_settled", { ledgerStatus: record.status });
  }
  const sourceCommandId = intentOf(record)?.sourceCommandId;
  if (sourceCommandId && this.activeTurn?.inputId === sourceCommandId) {
    // The active turn already owns this input; its pre-persist ledger row is not a ghost.
    return refuse("owned_by_active_turn", { activeTurnId: this.activeTurn.turnId });
  }
  const promoted = await promotedMessageForLedgerRow(this, record);
  if (promoted) {
    await store.markSessionInputPromoted?.({
      id: record.id,
      sessionID: this.sessionId,
      promotedMessageID: promoted,
    }).catch(() => undefined);
    return refuse("already_promoted", { promotedMessageId: promoted });
  }
  await settleRemovedSessionInput(this, pendingInputId, "user_removed");
  const targetTurnId = "deferred" as TurnId;
  const event = createSessionEvent(
    SessionEventType.TurnSteerDiscarded,
    this.sessionId,
    { pendingInputIds: [pendingInputId], reason: "user_removed", targetTurnId },
    { traceId: traceContext.traceId, turnId: targetTurnId },
  );
  await this.appendEvent(event, traceContext);
  this.pendingInputReservations.delete(pendingInputId);
  return true;
}

/**
 * A model-only turn that carries an admitted input (a recognized `cc` routed to
 * the goal continuation) consumes that input without a user bubble: the
 * synthetic notice is its message. Settle the ledger row as promoted to it, the
 * way a background notification settles its own, and announce the promotion so
 * the projection drops the queue row. Left admitted, the Host re-seeded the row
 * as a queue head that could be neither promoted nor removed.
 *
 * Only an admitted row of this session moves; a row already settled (a user
 * prompt promoted it, or an earlier turn of the same continuation) stays as it is.
 */
export async function promoteLedgerInputToSyntheticNotice(
  this: AgentRuntimeInternal,
  options: {
    sessionInputId: string;
    messageID: MessageId;
    sourceCommandId?: string;
    traceContext: TraceContext;
  },
): Promise<boolean> {
  const store = this.sessionStore;
  if (!store?.getSessionInputById || !store.markSessionInputPromoted) return false;
  try {
    const row = await store.getSessionInputById(options.sessionInputId);
    if (!row || String(row.sessionID) !== String(this.sessionId) || row.status !== "admitted") {
      return false;
    }
    await store.markSessionInputPromoted({
      id: row.id,
      sessionID: this.sessionId,
      promotedMessageID: options.messageID,
    });
  } catch (error) {
    this.logger?.warn("Failed to settle the session input of a model-only turn", {
      ...traceContextToLogContext(options.traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_input.promote_mark_failed",
      module: "core.runtime",
      sessionInputId: options.sessionInputId,
      status: "failed",
    });
    return false;
  }
  await this.appendEvent(
    this.createEvent(
      SessionEventType.SessionInputPromoted,
      {
        pendingInputId: options.sessionInputId,
        sourceCommandId: options.sourceCommandId ?? options.sessionInputId,
        messageId: options.messageID,
      },
      options.traceContext,
    ),
    options.traceContext,
  );
  return true;
}

/** How a manual compaction ended; each ending settles its ledger input differently. */
export type ManualCompactOutcome = "compacted" | "skipped" | "failed" | "cancelled";

/**
 * A manual `/compact` is a maintenance turn: it consumes its admitted input
 * without ever writing a user message, so nothing promoted its ledger row. Left
 * admitted, the Host re-seeded the row from the ledger the moment the compact
 * ended and ran the same compact again, for ever (live 2026-12-17: one input
 * compacted 1,717 times in two and a half minutes).
 *
 * Settle the row when the compact ends: a compaction is promoted to its summary
 * message, a compact with nothing to compact is discarded as not needed, a
 * failure is failed and a Stop is cancelled. A crash leaves the row admitted, so
 * a compact that never finished runs once after the restart. Only an admitted
 * compact row of this session carrying this input is touched.
 */
export async function settleManualCompactInput(
  this: AgentRuntimeInternal,
  inputId: string | undefined,
  outcome: ManualCompactOutcome,
  events: readonly SessionEvent[],
  traceContext: TraceContext,
): Promise<void> {
  const store = this.sessionStore;
  if (!inputId || !store?.listSessionInputs) return;
  let sessionInputId: string | undefined;
  // Never throws: it runs as the compact ends, and must neither replace the compact's own
  // error nor turn a compaction already written into a failed turn.
  try {
    const admitted = await store.listSessionInputs({
      sessionID: this.sessionId,
      status: "admitted",
    });
    const row = admitted.find(
      (candidate) => candidate.kind === "compact" && sourceCommandIdOf(candidate) === inputId,
    );
    if (!row) return;
    sessionInputId = row.id;
    const boundary = events.find((event) => event.type === SessionEventType.CompactBoundary);
    const summaryMessageId = (boundary?.payload as { summaryMessageId?: MessageId } | undefined)
      ?.summaryMessageId;
    if (outcome === "compacted" && summaryMessageId) {
      await promoteLedgerInputToSyntheticNotice.call(this, {
        sessionInputId: row.id,
        messageID: summaryMessageId,
        sourceCommandId: inputId,
        traceContext,
      });
      return;
    }
    // A compaction with no summary to point at is still over: it is not run again.
    await store.settleSessionInput?.({
      id: row.id,
      sessionID: this.sessionId,
      status: outcome === "failed" ? "failed" : outcome === "cancelled" ? "cancelled" : "discarded",
      reason: outcome === "compacted" ? "compact_without_summary" : `compact_${outcome}`,
    });
  } catch (error) {
    this.logger?.warn("Failed to settle the session input of a manual compact", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_input.compact_settle_failed",
      module: "core.runtime",
      outcome,
      sourceCommandId: inputId,
      ...(sessionInputId ? { sessionInputId } : {}),
      status: "failed",
    });
  }
}
