import {
  isThoughtLevelOff,
  isZaicodeTrustedFreeRoute,
  type ModelSelection,
  zaicodeTrustedFreeModelRank,
} from "./model-selection.js";
import type { ZaicodeAgentRole } from "./zaicode-agents.js";
import { providerQuotaCircuit } from "./provider-quota-circuit.js";
import { getRouteHealth } from "./zaicode-router-circuit-breaker.js";

/**
 * ZAICODE 路由抽象（handoff MILESTONE H）。
 *
 * 这是一个窄接口：现在只把「配置的 agent 路由引用」解析成「运行时可用的一次
 * provider/model 选择」。模型池（9router combo，如 SAIFREN / SAIOPP）以
 * provider 下的模型出现，所以「选池」就是一次完整的 provider/model 选择。
 * 没有完整选择时返回 `route-unresolved`，绝不伪造执行身份。
 *
 * 只做规划与分类；真正的 provider/模型执行仍归上游 provider 架构。
 */
export const ZAICODE_ROUTE_BACKENDS = ["direct", "saifren", "sairoute", "9router"] as const;

export type ZaicodeRouteBackend = (typeof ZAICODE_ROUTE_BACKENDS)[number];

export type ZaicodeRouteFailureClassification = "none" | "route-unresolved";

export type ZaicodeRouteFallbackReason = "selection-missing";

export interface ZaicodeRoutePlanInput {
  agentId: string;
  role: ZaicodeAgentRole;
  /** agent 定义里配置的选择（意图）；这是唯一能变成执行身份的来源。 */
  configuredSelection?: ModelSelection;
  providerRef?: string;
  modelRef?: string;
  /** 持久化的路由意图标签；缺省 direct。所有值都通过配置的 provider/model（池）执行。 */
  backend?: ZaicodeRouteBackend;
}

export interface ZaicodeRoutePlan {
  requestedAgentId: string;
  requestedRole: ZaicodeAgentRole;
  backend: ZaicodeRouteBackend;
  /** 配置意图：与 resolved 分开保留，UI 禁止把配置值显示成执行值。 */
  configuredRoute: {
    selection?: ModelSelection;
    providerRef?: string;
    modelRef?: string;
  };
  resolvedSelection: ModelSelection | null;
  fallbackReason: ZaicodeRouteFallbackReason | null;
  /** 实际执行身份；未解析时为 `unresolved`。 */
  executionIdentity: string;
  failureClassification: ZaicodeRouteFailureClassification;
}

export function resolveZaicodRoutePlan(input: ZaicodeRoutePlanInput): ZaicodeRoutePlan {
  const backend = input.backend ?? "direct";
  const configuredRoute = {
    ...(input.configuredSelection ? { selection: input.configuredSelection } : {}),
    ...(input.providerRef ? { providerRef: input.providerRef } : {}),
    ...(input.modelRef ? { modelRef: input.modelRef } : {}),
  };

  // ZAICODE pool 模型：SAIFREN / SAIOPP 等是 9router 里的 combo（模型池），
  // 通过一个普通的自定义 provider（例如 SAIRoute → 9router）以「模型」形式暴露。
  // 因此所有后端都走同一条已实现路径：配置的 provider/model 选择就是池选择。
  // 旧的 saifren/sairoute/9router 值只作为历史意图保留，不再让派发失败。
  if (!input.configuredSelection) {
    // 没有完整选择就没有可执行身份；providerRef/modelRef 只是展示引用，
    // 不能合成 ModelSelection（那等于伪造执行路由）。
    return {
      requestedAgentId: input.agentId,
      requestedRole: input.role,
      backend,
      configuredRoute,
      resolvedSelection: null,
      fallbackReason: "selection-missing",
      executionIdentity: `${backend}:unresolved`,
      failureClassification: "route-unresolved",
    };
  }

  return {
    requestedAgentId: input.agentId,
    requestedRole: input.role,
    backend,
    configuredRoute,
    resolvedSelection: input.configuredSelection,
    fallbackReason: null,
    executionIdentity: `${backend}:${input.configuredSelection.providerId}/${input.configuredSelection.modelId}`,
    failureClassification: "none",
  };
}

/** 队列/派发失败原因的统一投影；路由未解析时返回稳定分类文本。 */
export function describeZaicodRouteFailure(plan: ZaicodeRoutePlan, agentName: string): string {
  if (plan.failureClassification === "none") return "";
  return `route-unresolved: agent '${agentName}' has no usable model selected`;
}

export interface FallbackRouteCapabilityRequirements {
  readonly requiresToolCall?: boolean;
  readonly requiresImage?: boolean;
  readonly requiresVideo?: boolean;
  readonly requiresAudio?: boolean;
  readonly requiresPdf?: boolean;
  readonly requiresJsonSchema?: boolean;
  readonly requiresReasoning?: boolean;
  readonly minContextWindow?: number;
}

/** How many fallback models the operator can line up, tried from the first to the last. */
export const ZAICODE_FALLBACK_LEVELS = 3;

