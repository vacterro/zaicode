/**
 * SRC-116 TRACK B: one circuit per provider / model route, opened by a proven quota exhaustion and closed by
 * successful recovery or its advertised retry time.
 *
 * Before this, a paid route that had reached its plan limit was re-tried on every task and
 * every Retry, and nothing in the product knew the route was dead until the operator saw the
 * error again. The circuit is deliberately process-local: it is a live-transport fact, not
 * durable state, and a stale "this provider is dead" file would outlive the quota it described.
 *
 * A known vendor reset is honoured. When no reset is known, repeated exhaustion doubles
 * the retry interval, so a provider stuck at its limit is not hammered on every dispatch.
 *
 * Circuit granularity (T-443):
 * Distinguishes provider-wide outage from individual model/combo exhaustion.
 * Blocking one model (e.g. SAIOPP) does not eliminate sibling models (e.g. SAIFREN) under the same router provider.
 */

import type { ProviderFailureClassification } from "./provider-failure-classifier.js";
import { isZaicodeFreeModel } from "./model-selection.js";

/** How long a route stays closed when the provider named no reset time. */
export const PROVIDER_QUOTA_CIRCUIT_DEFAULT_MS = 15 * 60_000;
export const PROVIDER_QUOTA_CIRCUIT_MAX_ESTIMATED_MS = 6 * 60 * 60_000;
/** A provider may name a reset further out than this (weekly plans); honour it. */
export const PROVIDER_QUOTA_CIRCUIT_MAX_MS = 7 * 24 * 60 * 60_000;
/** A stale circuit is dropped rather than kept forever: nobody closes a provider on paper. */
export const PROVIDER_QUOTA_CIRCUIT_STALE_MS = 7 * 24 * 60 * 60_000;

export type ProviderCircuitScope =
  | "PROVIDER_SCOPE"
  | "MODEL_SCOPE"
  | "COMBO_SCOPE"
  | "ACCOUNT_SCOPE"
  | "UPSTREAM_SCOPE";

export interface ProviderQuotaCircuit {
  providerId: string;
  modelId?: string;
  scope?: ProviderCircuitScope;
  classification?: string;
  /** When the route was proven exhausted. */
  openedAt: number;
  /** The route stays unavailable until this moment. */
  until: number;
  /** Consecutive proven exhaustions on this route. */
  failures: number;
  /** Short human phrase for the UI ("GLM quota exhausted"). */
  reason: string;
  /** Where `until` came from, so the UI never presents an estimate as a vendor reset. */
  resetSource: "vendor" | "retry-after" | "estimated";
  /** Stable source event, so replaying an old session cannot renew its hold. */
  failureId?: string;
}

const circuits = new Map<string, ProviderQuotaCircuit>();

function circuitKey(providerId: string, modelId?: string, scope?: ProviderCircuitScope): string {
  if (modelId && scope !== "PROVIDER_SCOPE") {
    return `${providerId}::${modelId}`;
  }
  return providerId;
}

/**
 * What one proven exhaustion closes. A plan or a balance is the provider's, so its paid models
 * close together; a free model has its own allowance, and a pool its own members, so those close
 * alone and the next free model of the same provider stays usable.
 */
export function providerQuotaCircuitScope(input: {
  providerId: string;
  modelId?: string | null;
  classification: ProviderFailureClassification;
}): ProviderCircuitScope {
  if (
    input.classification === "PROVIDER_UNAVAILABLE" ||
    input.classification === "PROVIDER_OVERLOADED"
  ) {
    return "PROVIDER_SCOPE";
  }
  const pool =
    (input.modelId === "SAIOPP" || input.modelId === "SAIFREN") &&
    ["sairoute", "9router", "router"].includes(input.providerId.toLowerCase());
  return input.classification === "MODEL_QUOTA_EXHAUSTED" || pool || isZaicodeFreeModel(input.modelId)
    ? "MODEL_SCOPE"
    : "PROVIDER_SCOPE";
}

/** A spent plan or balance stops the models it pays for, not the provider's free ones. */
function holdsFreeModels(circuit: ProviderQuotaCircuit): boolean {
  return (
    !circuit.modelId ||
    isZaicodeFreeModel(circuit.modelId) ||
    (circuit.classification !== "PLAN_EXHAUSTED" && circuit.classification !== "CREDITS_EXHAUSTED")
  );
}

function clampUntil(now: number, until: number): number {
  return Math.min(Math.max(until, now + 60_000), now + PROVIDER_QUOTA_CIRCUIT_MAX_MS);
}

/**
 * Mark a route unavailable until its known reset. Called from the one place every provider
 * failure is normalized, so no dispatch path can forget to.
 */
export function openProviderQuotaCircuit(input: {
  providerId: string;
  modelId?: string;
  scope?: ProviderCircuitScope;
  classification?: string;
  reason?: string;
  now: number;
  /** The vendor's own next-reset time, when it sent one. */
  resetAt?: number | null;
  retryAfterMs?: number | null;
  failureId?: string;
}): ProviderQuotaCircuit {
  const key = circuitKey(input.providerId, input.modelId, input.scope);
  const previous = circuits.get(key);
  if (previous && (
    input.now < previous.openedAt ||
    (input.failureId && previous.failureId === input.failureId)
  )) return previous;
  const failures = (previous?.failures ?? 0) + 1;
  const until =
    typeof input.resetAt === "number" && input.resetAt > input.now
      ? clampUntil(input.now, input.resetAt)
      : typeof input.retryAfterMs === "number" && input.retryAfterMs > 0
        ? clampUntil(input.now, input.now + input.retryAfterMs)
        : input.now +
          Math.min(
            PROVIDER_QUOTA_CIRCUIT_MAX_ESTIMATED_MS,
            PROVIDER_QUOTA_CIRCUIT_DEFAULT_MS * 2 ** Math.min(10, failures - 1),
          );
  const circuit: ProviderQuotaCircuit = {
    providerId: input.providerId,
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.classification ? { classification: input.classification } : {}),
    openedAt: input.now,
    until,
    failures,
    ...(input.failureId ? { failureId: input.failureId } : {}),
    reason: input.reason ?? "quota exhausted",
    resetSource:
      typeof input.resetAt === "number" && input.resetAt > input.now
        ? "vendor"
        : typeof input.retryAfterMs === "number" && input.retryAfterMs > 0
          ? "retry-after"
          : "estimated",
  };
  circuits.set(key, circuit);
  return circuit;
}

