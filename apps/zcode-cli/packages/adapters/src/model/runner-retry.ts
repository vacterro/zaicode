import { openProviderQuotaCircuit, recordRouteFailure, recordUnattributedFailure, classifyProviderFailure, isProviderQuotaExhaustionClass, type ProviderCircuitScope } from "@zcode/shared";
import { ModelErrorCode, ModelFailureReason, type Logger } from "@zcode/contracts";
import { isProviderBusinessError, PROVIDER_BUSINESS_FALLBACK_MESSAGE } from "./model-execution.js";
import { findProviderBusinessError, type ClassifiedModelFailure } from "./failure-classifier.js";
import { readMappedAiSdkProviderBusinessError } from "./failure-ai-sdk-provider-error.js";
import { unwrapRetryError } from "./failure-inspection.js";
import {
  AiSdkModelAdapterError,
  ModelErrorSource,
  type ModelErrorSource as ModelErrorSourceType,
} from "./errors.js";
import type { ResolvedAiSdkModelRetryOptions } from "./retry-policy.js";
import { modelStatusContextToLogContext, type ModelStatusContext } from "./runner-status.js";
import { modelFailureAttributionFields } from "./runner-telemetry.js";

const MAX_REASONABLE_RETRY_AFTER_MS = 5 * 60_000;
const RELIABLE_ATTRIBUTION_CONTEXT_KEYS = [
  "errorPhase",
  "exceptionKind",
  "providerCode",
  "providerRequestId",
  "reason",
  "responseBodySummary",
  "responseStatus",
  "retryable",
  "source",
  "statusCode",
  "upstreamModelId",
  "upstreamProviderId",
  "upstreamConnectionId",
  "routerRequestId",
  "comboId",
  "comboName",
  "timeoutStage",
  "candidateTried",
  "fallbackReason",
  // T-501: a wrapper closer to the failure already recorded what the turn committed.
  // Re-wrapping must not drop the finer fact again, or the retry gate falls back to
  // reading a committed tool result as an unbounded unknown side effect.
  "commitProvenance",
] as const;

/**
 * SRC-116 TRACK B: this is the only place every provider failure passes through with the
 * provider that produced it, so it is where a route is declared exhausted.
 *
 * B2 says what must NOT count as exhaustion, and it is honoured literally: a network error, a
 * 5xx, an auth failure and a missing model all stay retryable failures of that one request. Only
 * a rate-limit classification the provider will not retry itself -- plan limit, spent credits,
 * concurrency cap -- means "stop using this route", and then the circuit owns the reset time.
 */
function noteProviderQuotaCircuit(
  providerId: string | undefined,
  failure: ClassifiedModelFailure,
  context: { retryAfterMs?: number; [key: string]: unknown },
  modelId?: string,
): void {
  if (!providerId) return;

  const classification = classifyProviderFailure({
    providerId,
    modelId,
    statusCode: failure.statusCode,
    reason: failure.reason,
    retryable: failure.retryable,
    message: failure.message,
    providerErrorCode: failure.code,
    retryAfterMs: context.retryAfterMs ?? failure.retryAfterMs,
  });

  const isQuota =
    isProviderQuotaExhaustionClass(classification) ||
    (failure.code === ModelErrorCode.ModelRateLimited && !failure.retryable);

  if (!isQuota) return;

  const isRouterCombo =
    (modelId === "SAIOPP" || modelId === "SAIFREN") &&
    (providerId.toLowerCase() === "sairoute" ||
      providerId.toLowerCase() === "9router" ||
      providerId.toLowerCase() === "router");

  const isRouterOutage =
    classification === "PROVIDER_UNAVAILABLE" || classification === "PROVIDER_OVERLOADED";

  const scope: ProviderCircuitScope =
    !isRouterOutage && (classification === "MODEL_QUOTA_EXHAUSTED" || isRouterCombo)
      ? "MODEL_SCOPE"
      : "PROVIDER_SCOPE";

  openProviderQuotaCircuit({
    providerId,
    modelId,
    scope,
    classification,
    now: Date.now(),
    reason: failure.message.slice(0, 120),
    retryAfterMs: context.retryAfterMs ?? failure.retryAfterMs ?? null,
  });
}

