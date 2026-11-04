import { isOfficialGlmAccountProviderId } from "@zcode/provider";
import {
  pickZaicodeFallbackPool,
  providerQuotaCircuit,
  getRouteHealth,
  selectNextEligibleComboModel,
  ZAICODE_FAILOVER_POOL_ORDER,
  type RouteHealthState,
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

export { ZAICODE_FAILOVER_POOL_ORDER };

export const isOfficialGlmProvider = isOfficialGlmAccountProviderId;

interface FallbackView {
  readonly preferredSelection?: { readonly providerId: string; readonly modelId: string };
  readonly providers: readonly {
    readonly providerId: string;
    readonly models: readonly { readonly modelId: string }[];
  }[];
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
  exclude?: string | { providerId: string; modelId?: string },
  now = Date.now(),
  pools?: readonly string[],
): { providerId: string; modelId: string } | null {
  if (!view) return null;
  const excludeProviderId = typeof exclude === "string" ? exclude : exclude?.providerId;
  const excludeModelId = typeof exclude === "object" ? exclude?.modelId : undefined;

  const usable = (providerId: string): boolean => {
    if (isOfficialGlmProvider(providerId)) return false;
    if (providerId === excludeProviderId && !excludeModelId) return false;
    if (providerQuotaCircuit(providerId, now)) return false;
    return true;
  };

  const providers = view.providers.filter((provider) => usable(provider.providerId));
  const effectivePools =
    pools ??
    (/opencode/i.test(excludeProviderId ?? "")
      ? ZAICODE_FAILOVER_POOL_ORDER
      : ["SAIFREN", "SAIOPP"]);

  const pool = pickZaicodeFallbackPool(providers, effectivePools, {
    excludeProviderId,
    excludeModelId,
    now,
  });
  if (pool) return pool;

  const preferred = view.preferredSelection;
  if (
    preferred &&
    !(preferred.providerId === excludeProviderId && preferred.modelId === excludeModelId) &&
    !providerQuotaCircuit(preferred.providerId, preferred.modelId, now) &&
    providers.some(
      (provider) =>
        provider.providerId === preferred.providerId &&
        provider.models.some((model) => model.modelId === preferred.modelId),
    )
  ) {
    const health = getRouteHealth({ comboId: preferred.providerId, modelId: preferred.modelId }, now);
    if (health.state !== "QUARANTINED" && health.state !== "PERMANENTLY_INVALID" && health.state !== "COOLDOWN") {
      return { providerId: preferred.providerId, modelId: preferred.modelId };
    }
  }

  for (const provider of providers) {
    const model = provider.models.find((m) => {
      if (provider.providerId === excludeProviderId && m.modelId === excludeModelId) return false;
      if (providerQuotaCircuit(provider.providerId, m.modelId, now)) return false;
      const h = getRouteHealth({ comboId: provider.providerId, modelId: m.modelId }, now);
      return h.state !== "QUARANTINED" && h.state !== "PERMANENTLY_INVALID" && h.state !== "COOLDOWN";
    });
    if (model) return { providerId: provider.providerId, modelId: model.modelId };
  }
  return null;
}
