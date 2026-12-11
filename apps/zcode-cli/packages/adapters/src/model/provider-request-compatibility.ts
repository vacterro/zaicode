import type { JsonObject } from "@zcode/model-option-map";

/**
 * T-589: provider-specific request compatibility at the serialization boundary.
 *
 * The shared model-option maps are declarative and can be overlaid by wildcard
 * rules, personal rules or future capability data. A strict provider such as
 * Mistral's OpenAI-compatible endpoint rejects any field it does not document
 * (`thinking: Extra inputs are not permitted`), so the final JSON body must be
 * checked against the provider family that will actually receive it. The body
 * is filtered after every declarative patch and before the physical send, so a
 * rule regression cannot leak GLM/Z.ai-only fields into a Mistral request.
 */

export interface ProviderRequestFacts {
  readonly providerId: string;
  readonly providerKind: string;
  readonly baseURL?: string;
  readonly modelId: string;
}

export interface ProviderRequestCompatibilityResult {
  readonly body: JsonObject;
  readonly removed: readonly string[];
}

const MISTRAL_HOST = "api.mistral.ai";

/** Documented `reasoning_effort` values per Mistral-hosted model family. */
const MISTRAL_REASONING_EFFORT: ReadonlyArray<{
  readonly model: RegExp;
  readonly values: ReadonlySet<string>;
}> = [
  { model: /^mistral-large-4-0(?:$|[-.:/[])/, values: new Set(["low", "medium", "high"]) },
  { model: /^mistral-small-2603(?:$|[-.:/[])/, values: new Set(["high", "none"]) },
  { model: /^mistral-medium-3-5(?:$|[-.:/[])/, values: new Set(["high", "none"]) },
  { model: /^zai-glm-5-3(?:-flash)?(?:$|[-.:/[])/, values: new Set(["low", "high", "max"]) },
];

function hostOf(baseURL: string | undefined): string | undefined {
  if (!baseURL) return undefined;
  try {
    return new URL(baseURL).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Provider/transport identity, never a model-id prefix on its own. */
export function isMistralRequestBody(facts: ProviderRequestFacts): boolean {
  return hostOf(facts.baseURL) === MISTRAL_HOST;
}

/**
 * The `reasoning_effort` value this exact Mistral model documents, or
 * `undefined` when the model is unknown (a `-latest` alias is unknown too).
 * Unknown never means "all values are fine": the field is dropped instead.
 */
export function mistralReasoningEffortAllowed(modelId: string, value: string): boolean {
  const family = MISTRAL_REASONING_EFFORT.find((entry) => entry.model.test(modelId));
  return family?.values.has(value) ?? false;
}

/**
 * Remove request fields the target provider does not document. Returns a body
 * copy plus the removed key names for safe diagnostics; values and credentials
 * are never logged.
 */
export function applyProviderRequestCompatibility(
  body: JsonObject,
  facts: ProviderRequestFacts,
): ProviderRequestCompatibilityResult {
  if (!isMistralRequestBody(facts)) {
    return { body, removed: [] };
  }
  const next: Record<string, unknown> = { ...body };
  const removed: string[] = [];
  for (const key of ["thinking", "enable_thinking", "reasoning"] as const) {
    if (key in next) {
      delete next[key];
      removed.push(key);
    }
  }
  if ("reasoning_effort" in next) {
    const value = typeof next.reasoning_effort === "string" ? next.reasoning_effort : "";
    if (!mistralReasoningEffortAllowed(facts.modelId, value)) {
      delete next.reasoning_effort;
      removed.push("reasoning_effort");
    }
  }
  if ("max_completion_tokens" in next) {
    // Mistral documents `max_tokens`; the OpenAI alias is not part of its
    // accepted schema. Preserve the caller's budget under the documented name.
    if (!("max_tokens" in next)) next.max_tokens = next.max_completion_tokens;
    delete next.max_completion_tokens;
    removed.push("max_completion_tokens");
  }
  return { body: next as JsonObject, removed };
}
