import type { AutoCompactDecision } from "../../compact/policy.js";

/**
 * Non-secret diagnostics for the actual compaction decision. The window, the explicit
 * ceiling and its source are all reported so a live session can prove which policy ran
 * instead of only that a compact happened.
 */
export function autoCompactDecisionLogContext(decision: AutoCompactDecision) {
  return {
    bufferTokens: decision.bufferTokens,
    contextWindow: decision.contextWindow,
    contextWindowSource: decision.contextWindowSource,
    effectiveContextWindow: decision.effectiveContextWindow,
    estimatedTokenCount: decision.estimatedTokenCount,
    inputBudgetTokens: decision.effectiveContextWindow,
    maxOutputTokens: decision.maxOutputTokens,
    modelContextBudgetStrategy: decision.modelContextBudgetStrategy,
    outputReserveTokens: decision.outputReserveTokens,
    providerBaseTokenCount: decision.providerBaseTokenCount,
    providerCacheReadTokens: decision.providerCacheReadTokens,
    providerCacheWriteTokens: decision.providerCacheWriteTokens,
    providerContextUsageTokenCount: decision.providerContextUsageTokenCount,
    providerIncrementalTokenCount: decision.providerIncrementalTokenCount,
    providerOutputTokens: decision.providerOutputTokens,
    threshold: decision.threshold,
    thresholdPercent: decision.thresholdPercent,
    tokenCount: decision.tokenCount,
    tokenSource: decision.tokenSource,
    zaicodeCeilingSource: decision.zaicodeCeilingSource,
    zaicodeCeilingTokens: decision.zaicodeCeilingTokens,
  };
}
