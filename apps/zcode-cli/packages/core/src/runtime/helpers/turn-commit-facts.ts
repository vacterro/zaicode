import { SessionEventType } from "../deps.js";
import type {
  ModelRequestPayload,
  ModelStreamingPayload,
  SessionEvent,
  StreamRecoveryAnchorPayload,
  StreamRecoveryAnchorSelectedPayload,
  StreamingToolLedgerPayload,
  StreamingToolLedgerStatus,
} from "../deps.js";
import { worseTurnCommitProvenance, type TurnCommitProvenance, type ReconciliationState } from "@zcode/shared";

/**
 * T-501 (SRC-353:R008 remainder): what the failed turn actually committed, derived
 * from the turn's OWN events.
 *
 * The adapter can only report on the last request attempt it saw. The turn is wider:
 * an earlier model step may have committed a tool result that the failing step was
 * about to consume, and only the core holds both. Reads are confined to events the
 * runtime already emitted, so this never invents a fact -- a turn with nothing
 * committed yields `{}` and the caller's existing answer stands.
 */
export interface TurnCommitFacts {
  /** What the turn is known to have committed; absent when no event proved anything. */
  commitProvenance?: TurnCommitProvenance;
  /** The durable anchor of the last committed tool result, when the core recorded one. */
  durableRecoveryAnchorId?: string;
  /** A committed tool result no later model request ever consumed. */
  awaitingToolResultReconciliation?: boolean;
  /** T-505 / SRC-358: Authoritative multi-state reconciliation status. */
  reconciliationState?: ReconciliationState;
}

/**
 * Rank the ledger statuses by what they prove. `tool_started` outranks a later
 * `tool_cancelled` for the same call: the fold keeps the worst fact a call produced,
 * so a tool that ran and was then cancelled still reads as committed execution.
 */
function ledgerStatusProvenance(status: StreamingToolLedgerStatus): TurnCommitProvenance {
  switch (status) {
    case "tool_started":
      return "TOOL_EXECUTION_COMMITTED";
    case "tool_result_committed":
      return "TOOL_RESULT_COMMITTED";
    case "tool_input_streaming":
      return "PARTIAL_TOOL_CALL";
    // Closed/queued/blocked all mean the same thing for replay: the model asked, the
    // execution never happened. Cancelled/abandoned are only asserted from what was
    // actually seen -- an execution that started has its own `tool_started` event.
    default:
      return "COMPLETE_TOOL_CALL_NOT_EXECUTED";
  }
}

/** What a visible-output streaming event proves was committed. */
function streamingKindProvenance(kind: string | undefined): TurnCommitProvenance | undefined {
  switch (kind) {
    case "text_delta":
      return "PARTIAL_TEXT";
    case "reasoning_delta":
      return "PARTIAL_REASONING";
    case "tool_input_delta":
      return "PARTIAL_TOOL_CALL";
    case "tool_call":
      return "COMPLETE_TOOL_CALL_NOT_EXECUTED";
    default:
      return undefined;
  }
}