function noteRouterRouteFailure(
  providerId: string | undefined,
  failure: ClassifiedModelFailure,
  context: Record<string, unknown>,
): void {
  const routerUrl = typeof context.routerUrl === "string" ? context.routerUrl : undefined;
  const routerInstanceId = typeof context.routerInstanceId === "string" ? context.routerInstanceId : undefined;
  const comboId =
    (typeof context.comboId === "string" && context.comboId) ||
    (typeof context.comboName === "string" && context.comboName) ||
    undefined;
  const upstreamModelId =
    typeof context.upstreamModelId === "string" && context.upstreamModelId.trim()
      ? context.upstreamModelId.trim()
      : undefined;
  const upstreamConnectionId =
    typeof context.upstreamConnectionId === "string" ? context.upstreamConnectionId : undefined;

  // When upstream model identity is unavailable:
  // - Record an unattributed failure with raw safe error evidence.
  // - Do NOT penalize a fabricated "unknown" model.
  // - Do NOT quarantine an entire combo.
  // - Show the diagnostic limitation ("UPSTREAM_IDENTITY_UNAVAILABLE").
  if (!upstreamModelId) {
    recordUnattributedFailure({
      comboId: comboId || providerId || "unattributed",
      routerUrl,
      routerInstanceId,
      reason: failure.reason,
      rawSafeErrorEvidence: failure.message.slice(0, 500),
      error: {
        statusCode: typeof context.statusCode === "number" ? context.statusCode : failure.statusCode,
        code: typeof context.providerCode === "string" ? context.providerCode : failure.code,
        providerCode: typeof context.providerCode === "string" ? context.providerCode : undefined,
        message: failure.message,
        retryAfterMs: typeof context.retryAfterMs === "number" ? context.retryAfterMs : failure.retryAfterMs,
      },
    });
    return;
  }

  recordRouteFailure(
    {
      routerUrl,
      routerInstanceId,
      comboId: comboId || providerId || "default",
      modelId: upstreamModelId,
      connectionId: upstreamConnectionId,
    },
    {
      statusCode: typeof context.statusCode === "number" ? context.statusCode : failure.statusCode,
      code: typeof context.providerCode === "string" ? context.providerCode : failure.code,
      providerCode: typeof context.providerCode === "string" ? context.providerCode : undefined,
      message: failure.message,
      retryAfterMs: typeof context.retryAfterMs === "number" ? context.retryAfterMs : failure.retryAfterMs,
    },
  );
}

export class TerminalStreamChunkError extends Error {
  constructor(readonly adapterError: AiSdkModelAdapterError) {
    super(adapterError.message);
    this.name = "TerminalStreamChunkError";
    // 流终止包装器只复制 message，丢失底层网络原因；公开 cause 但不改文案与重试策略。
    this.cause = adapterError.cause ?? adapterError;
  }
}

export function calculateRetryDelay(
  retry: ResolvedAiSdkModelRetryOptions,
  attempt: number,
  retryAfterMs?: number,
): number {
  const uncapped = retry.baseDelayMs * retry.backoffFactor ** Math.max(0, attempt - 1);
  const capped = Math.min(uncapped, retry.maxDelayMs);
  // provider 会返回几十秒到数分钟的 retry-after；
  // 旧 60s 上限会把合法限流等待退化为本地短退避。
  if (isReasonableRetryAfterMs(retryAfterMs, uncapped)) {
    return retryAfterMs;
  }

  if (!retry.jitter || capped === 0) {
    return capped;
  }

  return Math.round(capped * (0.5 + Math.random() * 0.5));
}

