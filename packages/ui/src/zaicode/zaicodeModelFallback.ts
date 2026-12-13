import { completeNewModelSelection, isOfficialGlmAccountProviderId, type ModelSelection } from "@zcode/provider";
import {
  pickZaicodeFallbackPool,
  providerQuotaCircuit,
  getRouteHealth,
  selectNextEligibleComboModel,
  ZAICODE_FAILOVER_POOL_ORDER,
  type RouteHealthState,
  type FallbackRouteCapabilityRequirements,
} from "@zcode/shared";

/**
 * ZAICODE model fallback: official GLM providers (`account:zai-*` /
 * `account:bigmodel-*`, account/plan based) are never the default and never a
 * dead end. When a session on GLM or OpenCode Go hits a quota/limit wall, the composer
 * switches to the next usable model in priority order:
 * OpenCode Go -> SAIOPP -> SAIFREN -> preferred / other usable route.
 */
export const ZAICODE_FALLBACK_QUOTA_KINDS: ReadonlySet<string> = new Set([
  "model-exhausted",
  "daily-exhausted",
  "provider-limited",
  "concurrent-limit",
]);

export { ZAICODE_FAILOVER_POOL_ORDER, type FallbackRouteCapabilityRequirements };

export const isOfficialGlmProvider = isOfficialGlmAccountProviderId;

export interface FallbackModelCandidate {
  readonly modelId: string;
  readonly config?: any;
}

export interface FallbackView {
  readonly preferredSelection?: { readonly providerId: string; readonly modelId: string };
  readonly providers: readonly {
    readonly providerId: string;
    readonly models: readonly FallbackModelCandidate[];
  }[];
}

/** The reasoning levels the catalog lists for a route; null when the catalog does not know it. */
export function zaicodeRouteReasoningLevels(
  view: FallbackView | null | undefined,
  route: { readonly providerId: string; readonly modelId: string },
): readonly string[] | null {
  const levels: unknown = view?.providers
    .find((provider) => provider.providerId === route.providerId)
    ?.models.find((model) => model.modelId === route.modelId)?.config?.optionSpecs?.reasoningLevel?.values;
  return Array.isArray(levels) ? levels.filter((level) => typeof level === "string") : null;
}

/**
 * A route ready to be sent. The engine refuses a selection without a reasoning level before the
 * provider sees it, so a bare provider/model pair would only trade one failure for another.
 */
export function completeZaicodeRoute(
  view: FallbackView | null | undefined,
  route: { readonly providerId: string; readonly modelId: string },
): ModelSelection {
  const levels = zaicodeRouteReasoningLevels(view, route);
  const bare = { providerId: route.providerId, modelId: route.modelId };
  if (!levels?.length) return bare;
  const catalog = {
    providers: [
      {
        providerId: route.providerId,
        models: [
          { modelId: route.modelId, config: { optionSpecs: { reasoningLevel: { values: levels } } } },
        ],
      },
    ],
  };
  return completeNewModelSelection(catalog, bare) ?? { ...bare, options: { reasoningLevel: levels[0]! } };
}

export function isCandidateCapabilityCompatible(
  model: FallbackModelCandidate,
  requirements?: FallbackRouteCapabilityRequirements,
): boolean {
  if (!requirements) return true;
  const props = model.config?.properties;
  const specs = model.config?.optionSpecs;
  if (requirements.requiresToolCall && props?.supportsToolCall !== true) return false;
  if (requirements.requiresJsonSchema && props?.supportsJsonSchemaOutput !== true) return false;
  if (requirements.minContextWindow && (typeof props?.contextWindow !== "number" || props.contextWindow < requirements.minContextWindow)) return false;
  if (requirements.requiresImage && props?.inputFormat?.supportsImage !== true) return false;
  if (requirements.requiresVideo && props?.inputFormat?.supportsVideo !== true) return false;
  if (requirements.requiresAudio && props?.inputFormat?.supportsAudio !== true) return false;
  if (requirements.requiresPdf && props?.inputFormat?.supportsPdf !== true) return false;
  if (requirements.requiresReasoning) {
    const levels = specs?.reasoningLevel?.values;
    if (!Array.isArray(levels) || levels.length === 0) return false;
    const hasThinking = levels.some((lvl: string) => lvl !== "off" && lvl !== "none" && lvl !== "disabled");
    if (!hasThinking) return false;
  }
  return true;
}

/**
 * Picks the next eligible model within a 9router combo or advances to another eligible route
 * using the router-aware circuit breaker.
 */
