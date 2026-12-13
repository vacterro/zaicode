import { isThoughtLevelOff } from "@zcode/shared/model-selection";

import { zaicodeInvalidRequestVerdictFor } from "./zaicodeInvalidRequestRecovery.js";
import { zaicodeRouteReasoningLevels, type FallbackView } from "./zaicodeModelFallback.js";
import { zaicodeInvalidRequestFailure } from "./zaicodeRetrySafety.js";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";
import type { ZaicodeReplayRecoveryPlan } from "./zaicodeReplayRecovery.js";

export interface ZaicodeRepairedPayload {
  readonly modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel?: string } };
  readonly toolDisallowlist?: readonly string[];
  readonly toolAllowlist?: readonly string[];
  readonly mutated: boolean;
  readonly mutationReason?: string;
}

const NOT_REPAIRABLE: ZaicodeRepairedPayload = {
  mutated: false,
  mutationReason: "No safe in-place repair for this defect on current route; requires route switch",
};

/** The route whose request was refused. */
function failedRoute(brief: ZaicodeSessionBrief): { providerId: string; modelId: string } | null {
  const slash = brief.model?.indexOf("/") ?? -1;
  const providerId = brief.failure?.providerId ?? (slash > 0 ? brief.model!.slice(0, slash) : undefined);
  const modelId = brief.failure?.modelId ?? (slash > 0 ? brief.model!.slice(slash + 1) : undefined);
  return providerId && modelId ? { providerId, modelId } : null;
}

/**
 * The level to send instead. Only a level the catalog lists can be sent at all: the engine refuses
 * any other before the provider sees it. The provider's own list of accepted values comes first,
 * then the model's "does not think" mark.
 */
function acceptedReasoningLevel(levels: readonly string[], refusal: string): string | undefined {
  const offered = /\b(?:supported|allowed|accepted|valid|permitted) (?:values|levels|options)\b(.*)/is.exec(refusal)?.[1];
  const named = offered
    ? levels.filter((level) => !isThoughtLevelOff(level) && offered.toLowerCase().split(/[^a-z0-9_-]+/).includes(level.toLowerCase()))
    : [];
  return named.at(-1) ?? levels.find(isThoughtLevelOff);
}

/**
 * What may be changed in the refused request without changing the work: the reasoning level. The
 * rest of the request (tools, limits, other options) is not ours to drop, so another model is the
 * answer there. Without the catalog nothing can be proven and nothing is repaired.
 */
export function computeZaicodeRepairedPayload(
  brief: ZaicodeSessionBrief,
  _plan: Extract<ZaicodeReplayRecoveryPlan, { action: "repair" }>,
  view: FallbackView | null | undefined,
): ZaicodeRepairedPayload {
  const failure = brief.failure;
  const rootCause = zaicodeInvalidRequestVerdictFor(brief)?.classification.rootCause;
  const refusal = failure?.providerErrorMessage ?? failure?.reason ?? "";
  const reasoningRefused =
    rootCause === "UNSUPPORTED_REASONING_MODE" ||
    failure?.providerFailureClass === "UNSUPPORTED_REASONING_MODE" ||
    (rootCause === "UNSUPPORTED_REQUEST_PARAMETER" &&
      (/(?:reasoning|thinking)[_ ]?(?:effort|mode|budget|parameter|option)/i.test(refusal) ||
        /unsupported (?:parameter|value).*(?:reasoning|thinking)/i.test(refusal)));
  const route = failedRoute(brief);
  if (!reasoningRefused || !route) return NOT_REPAIRABLE;
  const reasoningLevel = acceptedReasoningLevel(zaicodeRouteReasoningLevels(view, route) ?? [], refusal);
  if (!reasoningLevel) return NOT_REPAIRABLE;
  return {
    modelSelection: { ...route, options: { reasoningLevel } },
    mutated: true,
    mutationReason: `Reasoning level changed to ${reasoningLevel}`,
  };
}

/**
 * A repair is sent once. When nothing can be corrected in place, or the corrected request was
 * refused in the same way, the next step is another model: the plan used to end here in silence,
 * and repeating the same correction would only be refused again.
 */
export function zaicodeRepairNeedsRoute(
  brief: ZaicodeSessionBrief,
  plan: ZaicodeReplayRecoveryPlan,
  view: FallbackView | null | undefined,
): boolean {
  if (plan.action !== "repair") return false;
  const spent = zaicodeInvalidRequestFailure(brief.sessionId);
  if (plan.fingerprint && spent?.fingerprint === plan.fingerprint) return true;
  return !computeZaicodeRepairedPayload(brief, plan, view).mutated;
}
