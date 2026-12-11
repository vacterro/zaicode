import type { ZaicodeEngineAvailability } from "@zcode/shared";

/**
 * T-484 (SRC-346): one effective-route decision shared by every success channel
 * (toast, popup, Windows notification, refill sound, glow).
 *
 * Two facts are not the same fact. A single quota window gaining quota
 * (WINDOW_REFILLED) is a meter reading; the model route becoming usable is a
 * transition of the EFFECTIVE availability — the availability that already
 * prices in every applicable hard blocker (a spent weekly gating its pool's
 * shorter windows, reserve rules, scoped windows). "A2 Gemini 5h 0% → 95%"
 * while the weekly stays 0% is WINDOW_REFILLED_BUT_STILL_BLOCKED: meters and
 * detail rows stay factual, but no success channel may fire. UNKNOWN is not
 * AVAILABLE, and a first observation (no previous) proves no transition.
 */

export type ZaicodeQuotaRecoveryVerdict =
  | "WINDOW_REFILLED_BUT_STILL_BLOCKED"
  | "ROUTE_RECOVERED"
  | "ROUTE_STILL_BLOCKED"
  | "ROUTE_STILL_AVAILABLE"
  | "ROUTE_UNKNOWN"
  | "NO_VALID_TRANSITION";

export interface ZaicodeRouteObservation {
  availability: ZaicodeEngineAvailability;
  /** True when this observation caught a confirmed window refill. */
  refilled: boolean;
}

const isUsable = (availability: ZaicodeEngineAvailability): boolean =>
  availability === "available" || availability === "low";

export function classifyZaicodeQuotaRecovery(
  previous: ZaicodeRouteObservation | null,
  current: ZaicodeRouteObservation,
): ZaicodeQuotaRecoveryVerdict {
  // UNKNOWN is not AVAILABLE: a stale or failed refresh never announces success.
  if (current.availability === "unknown") return "ROUTE_UNKNOWN";
  // The first observation only records what is already true; a refill caught
  // with no prior route state (fresh account id, remount) proves no transition.
  if (!previous) return "NO_VALID_TRANSITION";
  const usable = isUsable(current.availability);
  const wasUsable = isUsable(previous.availability);
  if (!usable) {
    return current.refilled ? "WINDOW_REFILLED_BUT_STILL_BLOCKED" : "ROUTE_STILL_BLOCKED";
  }
  if (!wasUsable) return "ROUTE_RECOVERED";
  return "ROUTE_STILL_AVAILABLE";
}

/** A window refill may run the success channels only on a genuinely usable route. */
export function zaicodeRefillMayAnnounce(verdict: ZaicodeQuotaRecoveryVerdict): boolean {
  return verdict === "ROUTE_RECOVERED" || verdict === "ROUTE_STILL_AVAILABLE";
}

const ZAICODE_AVAILABILITY_RANK: Record<ZaicodeEngineAvailability, number> = {
  unknown: 0,
  blocked: 1,
  low: 2,
  available: 3,
};

/**
 * T-486 (SRC-347): the route a batch of refills belongs to. Windows that
 * climbed in one sweep can sit in different independent pools (an Antigravity
 * account's Gemini and Claude/GPT groups), and the account's availability is
 * the BEST pool — so a Gemini 5h refill under a spent Gemini weekly would read
 * "available" only because Claude/GPT is usable. The announcement's route is
 * the WORST of the refilled pools: one still-blocked pool keeps every success
 * channel quiet. Returns null when nothing refilled.
 */
export function zaicodeRefillRouteAvailability(
  refills: readonly { group: string }[],
  availabilityOf: (group: string) => ZaicodeEngineAvailability,
): ZaicodeEngineAvailability | null {
  if (refills.length === 0) return null;
  let worst: ZaicodeEngineAvailability = "available";
  for (const refill of refills) {
    const value = availabilityOf(refill.group);
    if (ZAICODE_AVAILABILITY_RANK[value] < ZAICODE_AVAILABILITY_RANK[worst]) worst = value;
  }
  return worst;
}

/**
 * What the watcher should do for one account this sweep. `suppressed-refill`
 * is the A2 case: the window really climbed, the route did not recover, so the
 * meter keeps the number and every success channel stays quiet. `warn` is a
 * genuine low/out-of-quota warning, which is never suppressed.
 */
export type ZaicodeLimitAlertKind =
  | "none"
  | "refill"
  | "recovered"
  | "suppressed-refill"
  | "warn";

export interface ZaicodeLimitAlertDecision {
  kind: ZaicodeLimitAlertKind;
  verdict: ZaicodeQuotaRecoveryVerdict;
}

export function decideZaicodeLimitAlert(params: {
  previous: ZaicodeEngineAvailability | null;
  current: ZaicodeEngineAvailability;
  refilled: boolean;
  /** False for a stale or failed refresh: no success announcement may fire. */
  confirmed?: boolean;
  /**
   * T-486 (SRC-347): the availability of the pool(s) that actually refilled,
   * when that differs from the account's best-pool `current`. A refill in a
   * still-blocked pool is suppressed even though another pool keeps the
   * account "available".
   */
  refilledRoute?: ZaicodeEngineAvailability | null;
}): ZaicodeLimitAlertDecision {
  const { previous, current, refilled } = params;
  const confirmed = params.confirmed !== false;
  const route = refilled && params.refilledRoute != null ? params.refilledRoute : current;
  const verdict = classifyZaicodeQuotaRecovery(
    previous ? { availability: previous, refilled: false } : null,
    { availability: current, refilled },
  );
  if (verdict === "ROUTE_UNKNOWN" || verdict === "NO_VALID_TRANSITION")
    return { kind: "none", verdict };
  const usable = isUsable(route);
  const wasUsable = previous !== null && isUsable(previous);
  if (usable) {
    if (refilled) return { kind: confirmed ? "refill" : "none", verdict: isUsable(current) ? verdict : "WINDOW_REFILLED_BUT_STILL_BLOCKED" };
    // T-608: `low` spans 0..20%, so a vendor rounding wobble from a spent 0%
    // route to 0.4% is NOT a recovery. Announcing it produced repeated
    // "has quota again / 0% left" toasts in the operator's session. Only a
    // return to the fully usable band may claim recovery; a genuinely usable
    // low route is still covered by the ordinary low-quota warning channel.
    if (!wasUsable && current === "low") return { kind: "none", verdict };
    if (!wasUsable) return { kind: confirmed ? "recovered" : "none", verdict };
    if (current === "low" && previous !== "low") return { kind: "warn", verdict };
    return { kind: "none", verdict };
  }
  // Not usable (blocked).
  if (refilled) return { kind: "suppressed-refill", verdict: "WINDOW_REFILLED_BUT_STILL_BLOCKED" };
  return previous === "blocked" ? { kind: "none", verdict } : { kind: "warn", verdict };
}
