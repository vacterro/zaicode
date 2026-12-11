import { createHash } from "node:crypto";
import type {
  ZaicodeDirectorBudgetState,
  ZaicodeDirectorConfig,
  ZaicodeDirectorMissionPolicy,
} from "@zcode/shared";

export type { ZaicodeDirectorMissionPolicy };

function missionBudgetFingerprint(input: {
  maxModelCalls: number | null;
  maxCost: number | null;
  until: string | null;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Derive the initial Host-owned multiday mission policy from frozen Director
 * config and operator Start authority. Reuses existing budget fields rather
 * than inventing a second accounting ledger.
 */
export function createDirectorMissionPolicy(input: {
  authorityId: string;
  config: ZaicodeDirectorConfig;
  startedAt: string;
  horizonMs?: number | null;
}): ZaicodeDirectorMissionPolicy {
  const explicit = input.config.budgets.maxModelCalls;
  const hasExplicitLimit = typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1;
  // SAIHANDOFF XXVI §6: UNTIL_CLEAN without an explicit numeric limit is
  // unbounded by default, not silently capped at an "auto" number.
  const maxModelCalls =
    input.config.mode === "UNTIL_CLEAN" &&
    (input.config.budgets.unlimitedModelCalls === true || !hasExplicitLimit)
      ? null
      : (explicit ?? null);
  const maxCost = input.config.budgets.costCeiling ?? null;
  const startMs = Date.parse(input.startedAt);
  const until =
    input.horizonMs && Number.isFinite(input.horizonMs) && input.horizonMs > 0 && Number.isFinite(startMs)
      ? new Date(startMs + input.horizonMs).toISOString()
      : null;
  return {
    authorityId: input.authorityId,
    startedAt: input.startedAt,
    until,
    maxModelCalls,
    maxCost,
    nextEligibleAt: null,
    revokedAt: null,
    budgetFingerprint: missionBudgetFingerprint({ maxModelCalls, maxCost, until }),
  };
}

/** Sync live config updates into an existing mission policy without clearing revocation. */
export function syncDirectorMissionPolicy(
  existing: ZaicodeDirectorMissionPolicy,
  config: ZaicodeDirectorConfig,
): ZaicodeDirectorMissionPolicy {
  const explicit = config.budgets.maxModelCalls;
  const hasExplicitLimit = typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1;
  const maxModelCalls =
    config.mode === "UNTIL_CLEAN" && (config.budgets.unlimitedModelCalls === true || !hasExplicitLimit)
      ? null
      : (explicit ?? existing.maxModelCalls);
  const maxCost = config.budgets.costCeiling ?? null;
  return {
    ...existing,
    maxModelCalls,
    maxCost,
    budgetFingerprint: missionBudgetFingerprint({
      maxModelCalls,
      maxCost,
      until: existing.until,
    }),
  };
}

/** Clear an expired provider cooldown once `nowIso >= nextEligibleAt`. */
export function clearExpiredMissionCooldown(
  policy: ZaicodeDirectorMissionPolicy,
  nowIso: string,
): ZaicodeDirectorMissionPolicy {
  if (!policy.nextEligibleAt) return policy;
  const eligible = Date.parse(policy.nextEligibleAt);
  const now = Date.parse(nowIso);
  if (Number.isFinite(eligible) && Number.isFinite(now) && now >= eligible) {
    return { ...policy, nextEligibleAt: null };
  }
  return policy;
}

/**
 * T-685 §10 / R013: host-owned multiday mission policy.
 *
 * This is a thin, durable projection over the EXISTING Director budget state.
 * It does not create a second accounting system: cumulative usage is read from
 * the budget, and reservations stay the authoritative dispatch identity.
 */
export type MissionAdmission =
  | { allowed: true }
  | { allowed: false; reason: "NO_MISSION" | "REVOKED" | "HORIZON_EXPIRED" | "CALL_CEILING" | "COST_CEILING" | "PROVIDER_COOLDOWN"; nextEligibleAt: string | null };

function time(iso: string | null, nowIso: string): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : Date.parse(nowIso);
}

export function admitDirectorMission(input: {
  policy: ZaicodeDirectorMissionPolicy | null | undefined;
  budget: ZaicodeDirectorBudgetState;
  nowIso: string;
  requiredCalls?: number;
}): MissionAdmission {
  const policy = input.policy;
  if (!policy || !policy.authorityId) return { allowed: false, reason: "NO_MISSION", nextEligibleAt: null };
  if (policy.revokedAt) return { allowed: false, reason: "REVOKED", nextEligibleAt: null };
  const now = Date.parse(input.nowIso);
  const until = time(policy.until, input.nowIso);
  if (until !== null && now >= until) {
    return { allowed: false, reason: "HORIZON_EXPIRED", nextEligibleAt: null };
  }
  const eligible = time(policy.nextEligibleAt, input.nowIso);
  if (eligible !== null && now < eligible) {
    return { allowed: false, reason: "PROVIDER_COOLDOWN", nextEligibleAt: policy.nextEligibleAt };
  }
  const calls = input.requiredCalls ?? 0;
  if (policy.maxModelCalls !== null && input.budget.modelCallsUsed + calls > policy.maxModelCalls) {
    return { allowed: false, reason: "CALL_CEILING", nextEligibleAt: null };
  }
  const actual = input.budget.costActual ?? input.budget.cost;
  if (policy.maxCost !== null && input.budget.costKnown && actual !== null && actual >= policy.maxCost) {
    return { allowed: false, reason: "COST_CEILING", nextEligibleAt: null };
  }
  return { allowed: true };
}

/** Record a provider cooldown as an exact eligibility time, not an unbounded wait. */
export function withProviderCooldown(
  policy: ZaicodeDirectorMissionPolicy,
  nowIso: string,
  cooldownMs: number,
): ZaicodeDirectorMissionPolicy {
  const now = Date.parse(nowIso);
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0 || !Number.isFinite(now)) return policy;
  return { ...policy, nextEligibleAt: new Date(now + cooldownMs).toISOString() };
}

/** Explicit Stop/revoke; never derived from a timeout or a failed dispatch. */
export function revokeDirectorMission(
  policy: ZaicodeDirectorMissionPolicy,
  nowIso: string,
): ZaicodeDirectorMissionPolicy {
  return { ...policy, revokedAt: nowIso };
}