export interface ZaicodeFallbackView {
  readonly providers: readonly {
    readonly providerId: string;
    readonly config?: { readonly api?: { readonly baseUrl?: string | null } | null };
    readonly providerName?: string | null | undefined;
    readonly models: readonly { readonly modelId: string; readonly config?: any }[];
  }[];
  /** The operator's own fallback order; absent or empty means "any free model". */
  readonly fallbackSelections?: readonly { readonly providerId: string; readonly modelId: string }[];
}

/** A failed route: a whole provider, one model of it, or a model wherever it is listed. */
export interface ZaicodeFailedRoute {
  readonly providerId?: string;
  readonly modelId?: string;
}

export function checkModelRouteCapabilities(
  model: { readonly modelId: string; readonly config?: any },
  requirements?: FallbackRouteCapabilityRequirements,
): boolean {
  if (!requirements) return true;
  const props = model.config?.properties;
  const specs = model.config?.optionSpecs;
  if (requirements.requiresToolCall && props?.supportsToolCall !== true) return false;
  if (requirements.requiresJsonSchema && props?.supportsJsonSchemaOutput !== true) return false;
  if (requirements.minContextWindow && (!Number.isFinite(props?.contextWindow) || props.contextWindow < requirements.minContextWindow)) return false;
  if (requirements.requiresImage && props?.inputFormat?.supportsImage !== true) return false;
  if (requirements.requiresVideo && props?.inputFormat?.supportsVideo !== true) return false;
  if (requirements.requiresAudio && props?.inputFormat?.supportsAudio !== true) return false;
  if (requirements.requiresPdf && props?.inputFormat?.supportsPdf !== true) return false;
  if (requirements.requiresReasoning) {
    const levels = specs?.reasoningLevel?.values;
    if (!Array.isArray(levels) || levels.length === 0) return false;
    const hasThinking = levels.some((lvl: string) => typeof lvl === "string" && !!lvl.trim() && !isThoughtLevelOff(lvl));
    if (!hasThinking) return false;
  }
  return true;
}

/**
 * T52: a job that stalls on one trusted free model gets the other one for a fresh start, an
 * independent view instead of the same model in a new session. Only a free model is swapped,
 * and only for another free one: an operator's paid choice stays as chosen. Null: keep the route.
 */
export function pickZaicodeIndependentFreeRoute(
  view: ZaicodeFallbackView | null | undefined,
  current: { providerId: string; modelId: string },
  options: { requirements?: FallbackRouteCapabilityRequirements; now?: number } = {},
): { providerId: string; modelId: string } | null {
  const provider = view?.providers.find((entry) => entry.providerId === current.providerId);
  if (!provider || !isZaicodeTrustedFreeRoute(provider, current.modelId)) return null;
  return pickZaicodeFallbackRoute(view, { ...options, exclude: { modelId: current.modelId } });
}

/** A saved list restricts the search. Every automatic send needs tools. */
export function pickZaicodeFallbackRoute(
  view: ZaicodeFallbackView | null | undefined,
  options: {
    exclude?: ZaicodeFailedRoute;
    requirements?: FallbackRouteCapabilityRequirements;
    now?: number;
  } = {},
): { providerId: string; modelId: string } | null {
  if (!view) return null;
  const now = options.now ?? Date.now();
  const { exclude } = options;
  const failed = (providerId: string, modelId: string): boolean =>
    Boolean(exclude?.providerId || exclude?.modelId) &&
    (!exclude?.providerId || exclude.providerId === providerId) &&
    (!exclude?.modelId || exclude.modelId === modelId);
  // 重放时没有可靠的实时令牌数，保守地保留原路由已知的上下文容量。
  const previous = view.providers.find((entry) => entry.providerId === exclude?.providerId)
    ?.models.find((entry) => entry.modelId === exclude?.modelId);
  const context = previous?.config?.properties?.contextWindow;
  const requirements = {
    ...options.requirements,
    requiresToolCall: true,
    minContextWindow: options.requirements?.minContextWindow ?? (Number.isFinite(context) ? context : 0),
  };
  // A saved list is the operator's own order. Without one, the operator's model order holds
  // (DeepSeek before GLM), whatever order the providers list them in.
  const candidates = view.fallbackSelections?.length
    ? view.fallbackSelections
    : view.providers
        .flatMap(({ providerId, models }) => models.map(({ modelId }) => ({ providerId, modelId })))
        .filter(({ modelId }) => zaicodeTrustedFreeModelRank(modelId) >= 0)
        .sort((a, b) => zaicodeTrustedFreeModelRank(a.modelId) - zaicodeTrustedFreeModelRank(b.modelId));
  for (const { providerId, modelId } of candidates) {
    if (failed(providerId, modelId)) continue;
    const provider = view.providers.find((entry) => entry.providerId === providerId);
    if (!provider || !isZaicodeTrustedFreeRoute(provider, modelId)) continue;
    const model = provider.models.find((entry) => entry.modelId === modelId);
    if (!model || providerQuotaCircuit(providerId, modelId, now)) continue;
    if (!checkModelRouteCapabilities(model, requirements)) continue;
    const { state } = getRouteHealth({ comboId: providerId, modelId }, now);
    if (state !== "QUARANTINED" && state !== "PERMANENTLY_INVALID" && state !== "COOLDOWN")
      return { providerId, modelId };
  }
  return null;
}
