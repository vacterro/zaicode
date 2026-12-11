import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorBudgetReservation,
  type ZaicodeDirectorBudgetState,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";

/** A single Quick3 audit iteration dispatches 3 bounded waves (core, second, performance). */
export const ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS = ZAICODE_AUDIT_QUICK3_PROFILE.waves.length;

/** Default bounded model-dispatch cap when the operator leaves maxModelCalls unset. */
export function resolveDirectorModelCallLimit(
  mode: "UNTIL_CLEAN" | "BOUNDED",
  maxIterations: number | null,
  configuredLimit?: number | null,
): number {
  if (typeof configuredLimit === "number" && Number.isInteger(configuredLimit) && configuredLimit >= 1) {
    return configuredLimit;
  }
  return mode === "BOUNDED"
    ? Math.max(1, maxIterations ?? 1) * ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS
    : 24;
}

export function createInitialDirectorBudget(
  mode: "UNTIL_CLEAN" | "BOUNDED",
  maxIterations: number | null,
  config?: ZaicodeDirectorConfig,
): ZaicodeDirectorBudgetState {
  const explicit = config?.budgets.maxModelCalls;
  const hasExplicitLimit = typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1;
  // SAIHANDOFF XXVI §6: recursive autonomy has no artificial model-call cap by
  // default. An explicitly configured positive number still caps it, and
  // BOUNDED keeps its operator-chosen iteration budget.
  const unbounded =
    mode === "UNTIL_CLEAN" && (config?.budgets.unlimitedModelCalls === true || !hasExplicitLimit);
  return {
    modelCallsUsed: 0,
    modelCallLimit: resolveDirectorModelCallLimit(mode, maxIterations, explicit),
    ...(unbounded ? { unlimitedModelCalls: true } : {}),
    auditIterationsOpened: 0,
    modelDispatchesReserved: 0,
    modelDispatchesCompleted: 0,
    tokensUsed: null,
    costKnown: false,
    cost: null,
    costActual: null,
    reservations: [],
  };
}

/** Normalize persisted budget records (including pre-D4 campaigns without reservation arrays). */
export function normalizeDirectorBudget(budget: ZaicodeDirectorBudgetState): ZaicodeDirectorBudgetState {
  const reservations = Array.isArray(budget.reservations) ? budget.reservations : [];
  if (reservations.length === 0) {
    const uncertain = budget.modelDispatchesUncertain ?? 0;
    const reserved = budget.modelDispatchesReserved ?? 0;
    const completed = budget.modelDispatchesCompleted ?? budget.modelCallsUsed ?? 0;
    if (!budget.legacyDispatches && completed + reserved + uncertain > 0) {
      // 早期记录没有可恢复的请求 ID。保留已用次数，并把未归属的预留计为不确定消耗。
      budget.legacyDispatches = { completed, uncertain: reserved + uncertain };
    }
    budget.reservations = reservations;
    budget.auditIterationsOpened ??= 0;
    budget.tokensUsed ??= null;
    budget.costActual = budget.cost ?? budget.costActual ?? null;
  }
  recomputeBudgetTotals(budget);
  return budget;
}

export function directorCommittedCalls(budget: ZaicodeDirectorBudgetState): number {
  return normalizeDirectorBudget(budget).modelCallsUsed;
}

export function directorCostExceeded(
  budget: ZaicodeDirectorBudgetState,
  costCeiling: number | null,
): boolean {
  if (costCeiling === null) return false;
  const actual = budget.costActual ?? budget.cost;
  return budget.costKnown && actual !== null && actual >= costCeiling;
}

export function canAffordDirectorDispatch(
  budget: ZaicodeDirectorBudgetState,
  costCeiling: number | null,
  requiredCalls: number,
  unlimitedModelCalls = false,
): { allowed: boolean; reason: "NONE" | "MODEL_CALL_LIMIT" | "COST_CEILING" } {
  if (directorCostExceeded(budget, costCeiling)) {
    return { allowed: false, reason: "COST_CEILING" };
  }
  if (!unlimitedModelCalls) {
    const committed = directorCommittedCalls(budget);
    if (committed + requiredCalls > budget.modelCallLimit) {
      return { allowed: false, reason: "MODEL_CALL_LIMIT" };
    }
  }
  return { allowed: true, reason: "NONE" };
}

/**
 * Durably reserve model-dispatch budget BEFORE launching paid wave work.
 * Idempotent on `reservationKey` so restarts or repeated ACKs never double-charge.
 */
