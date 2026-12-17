import { completeNewModelSelection, isOfficialGlmAccountProviderId, type ModelSelection } from "@zcode/provider";
import {
  pickZaicodeFallbackRoute,
  selectNextEligibleComboModel,
  type RouteHealthState,
  type FallbackRouteCapabilityRequirements,
  type ZaicodeFailedRoute,
  type ZaicodeFallbackView,
} from "@zcode/shared";

/**
 * ZAICODE model fallback: official GLM providers (`account:zai-*` /
 * `account:bigmodel-*`, account/plan based) are never the default and never a
 * dead end. When a session hits a quota/limit wall, the work moves to the operator's own
 * fallback models in their order, or to any free model when none are set. It never moves to a
 * paid one (`pickZaicodeFallbackRoute`).
 */
export const ZAICODE_FALLBACK_QUOTA_KINDS: ReadonlySet<string> = new Set([
  "model-exhausted",
  "daily-exhausted",
  "provider-limited",
  "concurrent-limit",
]);

export type { FallbackRouteCapabilityRequirements };

export const isOfficialGlmProvider = isOfficialGlmAccountProviderId;

export interface FallbackView extends ZaicodeFallbackView {
  readonly preferredSelection?: { readonly providerId: string; readonly modelId: string };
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

/** A failed route as the session briefs write it: `provider/model`, a bare model or a provider. */
function readFailedRoute(view: FallbackView, exclude: string): ZaicodeFailedRoute {
  // Model ids carry slashes of their own ("deepseek/deepseek-…-free"), so the list decides first.
  if (view.providers.some((provider) => provider.models.some((model) => model.modelId === exclude))) {
    return { modelId: exclude };
  }
  const slash = exclude.indexOf("/");
  return slash > 0
    ? { providerId: exclude.slice(0, slash), modelId: exclude.slice(slash + 1) }
    : { providerId: exclude };
}

/** Where a session goes when `exclude` failed it; null when no free model can take the work. */
export function pickZaicodeFallbackModel(
  view: FallbackView | null,
  exclude?: string | ZaicodeFailedRoute,
  now = Date.now(),
  requirements?: FallbackRouteCapabilityRequirements,
): { providerId: string; modelId: string } | null {
  if (!view) return null;
  return pickZaicodeFallbackRoute(view, {
    exclude: typeof exclude === "string" ? readFailedRoute(view, exclude) : exclude,
    now,
    requirements,
  });
}
