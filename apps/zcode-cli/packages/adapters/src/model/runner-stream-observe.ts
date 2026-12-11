import type { ModelStreamEvent } from "@zcode/contracts";
import type { TurnCommitProvenance } from "@zcode/shared";

export function observeVisibleStreamEvent(
  event: ModelStreamEvent,
  elapsed: number,
): { contentMs?: number; textMs?: number; outputCommitted: boolean; prose: TurnCommitProvenance } {
  switch (event.type) {
    case "text_delta":
      return { contentMs: elapsed, textMs: event.text ? elapsed : undefined, outputCommitted: true, prose: "PARTIAL_TEXT" };
    case "reasoning_delta":
      return { contentMs: elapsed, outputCommitted: true, prose: "PARTIAL_REASONING" };
    case "tool_input_delta":
      return { contentMs: elapsed, outputCommitted: true, prose: "PARTIAL_TOOL_CALL" };
    case "tool_call":
      return { contentMs: elapsed, outputCommitted: true, prose: "COMPLETE_TOOL_CALL_NOT_EXECUTED" };
    case "text_start":
    case "reasoning_start":
    case "tool_input_start":
      return { contentMs: elapsed, outputCommitted: false, prose: "NO_OUTPUT" };
    case "compact_stream_boundary":
      return {
        contentMs: event.boundary === "provider_content_block_start" ? elapsed : undefined,
        outputCommitted: event.boundary === "provider_content_block_stop" || event.boundary === "inferred_content_block_stop",
        prose: event.boundary === "provider_content_block_start" ? "NO_OUTPUT" : "PARTIAL_TEXT",
      };
    default:
      return { outputCommitted: false, prose: "NO_OUTPUT" };
  }
}
