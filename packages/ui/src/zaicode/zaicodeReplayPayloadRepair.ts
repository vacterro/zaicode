import { zaicodeInvalidRequestVerdictFor } from "./zaicodeInvalidRequestRecovery.js";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";
import type { ZaicodeReplayRecoveryPlan } from "./zaicodeReplayRecovery.js";

export interface ZaicodeRepairedPayload {
  readonly modelSelection?: { providerId: string; modelId: string; options?: { reasoningLevel?: string } };
  readonly toolDisallowlist?: readonly string[];
  readonly toolAllowlist?: readonly string[];
  readonly mutated: boolean;
  readonly mutationReason?: string;
}

export function computeZaicodeRepairedPayload(
  brief: ZaicodeSessionBrief,
  _plan: Extract<ZaicodeReplayRecoveryPlan, { action: "repair" }>,
): ZaicodeRepairedPayload {
  const failure = brief.failure;
  const invalidVerdict = zaicodeInvalidRequestVerdictFor(brief);
  const rootCause = invalidVerdict?.classification.rootCause;
  const errorMsg = (failure?.providerErrorMessage ?? failure?.reason ?? "").toLowerCase();

  const isReliableReasoningDefect =
    rootCause === "UNSUPPORTED_REASONING_MODE" ||
    failure?.providerFailureClass === "UNSUPPORTED_REASONING_MODE" ||
    (rootCause === "UNSUPPORTED_REQUEST_PARAMETER" &&
      (/(?:reasoning|thinking)[_ ]?(?:effort|mode|budget|parameter|option)/i.test(errorMsg) ||
       /unsupported (?:parameter|value).*(?:reasoning|thinking)/i.test(errorMsg)));

  if (isReliableReasoningDefect) {
    let providerId = failure?.providerId;
    let modelId = failure?.modelId;
    if (!providerId || !modelId) {
      if (brief.model && brief.model.includes("/")) {
        const slashIdx = brief.model.indexOf("/");
        providerId = providerId ?? brief.model.slice(0, slashIdx);
        modelId = modelId ?? brief.model.slice(slashIdx + 1);
      } else if (brief.model) {
        modelId = modelId ?? brief.model;
        providerId = providerId ?? "default";
      }
    }
    if (providerId && modelId) {
      return {
        modelSelection: {
          providerId,
          modelId,
          options: {
            reasoningLevel: "off",
          },
        },
        mutated: true,
        mutationReason: "Turned off unsupported reasoningLevel parameter",
      };
    }
  }

  if (rootCause === "UNSUPPORTED_REQUEST_PARAMETER") {
    let providerId = failure?.providerId;
    let modelId = failure?.modelId;
    if (!providerId && brief.model && brief.model.includes("/")) {
      const slashIdx = brief.model.indexOf("/");
      providerId = brief.model.slice(0, slashIdx);
      modelId = modelId ?? brief.model.slice(slashIdx + 1);
    }
    if (providerId && modelId) {
      return {
        modelSelection: {
          providerId,
          modelId,
          options: {},
        },
        mutated: true,
        mutationReason: "Cleared unsupported model options",
      };
    }
  }

  return {
    mutated: false,
    mutationReason: "No safe in-place repair for this defect on current route; requires route switch",
  };
}

