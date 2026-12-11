import type { AutoCompactContextWindowSource, AutoCompactPolicyConfig } from "../../compact/policy.js";
import {
  resolveZaicodeCompactCeilingPolicy,
  zaicodeCompactContextWindowFromCeiling,
} from "../../compact/zaicode-context-ceiling.js";
import { resolveNormalRequestMaxOutputTokens } from "./model-token-limits.js";

/**
 * Builds the policy config the runtime actually hands to `shouldAutoCompact`.
 *
 * The previous shape spread `this.config.compact` AFTER the model-derived window, so any
 * configured `contextWindow` silently replaced it. Here the fields are ordered explicitly:
 * the planning window is the smaller of the configured window and the provider-reported
 * model window, then an explicit ZAICODE ceiling (if the operator selected one) lowers it
 * further. An unset ceiling leaves the model window authoritative.
 */
export function buildAgentAutoCompactPolicyConfig(input: {
  runtimeCompactionConfig?: AutoCompactPolicyConfig;
  modelContextWindow?: number;
  modelMaxOutputTokens?: number;
  modelContextBudgetStrategy?: "legacy" | "preflight-v1";
}): AutoCompactPolicyConfig {
  const runtimeWindow = input.runtimeCompactionConfig?.contextWindow;
  const metadataWindow = input.modelContextWindow;
  const runtimeUsable = isUsableWindow(runtimeWindow);
  const metadataUsable = isUsableWindow(metadataWindow);
  const candidateWindows = [runtimeWindow, metadataWindow].filter(isUsableWindow);
  const baseWindow = candidateWindows.length > 0 ? Math.min(...candidateWindows) : undefined;
  const ceiling = resolveZaicodeCompactCeilingPolicy();
  const contextWindow = zaicodeCompactContextWindowFromCeiling(baseWindow, ceiling.ceilingTokens);
  // Report the source of the window that actually won the min(), not merely the first one set.
  const baseWindowSource: AutoCompactContextWindowSource = runtimeUsable && metadataUsable
    ? runtimeWindow <= metadataWindow
      ? "runtime_config"
      : "model_metadata"
    : runtimeUsable
      ? "runtime_config"
      : metadataUsable
        ? "model_metadata"
        : "fallback_default";
  const contextWindowSource: AutoCompactContextWindowSource =
    ceiling.ceilingTokens !== null && baseWindow !== undefined && ceiling.ceilingTokens < baseWindow
      ? "explicit_ceiling"
      : baseWindowSource;

  return {
    ...input.runtimeCompactionConfig,
    contextWindow,
    contextWindowSource,
    zaicodeCeilingTokens: ceiling.ceilingTokens,
    zaicodeCeilingSource: `${ceiling.source}: ${ceiling.detail}`,
    maxOutputTokens: resolveNormalRequestMaxOutputTokens({
      modelMaxOutputTokens: input.modelMaxOutputTokens,
    }),
    modelContextBudgetStrategy: input.modelContextBudgetStrategy,
  };
}

function isUsableWindow(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}
