import type { IDisposable } from "@zcode/rpc";
import type { IZCodeAgentService, ZCodeAgentWorkspaceTarget } from "@zcode/services";
import {
  closeProviderQuotaCircuit,
  openProviderQuotaCircuit,
  classifyProviderFailure,
  isProviderQuotaExhaustionClass,
  type ProviderCircuitScope,
} from "@zcode/shared";
import type { ConversationTelemetryFact } from "@zcode/shared/zcode-protocol-v4";

/**
 * T-168 & T-443: 让派发进程自己成为记账的那一端。
 *
 * CLI 是 spawn 出来的子进程，只有它看得见 adapter 层的分类结果，所以它才是唯一能证明
 * 「这条 route 真的欠费到点」的地方。但 circuit 是一张进程内的 Map：在子进程里记账，
 * 宿主进程的 resolveProviderQuotaRoute 永远读到空表，那道闸门等于没装。
 *
 * 这里不新建 IPC。CLI 已经在 `v4/telemetry/event` 上报 model_request_failed，事实里带着
 * providerId / reason / retryable / message / providerErrorCode / retryAfterMs。宿主订阅
 * 这条既有事实流，把「已证实欠费」记进本进程的同一张表，读者和记账者终于在同一进程里。
 */
export function isProvenQuotaExhaustion(fact: ConversationTelemetryFact): boolean {
  if (fact.kind !== "model.request.status") return false;
  if (fact.status !== "model_request_failed") return false;

  const classification = classifyProviderFailure({
    providerId: fact.providerId,
    modelId: fact.modelId,
    statusCode: fact.statusCode,
    reason: fact.reason,
    retryable: fact.retryable,
    message: (fact as { message?: string }).message,
    providerErrorMessage: (fact as { providerErrorMessage?: string }).providerErrorMessage,
    providerErrorCode: (fact as { providerErrorCode?: string }).providerErrorCode,
    retryAfterMs: fact.retryAfterMs,
  });

  if (isProviderQuotaExhaustionClass(classification)) {
    return true;
  }

  if (fact.reason !== "rate_limited") return false;
  return fact.retryable === false;
}

/** Record a proven exhaustion onto this process's circuit. False when the fact proves nothing. */
export function noteProviderQuotaCircuitFromFact(
  fact: ConversationTelemetryFact,
  now: number,
): boolean {
  if (fact.kind !== "model.request.status" || fact.status !== "model_request_failed") return false;
  if (!isProvenQuotaExhaustion(fact)) return false;

  const classification = classifyProviderFailure({
    providerId: fact.providerId,
    modelId: fact.modelId,
    statusCode: fact.statusCode,
    reason: fact.reason,
    retryable: fact.retryable,
    message: (fact as { message?: string }).message,
    providerErrorMessage: (fact as { providerErrorMessage?: string }).providerErrorMessage,
    providerErrorCode: (fact as { providerErrorCode?: string }).providerErrorCode,
    retryAfterMs: fact.retryAfterMs,
  });

  const isRouterCombo =
    (fact.modelId === "SAIOPP" || fact.modelId === "SAIFREN") &&
    (fact.providerId.toLowerCase() === "sairoute" ||
      fact.providerId.toLowerCase() === "9router" ||
      fact.providerId.toLowerCase() === "router");

  const isRouterOutage =
    classification === "PROVIDER_UNAVAILABLE" || classification === "PROVIDER_OVERLOADED";

  const scope: ProviderCircuitScope =
    !isRouterOutage && (classification === "MODEL_QUOTA_EXHAUSTED" || isRouterCombo)
      ? "MODEL_SCOPE"
      : "PROVIDER_SCOPE";

  openProviderQuotaCircuit({
    providerId: fact.providerId,
    modelId: fact.modelId,
    scope,
    classification,
    now,
    failureId: fact.eventId,
    reason:
      (fact as { message?: string }).message ??
      (typeof fact.statusCode === "number" ? `rate_limited (${fact.statusCode})` : "rate_limited"),
    retryAfterMs: typeof fact.retryAfterMs === "number" ? fact.retryAfterMs : null,
  });
  return true;
}

/**
 * Watch one workspace's model-request facts for the run's lifetime. The caller owns the
 * subscription and disposes it when the run settles, exactly like the terminal-outcome watcher
 * beside it -- a per-run listener cannot outlive the run that opened it.
 */
export function watchProviderQuotaCircuit(options: {
  agentService: Pick<IZCodeAgentService, "onDynamicConversationTelemetryFact">;
  target: ZCodeAgentWorkspaceTarget;
  now?(): number;
  logWarn?(message: string, error?: unknown): void;
}): IDisposable {
  const now = options.now ?? Date.now;
  return options.agentService.onDynamicConversationTelemetryFact(options.target)((fact) => {
    try {
      if (fact.kind === "model.request.status" && fact.status === "model_request_completed") {
        closeProviderQuotaCircuit(fact.providerId, fact.modelId, now());
        return;
      }
      noteProviderQuotaCircuitFromFact(fact, now());
    } catch (error) {
      // 记账失败绝不能顺着通知分发抛回 Agent service；丢这一条事实，其余监听器照常。
      options.logWarn?.("ZAICODE: provider quota circuit bookkeeping failed", error);
    }
  });
}
