/**
 * Observation vocabulary for tool-lifecycle latency accounting.
 *
 * Why this exists: a `toolCall` row already records `startedAt`/`endedAt`, and
 * the TTFT record (`localTtft.ts`) closes ingress -> first output. Neither
 * answers the question an operator asks after a two-hour session: "35 tools
 * ran for 17.9 s -- where did the other 2.5 hours go?"
 *
 * The vocabulary is closed on purpose. Every millisecond is either a named
 * stage or explicitly `unattributed`; provider-internal time the host never
 * exposes stays unattributed instead of being folded into a neighbouring
 * stage.
 */

/** Closed stage vocabulary. `unattributed` is a first-class stage, not an error. */
export const TOOL_LATENCY_STAGES = [
  "ingress_to_admission",
  "admission_to_dispatch",
  "dispatch_to_first_output",
  "provider_streaming",
  "provider_request",
  "context_compaction",
  "output_to_tool_admission",
  "tool_execution",
  "tool_batch_wait",
  "tool_result_serialization",
  "tool_result_persistence",
  "result_delivery_wait",
  "awaiting_next_request",
  "cancellation_pending",
  "background_execution",
  "unattributed",
] as const;
export type ToolLatencyStage = (typeof TOOL_LATENCY_STAGES)[number];

export type ToolLatencyMark =
  | { kind: "ingress"; at: number }
  | { kind: "admission"; at: number }
  | { kind: "provider_dispatch"; at: number }
  | { kind: "first_output"; at: number }
  | { kind: "tool_queued"; at: number; toolId: string }
  | { kind: "tool_started"; at: number; toolId: string; mutation?: boolean }
  | { kind: "tool_ended"; at: number; toolId: string }
  /** The runtime took this result up after the rest of its batch settled. */
  | { kind: "tool_result_collected"; at: number; toolId: string }
  | { kind: "tool_result_serialized"; at: number; toolId: string }
  | { kind: "tool_result_persisted"; at: number; toolId: string }
  | { kind: "tool_result_delivered"; at: number; toolId: string }
  | {
      kind: "cancel_requested";
      at: number;
      initiator: "operator" | "watchdog" | "provider" | "host";
    }
  | { kind: "cancel_acknowledged"; at: number }
  | { kind: "background_entered"; at: number; toolId: string }
  | { kind: "background_returned"; at: number; toolId: string }
  | { kind: "transcript_boundary"; at: number }
  | { kind: "observed_interval"; at: number; end: number; stage: ToolLatencyStage }
  | { kind: "turn_end"; at: number };

export type ToolLatencyViolationCode =
  | "NON_MONOTONIC"
  | "DUPLICATE_DISPATCH"
  | "TOOL_ENDED_BEFORE_START"
  | "RESULT_BEFORE_TERMINAL"
  | "DELIVERY_BEFORE_SERIALIZATION"
  | "CANCEL_ACK_WITHOUT_REQUEST"
  | "TURN_ENDED_WITH_OPEN_TOOL"
  | "TOOL_RESULT_UNDELIVERED"
  /** The source records no result-delivery timestamp at all; one structural finding per turn. */
  | "DELIVERY_NOT_RECORDED";

export interface ToolLatencyViolation {
  code: ToolLatencyViolationCode;
  at: number;
  detail: string;
  toolId?: string;
}

export interface ToolLatencyInterval {
  stage: ToolLatencyStage;
  start: number;
  end: number;
  toolId?: string;
}

export interface ToolLatencyStageTotal {
  stage: ToolLatencyStage;
  ms: number;
  /** Fraction of the turn's elapsed time; 0 for an empty turn. */
  share: number;
}

export interface ToolLatencyTurnLedger {
  /** First mark of the turn. */
  start: number;
  /** `turn_end` when it was observed, otherwise the newest mark. */
  end: number;
  /** True only when a `turn_end` mark closed the turn. */
  closed: boolean;
  intervals: readonly ToolLatencyInterval[];
  /** Dead time no recorded stage covers. Never silently reassigned. */
  unattributedMs: number;
  attributedMs: number;
  toolExecutionMs: number;
  /** Completed operation spans before wall-time overlap is removed. */
  toolExecutions: readonly ToolLatencyInterval[];
  /** `attributedMs / (end - start)`, 0 when the turn has no duration. */
  coverage: number;
  /** Per-turn breakdown, largest stage first. */
  stageTotals: readonly ToolLatencyStageTotal[];
  tools: readonly string[];
  violations: readonly ToolLatencyViolation[];
}

/**
 * Stage a gap inherits from the mark that opened it.
 *
 * A mark that opens a measured span (`tool_started`, `tool_ended`, ...) is not
 * mapped here: the gap immediately after it is the tool's own span, so an
 * unmapped kind falls through to `unattributed` rather than borrowing a
 * neighbouring stage.
 */
export function stageAfter(mark: ToolLatencyMark | undefined): ToolLatencyStage {
  switch (mark?.kind) {
    case "ingress":
      return "ingress_to_admission";
    case "admission":
      return "admission_to_dispatch";
    case "provider_dispatch":
      return "dispatch_to_first_output";
    case "first_output":
    case "tool_queued":
      return "output_to_tool_admission";
    case "tool_result_delivered":
    case "background_returned":
    case "cancel_acknowledged":
      return "awaiting_next_request";
    case "cancel_requested":
      return "cancellation_pending";
    case "background_entered":
      return "background_execution";
    default:
      return "unattributed";
  }
}