export async function sleep(delayMs: number, abortSignal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) {
    if (abortSignal?.aborted) {
      throw createAbortError(abortSignal);
    }
    return;
  }

  await new Promise<void>((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(createAbortError(abortSignal));
      return;
    }

    const timeout = setTimeout(resolve, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(createAbortError(abortSignal));
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function logRetryDelayDecision(input: {
  attempt: number;
  canRetry: boolean;
  delayMs?: number;
  failure: ClassifiedModelFailure;
  logger?: Logger;
  responseHeaders: Record<string, string>;
  statusContext: ModelStatusContext;
}): void {
  // retry-after 可能在 header 保留、错误归一化或 delay 计算任一层断链；
  // 这里集中记录安全 header 摘要和最终等待时间，方便复现后直接定位。
  input.logger?.warn("Model retry delay decision inspected", {
    ...modelStatusContextToLogContext(input.statusContext, input.attempt),
    canRetry: input.canRetry,
    delayMs: input.delayMs,
    event: "model.retry.delay.resolved",
    nextAttempt: input.canRetry ? input.attempt + 1 : undefined,
    reason: input.failure.reason,
    retryAfterHeader: readHeader(input.responseHeaders, "retry-after"),
    retryAfterMs: input.failure.retryAfterMs,
    retryAfterMsHeader: readHeader(input.responseHeaders, "retry-after-ms"),
    retryAfterSource: retryAfterSource(input.failure.retryAfterMs, input.responseHeaders),
    retryReason: input.failure.retryReason,
    status: input.canRetry ? "waiting" : "failed",
    statusCode: input.failure.statusCode,
    xShouldRetryHeader: readHeader(input.responseHeaders, "x-should-retry"),
  });
}

export function toAdapterError(
  error: unknown,
  failure: ClassifiedModelFailure,
  statusContext: ModelStatusContext,
  attempt: number,
  additionalContext?: Record<string, unknown>,
): AiSdkModelAdapterError {
  const unwrapped = unwrapRetryError(error);
  const providerBusinessError =
    findProviderBusinessError(unwrapped) ?? readMappedAiSdkProviderBusinessError(unwrapped);
  const normalizedContext = {
    attempt,
    maxAttempts: statusContext.maxAttempts,
    modelId: statusContext.modelId,
    ...modelFailureAttributionFields(unwrapped, failure, additionalContext?.errorPhase),
    ...providerBusinessErrorContext(providerBusinessError),
    providerId: statusContext.providerId,
    // 错误离开 adapter 后无法再反推出实际协议与传输方式；在归一化边界保留安全事实。
    providerKind: statusContext.providerKind,
    reason: failure.reason,
    requestId: statusContext.requestId,
    retryable: failure.retryable,
    // Retry-After 只活在分类结果里，离开 adapter 就丢了；workflow 的配额停止通知
    // 要靠它算 resetAt，所以随归一化上下文带出去。
    ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
    source: modelFailureSource(providerBusinessError ?? error, failure, additionalContext),
    statusCode: failure.statusCode,
    traceId: statusContext.traceId,
    transport: statusContext.transport,
  };

  noteProviderQuotaCircuit(statusContext.providerId, failure, normalizedContext, statusContext.modelId);
  noteRouterRouteFailure(statusContext.providerId, failure, normalizedContext);

  if (error instanceof AiSdkModelAdapterError) {
    // 已有 adapter error 的因果归因可能来自更接近失败现场的可靠证据；
    // 重新包装并用 runner 的粗粒度分类覆盖它，会改变归因和错误 identity。这里只补齐缺失归因和当前请求事实。
    return error.enrichContext({
      ...error.context,
      ...normalizedContext,
      ...additionalContext,
      ...existingReliableAttributionContext(error.context),
    });
  }

  return new AiSdkModelAdapterError(failure.code, failure.message, {
    cause: error,
    context: {
      ...normalizedContext,
      ...additionalContext,
    },
  });
}

function existingReliableAttributionContext(
  context: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!context) return {};

  return Object.fromEntries(
    RELIABLE_ATTRIBUTION_CONTEXT_KEYS.flatMap((key) =>
      context[key] === undefined ? [] : [[key, context[key]]],
    ),
  );
}

function modelFailureSource(
  error: unknown,
  failure: ClassifiedModelFailure,
  additionalContext?: Record<string, unknown>,
): ModelErrorSourceType {
  const reason = failure.reason;
  if (reason === ModelFailureReason.Cancelled) return ModelErrorSource.Runtime;
  if (
    reason === ModelFailureReason.NetworkError ||
    reason === ModelFailureReason.ProxyError ||
    reason === ModelFailureReason.StaleConnection ||
    reason === ModelFailureReason.StreamIdleTimeout ||
    reason === ModelFailureReason.Timeout ||
    reason === ModelFailureReason.TlsError
  ) {
    return ModelErrorSource.Network;
  }

  if (failure.statusCode !== undefined || isProviderBusinessError(error)) {
    return ModelErrorSource.Provider;
  }

  if (failure.code === ModelErrorCode.InvalidModelResponse) {
    return ModelErrorSource.Provider;
  }

  // SSE 已创建并进入 response body 后，即使 provider 没有返回 status/code，
  // 也已经有明确的上游边界事实；仅按 status/provider error 判断会误把这类未知失败归为 runtime。
  if (
    additionalContext?.streamFailurePhase === "response_body" ||
    additionalContext?.errorPhase === "response" ||
    additionalContext?.errorPhase === "stream" ||
    additionalContext?.errorPhase === "parse"
  ) {
    return ModelErrorSource.Provider;
  }

  // invalid_request/unknown 同时覆盖请求前的本地配置校验和 provider 响应失败；
  // 只按 reason 归因会把尚未发出网络请求的错误也记到 provider。缺少上游证据时归 runtime。
  if (
    reason === ModelFailureReason.InvalidRequest ||
    reason === ModelFailureReason.ProviderNotConfigured ||
    reason === ModelFailureReason.Unknown
  ) {
    return ModelErrorSource.Runtime;
  }

  return ModelErrorSource.Provider;
}

function isReasonableRetryAfterMs(
  value: number | undefined,
  exponentialDelayMs: number,
): value is number {
  return (
    value !== undefined &&
    Number.isFinite(value) &&
    value >= 0 &&
    (value <= MAX_REASONABLE_RETRY_AFTER_MS || value < exponentialDelayMs)
  );
}

function retryAfterSource(
  retryAfterMs: number | undefined,
  headers: Record<string, string>,
): string {
  const xShouldRetry = readHeader(headers, "x-should-retry")?.trim().toLowerCase();
  if (xShouldRetry === "false" || xShouldRetry === "0") {
    return "blocked_by_x_should_retry";
  }
  if (retryAfterMs !== undefined) {
    return "provider_header";
  }
  if (readHeader(headers, "retry-after-ms") !== undefined || readHeader(headers, "retry-after")) {
    return "header_unparsed_or_ignored";
  }
  return "missing";
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const normalizedName = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === normalizedName)?.[1];
}

function createAbortError(abortSignal?: AbortSignal): Error {
  const reason = abortSignal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("The model request was cancelled.");
  error.name = "AbortError";
  return error;
}

function providerBusinessErrorContext(error: unknown): Record<string, unknown> | undefined {
  if (!isProviderBusinessError(error)) {
    return undefined;
  }

  return {
    providerCode: error.providerCode,
    // The refusal's own words: they name the request part to repair, and without them the
    // background recovery can only call the failure unknown.
    providerErrorMessage:
      error.providerMessage === PROVIDER_BUSINESS_FALLBACK_MESSAGE ? undefined : error.providerMessage,
    providerRequestId: error.providerRequestId,
    responseBodySummary: error.responseBodySummary,
    responseStatus: error.responseStatus,
    upstreamModelId: error.upstreamModelId,
    upstreamProviderId: error.upstreamProviderId,
    upstreamConnectionId: error.upstreamConnectionId,
    routerRequestId: error.routerRequestId,
    comboId: error.comboId,
    comboName: error.comboName,
    timeoutStage: error.timeoutStage,
    candidateTried: error.candidateTried,
    fallbackReason: error.fallbackReason,
  };
}