export function reserveDirectorDispatches(
  budget: ZaicodeDirectorBudgetState,
  input: {
    reservationKey: string;
    auditCampaignId: string;
    workspaceKey: string;
    calls: number;
    isNewIteration: boolean;
    costCeiling: number | null;
    unlimitedModelCalls?: boolean;
    at: string;
  },
): { reserved: boolean; duplicate: boolean; reason: "NONE" | "MODEL_CALL_LIMIT" | "COST_CEILING" } {
  normalizeDirectorBudget(budget);
  const existing = budget.reservations!.find((entry) => entry.reservationKey === input.reservationKey);
  if (existing) {
    return { reserved: true, duplicate: true, reason: "NONE" };
  }
  const check = canAffordDirectorDispatch(
    budget,
    input.costCeiling,
    input.calls,
    input.unlimitedModelCalls === true,
  );
  if (!check.allowed) {
    return { reserved: false, duplicate: false, reason: check.reason };
  }
  const record: ZaicodeDirectorBudgetReservation = {
    reservationKey: input.reservationKey,
    auditCampaignId: input.auditCampaignId,
    workspaceKey: input.workspaceKey,
    reservedCalls: input.calls,
    completedCalls: 0,
    status: "reserved",
    reservedAt: input.at,
    settledAt: null,
  };
  budget.reservations!.push(record);
  if (input.isNewIteration) {
    budget.auditIterationsOpened = (budget.auditIterationsOpened ?? 0) + 1;
  }
  recomputeBudgetTotals(budget);
  return { reserved: true, duplicate: false, reason: "NONE" };
}

/** Release a reservation only when dispatch failed before any wave started. */
export function releaseDirectorReservation(
  budget: ZaicodeDirectorBudgetState,
  reservationKey: string,
  at: string,
): boolean {
  normalizeDirectorBudget(budget);
  const entry = budget.reservations!.find((item) => item.reservationKey === reservationKey);
  if (!entry || entry.status === "settled") return false;
  entry.reservedCalls = 0;
  entry.completedCalls = 0;
  entry.status = "settled";
  entry.settledAt = at;
  recomputeBudgetTotals(budget);
  return true;
}

/** Count actual wave dispatches executed by a Quick3 audit campaign (including retries). */
export function countAuditWaveDispatches(audit: ZaicodeAuditCampaign): number {
  let total = 0;
  for (const wave of audit.waves) {
    if (typeof wave.attempt === "number" && wave.attempt > 0) {
      total += wave.attempt;
    } else if (wave.jobId || wave.status !== "pending") {
      total += 1;
    }
  }
  return total;
}

/**
 * Reconcile open reservations for a terminal audit campaign against its actual
 * wave dispatches so un-dispatched pending waves are freed while spent calls
 * remain durably accounted across restarts.
 */
export function settleDirectorAuditReservation(
  budget: ZaicodeDirectorBudgetState,
  audit: ZaicodeAuditCampaign,
  at: string,
): void {
  normalizeDirectorBudget(budget);
  const matching = budget.reservations!.filter(
    (entry) => entry.auditCampaignId === audit.campaignId && entry.status === "reserved",
  );
  if (matching.length === 0) return;
  const actualDispatches = countAuditWaveDispatches(audit);
  const alreadyCompleted = budget.reservations!
    .filter((entry) => entry.auditCampaignId === audit.campaignId && entry.status === "settled")
    .reduce((sum, entry) => sum + entry.completedCalls, 0);
  const remainingActual = Math.max(0, actualDispatches - alreadyCompleted);
  const primary = matching[0]!;
  primary.completedCalls = remainingActual;
  primary.reservedCalls = 0;
  primary.status = "settled";
  primary.settledAt = at;
  for (let index = 1; index < matching.length; index += 1) {
    const extra = matching[index]!;
    extra.completedCalls = 0;
    extra.reservedCalls = 0;
    extra.status = "settled";
    extra.settledAt = at;
  }
  recomputeBudgetTotals(budget);
}

/** T-619: settle one reserved non-audit Director model call (e.g. handoff synthesis). */
export function settleDirectorSingleReservation(
  budget: ZaicodeDirectorBudgetState,
  reservationKey: string,
  completedCalls: number,
  at: string,
  uncertain = false,
): boolean {
  normalizeDirectorBudget(budget);
  const entry = budget.reservations!.find((item) => item.reservationKey === reservationKey);
  if (!entry || entry.status === "settled") return false;
  entry.reservedCalls = 0;
  entry.completedCalls = Math.max(0, Math.trunc(completedCalls));
  if (uncertain) entry.uncertainCalls = 1;
  entry.status = "settled";
  entry.settledAt = at;
  recomputeBudgetTotals(budget);
  return true;
}

/** T-619: settle unsettled reserved calls when an operator stops a campaign. */
export function settleOpenReservationsOnStop(
  budget: ZaicodeDirectorBudgetState,
  at: string,
): void {
  normalizeDirectorBudget(budget);
  let changed = false;
  for (const entry of budget.reservations!) {
    if (entry.status !== "reserved") continue;
    entry.reservedCalls = 0;
    entry.status = "settled";
    entry.settledAt = at;
    changed = true;
  }
  if (changed) recomputeBudgetTotals(budget);
}

function recomputeBudgetTotals(budget: ZaicodeDirectorBudgetState): void {
  const reservations = budget.reservations ?? [];
  let reserved = 0;
  let completed = budget.legacyDispatches?.completed ?? 0;
  let uncertain = budget.legacyDispatches?.uncertain ?? 0;
  for (const entry of reservations) {
    if (entry.status === "reserved") reserved += entry.reservedCalls;
    completed += entry.completedCalls;
    uncertain += entry.uncertainCalls ?? 0;
  }
  budget.modelDispatchesReserved = reserved;
  budget.modelDispatchesCompleted = completed;
  budget.modelDispatchesUncertain = uncertain;
  budget.modelCallsUsed = completed + reserved + uncertain;
  budget.costActual = budget.cost ?? budget.costActual ?? null;
}