/**
 * The circuit right now, or null once its retry time is reached. Keep the expired record
 * briefly so another proven failure backs off instead of restarting the first interval.
 *
 * Supports checking provider-level circuit and model-level circuit.
 */
export function providerQuotaCircuit(
  providerId: string,
  modelIdOrNow?: string | number,
  maybeNow?: number,
): ProviderQuotaCircuit | null {
  const modelId = typeof modelIdOrNow === "string" ? modelIdOrNow : undefined;
  const now = typeof modelIdOrNow === "number" ? modelIdOrNow : (maybeNow ?? Date.now());

  // 1. Provider-level circuit (e.g. router-wide outage or account-level plan hold)
  const providerCircuit = circuits.get(providerId);
  if (providerCircuit) {
    if (now - providerCircuit.openedAt > PROVIDER_QUOTA_CIRCUIT_STALE_MS) {
      circuits.delete(providerId);
    } else if (
      now < providerCircuit.until &&
      (!isZaicodeFreeModel(modelId) || holdsFreeModels(providerCircuit))
    ) {
      return providerCircuit;
    }
  }

  // 2. Model-specific circuit
  if (modelId) {
    const key = `${providerId}::${modelId}`;
    const modelCircuit = circuits.get(key);
    if (modelCircuit) {
      if (now - modelCircuit.openedAt > PROVIDER_QUOTA_CIRCUIT_STALE_MS) {
        circuits.delete(key);
      } else if (now < modelCircuit.until) {
        return modelCircuit;
      }
    }
  }

  return null;
}

/** Every route currently held unavailable, for the diagnostic snapshot and the UI. */
export function listProviderQuotaCircuits(now: number): ProviderQuotaCircuit[] {
  return [...circuits.values()]
    .map((circuit) => providerQuotaCircuit(circuit.providerId, circuit.modelId, now))
    .filter((circuit): circuit is ProviderQuotaCircuit => circuit !== null)
    .sort((left, right) => right.openedAt - left.openedAt);
}

/** Fresh telemetry, or an operator re-enable, proved this provider works again. */
export function closeProviderQuotaCircuit(
  providerId: string,
  modelIdOrNow?: string | number,
  maybeNow?: number,
): boolean {
  const modelId = typeof modelIdOrNow === "string" ? modelIdOrNow : undefined;
  const now = typeof modelIdOrNow === "number" ? modelIdOrNow : (maybeNow ?? Date.now());
  let closed = false;
  if (modelId) {
    const key = `${providerId}::${modelId}`;
    if (circuits.has(key)) {
      circuits.delete(key);
      closed = true;
    }
  }
  if (circuits.has(providerId)) {
    circuits.delete(providerId);
    closed = true;
  }
  return closed;
}

export function resetProviderQuotaCircuits(): void {
  circuits.clear();
}

export interface ProviderQuotaRoute<T> {
  /** The route the work actually goes to. */
  selection: T;
  /** The circuit that moved it, or null when the requested route was used as-is. */
  circuit: ProviderQuotaCircuit | null;
  /** True when `selection` is the fallback, not what the operator asked for. */
  fallback: boolean;
}

/**
 * The ONE place a requested route becomes an effective route. Callers pass the fallback they
 * already know how to resolve; this decides, and reports what it did so the UI can say it out
 * loud instead of claiming GLM while executing SAIFREN.
 */
export function resolveProviderQuotaRoute<T extends { providerId: string; modelId?: string }>(input: {
  requested: T;
  fallback: T | null;
  now: number;
}): ProviderQuotaRoute<T> {
  const circuit = providerQuotaCircuit(input.requested.providerId, input.requested.modelId, input.now);
  if (!circuit) return { selection: input.requested, circuit: null, fallback: false };
  if (
    !input.fallback ||
    (input.fallback.providerId === input.requested.providerId &&
      (!input.requested.modelId || input.fallback.modelId === input.requested.modelId)) ||
    providerQuotaCircuit(input.fallback.providerId, input.fallback.modelId, input.now)
  ) {
    // No route to move to: keeping the requested one beats refusing the task, and the error the
    // operator sees is the vendor's own, not a silent substitute.
    return { selection: input.requested, circuit, fallback: false };
  }
  return { selection: input.fallback, circuit, fallback: true };
}

/** "GLM unavailable until 18:40 (estimated), using SAIFREN fallback" / "" when no circuit held. */
export function describeProviderQuotaRoute(
  requestedProviderId: string,
  route: Pick<ProviderQuotaRoute<unknown>, "circuit" | "fallback">,
): string {
  const circuit = route.circuit;
  if (!circuit) return "";
  const until = new Date(circuit.until).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
  // `resetSource` exists so a locally-timed hold never reads as a vendor reset promise: the
  // operator is told the time we will retry, not a time the provider promised.
  const qualifier = circuit.resetSource === "vendor" ? "" : " (estimated)";
  const head = `${requestedProviderId} unavailable until ${until}${qualifier}`;
  return route.fallback ? `${head}, using the fallback pool` : head;
}