export function pickZaicodeRouterComboFailover(params: {
  comboId: string;
  comboModels: readonly string[];
  currentModelId?: string;
  routerUrl?: string;
  now?: number;
}): {
  modelId: string | null;
  state: RouteHealthState;
  reason: string;
  allInCooldown: boolean;
  earliestProbeAt: number | null;
} {
  const selection = selectNextEligibleComboModel({
    models: params.comboModels,
    comboId: params.comboId,
    routerUrl: params.routerUrl,
    currentModelId: params.currentModelId,
    now: params.now,
  });

  return {
    modelId: selection.selectedModelId,
    state: selection.state,
    reason: selection.reason,
    allInCooldown: selection.allInCooldown,
    earliestProbeAt: selection.earliestProbeAt,
  };
}

/**
 * Operational priority: OpenCode Go -> SAIOPP -> SAIFREN.
 *
 * `exclude` can be an entire providerId or a specific `{ providerId, modelId }` route.
 * If only a model is excluded (e.g. SAIOPP under SAIRoute), sibling models under the same
 * provider (e.g. SAIFREN) remain eligible.
 */
export function pickZaicodeFallbackModel(
  view: FallbackView | null,
  exclude?: string | { providerId?: string; modelId?: string },
  now = Date.now(),
  pools?: readonly string[],
  requirements?: FallbackRouteCapabilityRequirements,
): { providerId: string; modelId: string } | null {
  if (!view || !view.providers || view.providers.length === 0) return null;
  const effectiveView: FallbackView = view;
  let excludeProviderId: string | undefined;
  let excludeModelId: string | undefined;

  if (typeof exclude === "string") {
    const slashIndex = exclude.indexOf("/");
    if (slashIndex > 0) {
      excludeProviderId = exclude.slice(0, slashIndex);
      excludeModelId = exclude.slice(slashIndex + 1);
    } else {
      const matchesModel = effectiveView.providers.some((p) =>
        p.models.some((m) => m.modelId === exclude),
      );
      if (matchesModel) {
        excludeModelId = exclude;
      } else {
        excludeProviderId = exclude;
      }
    }
  } else if (exclude && typeof exclude === "object") {
    excludeProviderId = exclude.providerId;
    excludeModelId = exclude.modelId;
  }

  const usable = (providerId: string): boolean => {
    if (isOfficialGlmProvider(providerId)) return false;
    if (providerId === excludeProviderId && !excludeModelId) return false;
    if (providerQuotaCircuit(providerId, now)) return false;
    return true;
  };

  const providers = effectiveView.providers.filter((provider) => usable(provider.providerId));
  const effectivePools =
    pools ??
    (/opencode/i.test(excludeProviderId ?? "")
      ? ZAICODE_FAILOVER_POOL_ORDER
      : ["SAIFREN", "SAIOPP"]);

  const pool = pickZaicodeFallbackPool(providers, effectivePools, {
    excludeProviderId,
    excludeModelId,
    requirements,
    now,
  });
  if (pool) return pool;

  const preferred = effectiveView.preferredSelection;
  if (
    preferred &&
    !((!excludeProviderId || preferred.providerId === excludeProviderId) &&
      (!excludeModelId || preferred.modelId === excludeModelId)) &&
    !providerQuotaCircuit(preferred.providerId, preferred.modelId, now)
  ) {
    const preferredCandidate = providers
      .find((provider) => provider.providerId === preferred.providerId)
      ?.models.find((model) => model.modelId === preferred.modelId);
    if (preferredCandidate && isCandidateCapabilityCompatible(preferredCandidate, requirements)) {
      const health = getRouteHealth({ comboId: preferred.providerId, modelId: preferred.modelId }, now);
      if (health.state !== "QUARANTINED" && health.state !== "PERMANENTLY_INVALID" && health.state !== "COOLDOWN") {
        return { providerId: preferred.providerId, modelId: preferred.modelId };
      }
    }
  }

  for (const provider of providers) {
    const model = provider.models.find((m) => {
      if ((!excludeProviderId || provider.providerId === excludeProviderId) && m.modelId === excludeModelId) return false;
      if (provider.providerId === excludeProviderId && !excludeModelId) return false;
      if (!isCandidateCapabilityCompatible(m, requirements)) return false;
      if (providerQuotaCircuit(provider.providerId, m.modelId, now)) return false;
      const h = getRouteHealth({ comboId: provider.providerId, modelId: m.modelId }, now);
      return h.state !== "QUARANTINED" && h.state !== "PERMANENTLY_INVALID" && h.state !== "COOLDOWN";
    });
    if (model) return { providerId: provider.providerId, modelId: model.modelId };
  }
  return null;
}
