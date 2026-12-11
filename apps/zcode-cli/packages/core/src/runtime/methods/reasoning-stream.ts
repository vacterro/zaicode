import type { ModelReasoningContentBlock } from "../deps.js";

const DEFAULT_REASONING_STREAM_ID = "__zcode_default_reasoning__";

export function getOrCreateReasoningBlock(input: {
  id?: string;
  providerMetadata?: Record<string, unknown>;
  reasoning: ModelReasoningContentBlock[];
  reasoningById: Map<string, ModelReasoningContentBlock>;
}): ModelReasoningContentBlock {
  const id = input.id ?? DEFAULT_REASONING_STREAM_ID;
  const existing = input.reasoningById.get(id);
  if (existing) {
    return existing;
  }

  // Anthropic-compatible providers can emit thinking deltas without a
  // distinct start event. Preserve the block so later tool_result requests can
  // replay assistant thinking alongside tool_use.
  const block: ModelReasoningContentBlock = {
    type: "reasoning",
    text: "",
    providerOptions: input.providerMetadata,
    startedAt: Date.now(),
  };
  input.reasoningById.set(id, block);
  input.reasoning.push(block);
  return block;
}

export function resolvePersistedReasoningTime(
  reasoning: ModelReasoningContentBlock,
  fallbackStart: number,
  fallbackEnd: number,
): { start: number; end: number } {
  const start =
    typeof reasoning.startedAt === "number" && Number.isFinite(reasoning.startedAt)
      ? reasoning.startedAt
      : fallbackStart;
  const end = Math.max(
    start,
    typeof reasoning.endedAt === "number" && Number.isFinite(reasoning.endedAt)
      ? reasoning.endedAt
      : fallbackEnd,
  );
  return { start, end };
}