export function turnCommitFacts(events: readonly SessionEvent[]): TurnCommitFacts {
  let provenance: TurnCommitProvenance | undefined;
  let durableRecoveryAnchorId: string | undefined;

  interface CommittedToolRecord {
    toolCallId?: string;
    anchorId?: string;
    attemptId?: string;
    index: number;
  }
  const committedTools: CommittedToolRecord[] = [];
  let lastBlockedIndex = -1;

  interface ModelRequestRecord {
    index: number;
    endIndex: number;
    requestId?: string;
    attemptId?: string;
    traceId?: string;
    turnId?: string;
    consumedToolCallIds: Set<string>;
    hasTerminalCompletion?: boolean;
    completionIndex?: number;
  }
  const modelRequests: ModelRequestRecord[] = [];

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (!event) continue;
    switch (event.type) {
      case SessionEventType.ModelStreaming: {
        const payload = event.payload as ModelStreamingPayload;
        provenance = worseTurnCommitProvenance(provenance, streamingKindProvenance(payload.kind));
        break;
      }
      case SessionEventType.ModelRequest: {
        const payload = event.payload as
          | (ModelRequestPayload & {
              attemptId?: string;
              requestId?: string;
              settledToolCallIds?: string[];
              settlementReceipt?: { toolCallId?: string; attemptId?: string };
            })
          | undefined;

        const consumed = new Set<string>();
        if (payload?.settledToolCallIds && Array.isArray(payload.settledToolCallIds)) {
          for (const id of payload.settledToolCallIds) {
            consumed.add(String(id));
          }
        }
        if (payload?.settlementReceipt?.toolCallId) {
          consumed.add(String(payload.settlementReceipt.toolCallId));
        }
        // Strict role validation: only messages with role "tool" provide committed tool results
        if (Array.isArray(payload?.messages)) {
          for (const m of payload.messages) {
            if (
              m &&
              typeof m === "object" &&
              (m as { role?: string }).role === "tool" &&
              "toolCallId" in m &&
              (m as { toolCallId?: string }).toolCallId
            ) {
              consumed.add(String((m as { toolCallId?: string }).toolCallId));
            }
          }
        }

        if (modelRequests.length > 0) {
          modelRequests[modelRequests.length - 1]!.endIndex = index;
        }

        modelRequests.push({
          index,
          endIndex: events.length,
          requestId: payload?.requestId,
          attemptId: payload?.attemptId,
          traceId: event.traceId ? String(event.traceId) : undefined,
          turnId: event.turnId ? String(event.turnId) : undefined,
          consumedToolCallIds: consumed,
        });
        break;
      }
      case SessionEventType.StreamRecoveryAnchorCreated: {
        const payload = event.payload as StreamRecoveryAnchorPayload;
        // An anchor for a committed tool result is exactly what a resume needs. An
        // error/cancelled anchor points at a tail that was thrown away, so it is not
        // durable recovery material and must not be offered as one.
        if (payload.kind === "tool_result" && payload.anchorId) {
          durableRecoveryAnchorId = payload.anchorId;
        }
        break;
      }
      case SessionEventType.StreamRecoveryAnchorSelected: {
        const payload = event.payload as StreamRecoveryAnchorSelectedPayload | undefined;
        // Checkpoint provenance only — does NOT settle the tool result or advance queue
        if (payload?.anchorId) {
          durableRecoveryAnchorId = payload.anchorId;
        }
        break;
      }
      case SessionEventType.StreamRecoveryBlocked: {
        lastBlockedIndex = index;
        break;
      }
      case SessionEventType.ToolCallStarted: {
        provenance = worseTurnCommitProvenance(provenance, "TOOL_EXECUTION_COMMITTED");
        break;
      }
      case SessionEventType.ToolCallResult: {
        provenance = worseTurnCommitProvenance(provenance, "TOOL_RESULT_COMMITTED");
        const payload = event.payload as { toolCallId?: string; attemptId?: string } | undefined;
        committedTools.push({
          toolCallId: payload?.toolCallId,
          attemptId: payload?.attemptId,
          index,
        });
        break;
      }
      case SessionEventType.StreamingToolLedgerUpdated: {
        const payload = event.payload as StreamingToolLedgerPayload;
        const fact = payload.status ? ledgerStatusProvenance(payload.status) : undefined;
        provenance = worseTurnCommitProvenance(provenance, fact);
        if (payload.status === "tool_result_committed") {
          if (payload.recoveryAnchorId) {
            durableRecoveryAnchorId = payload.recoveryAnchorId;
          }
          committedTools.push({
            toolCallId: payload.toolCallId ? String(payload.toolCallId) : undefined,
            anchorId: payload.recoveryAnchorId,
            attemptId: payload.attemptId,
            index,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  // Pass 2: Verify downstream model execution completion for each model request
  // strictly within its own bounded interval (ending before the next ModelRequest)
  for (const req of modelRequests) {
    for (let i = req.index + 1; i < req.endIndex; i += 1) {
      const ev = events[i];
      if (!ev) continue;
      // ModelStreaming is NOT terminal completion.
      // Generic ToolCallStarted or ToolCallResult is NOT terminal completion.
      // Only authoritative terminal events within the request interval prove completion:
      if (
        ev.type === SessionEventType.ModelComplete ||
        ev.type === SessionEventType.TurnComplete
      ) {
        const p = ev.payload as {
          requestId?: string;
          attemptId?: string;
          settlementReceipt?: { toolCallIds?: string[]; toolCallId?: string };
        } | undefined;
        // Event envelope check: if envelope identifiers are present, enforce correlation
        if (ev.traceId && req.traceId && String(ev.traceId) !== String(req.traceId)) {
          continue;
        }
        if (ev.turnId && req.turnId && String(ev.turnId) !== String(req.turnId)) {
          continue;
        }
        // Payload identifier checks
        if (p?.requestId && req.requestId && p.requestId !== req.requestId) {
          continue;
        }
        if (p?.attemptId && req.attemptId && p.attemptId !== req.attemptId) {
          continue;
        }
        // If settlementReceipt was written to ModelComplete by host producer, collect tool call IDs
        if (p?.settlementReceipt) {
          if (Array.isArray(p.settlementReceipt.toolCallIds)) {
            for (const id of p.settlementReceipt.toolCallIds) {
              req.consumedToolCallIds.add(String(id));
            }
          }
          if (p.settlementReceipt.toolCallId) {
            req.consumedToolCallIds.add(String(p.settlementReceipt.toolCallId));
          }
        }
        req.hasTerminalCompletion = true;
        req.completionIndex = i;
        break;
      }
    }
  }

  // Determine settlement per committed tool
  const settledToolIds = new Map<string, number>(); // toolCallId -> settledAtIndex
  let lastSettlementIndex = -1;

  for (const tool of committedTools) {
    if (!tool.toolCallId) continue;
    for (const req of modelRequests) {
      if (req.index <= tool.index) continue; // ModelRequest must come AFTER tool committed
      // Episode verification:
      // If tool specifies attemptId, req must not have missing attempt identity (RED control C)
      if (tool.attemptId && !req.attemptId) {
        continue;
      }
      // If both specify attemptId, they must match
      if (tool.attemptId && req.attemptId && tool.attemptId !== req.attemptId) {
        continue;
      }
      // Exact toolCallId match
      if (!req.consumedToolCallIds.has(tool.toolCallId)) {
        continue;
      }
      // Must have authoritative downstream execution completion within its own bounded interval
      if (req.hasTerminalCompletion && req.completionIndex !== undefined) {
        settledToolIds.set(tool.toolCallId, req.completionIndex);
        lastSettlementIndex = Math.max(lastSettlementIndex, req.completionIndex);
        break;
      }
    }
  }

  // Authoritative settlement check across all committed tool results
  let allToolsSettled = committedTools.length > 0;
  let hasUnsettledTools = false;
  for (const tool of committedTools) {
    if (!tool.toolCallId) {
      hasUnsettledTools = true;
      allToolsSettled = false;
      continue;
    }
    const settledAt = settledToolIds.get(tool.toolCallId);
    if (settledAt === undefined || settledAt <= tool.index) {
      hasUnsettledTools = true;
      allToolsSettled = false;
    }
  }

  const awaitingToolResultReconciliation =
    provenance === "TOOL_RESULT_COMMITTED" && hasUnsettledTools;

  let reconciliationState: ReconciliationState | undefined;
  if (provenance !== undefined) {
    if (provenance === "UNKNOWN_SIDE_EFFECT") {
      reconciliationState = "unknown";
    } else if (lastBlockedIndex > -1 && lastBlockedIndex > lastSettlementIndex) {
      reconciliationState = "failed";
    } else if (allToolsSettled) {
      reconciliationState = "completed";
    } else if (
      provenance === "TOOL_RESULT_COMMITTED" ||
      provenance === "TOOL_EXECUTION_COMMITTED" ||
      provenance === "PARTIAL_TOOL_CALL" ||
      committedTools.length > 0
    ) {
      reconciliationState = "pending";
    } else {
      reconciliationState = "none";
    }
  }

  return {
    ...(provenance !== undefined ? { commitProvenance: provenance } : {}),
    ...(durableRecoveryAnchorId !== undefined ? { durableRecoveryAnchorId } : {}),
    ...(awaitingToolResultReconciliation ? { awaitingToolResultReconciliation: true } : {}),
    ...(reconciliationState !== undefined ? { reconciliationState } : {}),
  };
}


