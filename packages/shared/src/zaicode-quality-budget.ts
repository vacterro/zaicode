/**
 * T-650 / SAIHANDOFF MODE 2 §13: Genuine multiday elapsed-time resource budget
 * accounting, separated cleanly from continuation safety counts.
 *
 * A "72 h" campaign budget enforces a real 72-hour elapsed envelope instead of
 * disguising `72 * 6 = 432` continuations as elapsed time. Continuation counts
 * stay a separate safety ceiling. Accounting survives restarts because the
 * caller persists `startedAtMs` and cumulative counters.
 */

export type ZaicodeBudgetProviderWaitPolicy = "wall_clock" | "exclude_provider_wait";

export interface ZaicodeGoalBudgetAccounting {
  /** Epoch ms when this goal campaign started (durable across restarts). */
  startedAtMs: number;
  /** Authorized elapsed time envelope in milliseconds (e.g. 72h = 259_200_000). */
  authorizedElapsedMs: number;
  /** Cumulative active execution duration where observed (ms). */
  activeExecutionMs: number;
  /** Cumulative provider-wait duration where observed (ms). */
  providerWaitMs: number;
  /** Whether provider wait counts toward elapsed budget (exposed to operator). */
  providerWaitPolicy: ZaicodeBudgetProviderWaitPolicy;
  /** Actual continuations spent so far. */
  continuationsSpent: number;
  /** Separate continuation safety ceiling (null = derived from policy or none). */
  continuationAllowance: number | null;
  /** Model tokens spent where available. */
  tokensUsed: number;
  /** Optional token ceiling. */
  tokenBudget: number | null;
  /** Monetary spend in USD where available. */
  monetarySpendUsd: number | null;
  /** Optional monetary ceiling in USD. */
  monetaryBudgetUsd: number | null;
  /** Consecutive no-progress episodes. */
  noProgressCount: number;
  /** Optional no-progress safety ceiling. */
  noProgressLimit: number | null;
}

export type ZaicodeGoalBudgetReasonCode =
  | "OK"
  | "ELAPSED_BUDGET_EXHAUSTED"
  | "CONTINUATION_ALLOWANCE_EXHAUSTED"
  | "TOKEN_BUDGET_EXHAUSTED"
  | "MONETARY_BUDGET_EXHAUSTED"
  | "NO_PROGRESS_EXHAUSTED";

export interface ZaicodeGoalBudgetVerdict {
  allowed: boolean;
  exhausted: boolean;
  reasonCode: ZaicodeGoalBudgetReasonCode;
  reason: string;
  /** Effective elapsed duration charged against `authorizedElapsedMs`. */
  effectiveElapsedMs: number;
  /** Remaining authorized elapsed duration in milliseconds (>= 0). */
  remainingElapsedMs: number;
  /** Remaining continuation safety allowance (null when unbounded). */
  remainingContinuations: number | null;
  providerWaitPolicy: ZaicodeBudgetProviderWaitPolicy;
}

export const ZAICODE_HOUR_MS = 3_600_000;

export function authorizedElapsedMsForHours(hours: number): number {
  const safeHours =
    Number.isFinite(hours) && hours > 0 ? Math.min(24 * 365, hours) : 1;
  return Math.round(safeHours * ZAICODE_HOUR_MS);
}

/**
 * Evaluate whether an open goal campaign still has authorized resource budget.
 * Never silently renews budgets; exhaustion is explicit and never false DONE.
 */
export function evaluateZaicodeGoalBudget(
  accounting: ZaicodeGoalBudgetAccounting,
  nowMs: number = Date.now(),
): ZaicodeGoalBudgetVerdict {
  const rawElapsedMs = Math.max(0, nowMs - accounting.startedAtMs);
  const deductedWaitMs =
    accounting.providerWaitPolicy === "exclude_provider_wait"
      ? Math.min(rawElapsedMs, Math.max(0, accounting.providerWaitMs))
      : 0;
  const effectiveElapsedMs = Math.max(0, rawElapsedMs - deductedWaitMs);
  const remainingElapsedMs = Math.max(0, accounting.authorizedElapsedMs - effectiveElapsedMs);
  const remainingContinuations =
    accounting.continuationAllowance !== null
      ? Math.max(0, accounting.continuationAllowance - accounting.continuationsSpent)
      : null;

  if (accounting.authorizedElapsedMs > 0 && effectiveElapsedMs >= accounting.authorizedElapsedMs) {
    const hours = (accounting.authorizedElapsedMs / ZAICODE_HOUR_MS).toFixed(1).replace(/\.0$/, "");
    return {
      allowed: false,
      exhausted: true,
      reasonCode: "ELAPSED_BUDGET_EXHAUSTED",
      reason: `elapsed campaign budget exhausted (${hours}h, policy=${accounting.providerWaitPolicy})`,
      effectiveElapsedMs,
      remainingElapsedMs: 0,
      remainingContinuations,
      providerWaitPolicy: accounting.providerWaitPolicy,
    };
  }
  if (
    accounting.continuationAllowance !== null &&
    accounting.continuationsSpent >= accounting.continuationAllowance
  ) {
    return {
      allowed: false,
      exhausted: true,
      reasonCode: "CONTINUATION_ALLOWANCE_EXHAUSTED",
      reason: `continuation safety allowance exhausted (${accounting.continuationsSpent}/${accounting.continuationAllowance})`,
      effectiveElapsedMs,
      remainingElapsedMs,
      remainingContinuations: 0,
      providerWaitPolicy: accounting.providerWaitPolicy,
    };
  }
  if (
    accounting.tokenBudget !== null &&
    accounting.tokenBudget > 0 &&
    accounting.tokensUsed >= accounting.tokenBudget
  ) {
    return {
      allowed: false,
      exhausted: true,
      reasonCode: "TOKEN_BUDGET_EXHAUSTED",
      reason: `token budget exhausted (${accounting.tokensUsed}/${accounting.tokenBudget})`,
      effectiveElapsedMs,
      remainingElapsedMs,
      remainingContinuations,
      providerWaitPolicy: accounting.providerWaitPolicy,
    };
  }
  if (
    accounting.monetaryBudgetUsd !== null &&
    accounting.monetaryBudgetUsd > 0 &&
    accounting.monetarySpendUsd !== null &&
    accounting.monetarySpendUsd >= accounting.monetaryBudgetUsd
  ) {
    return {
      allowed: false,
      exhausted: true,
      reasonCode: "MONETARY_BUDGET_EXHAUSTED",
      reason: `monetary budget exhausted ($${accounting.monetarySpendUsd.toFixed(2)}/$${accounting.monetaryBudgetUsd.toFixed(2)})`,
      effectiveElapsedMs,
      remainingElapsedMs,
      remainingContinuations,
      providerWaitPolicy: accounting.providerWaitPolicy,
    };
  }
  if (
    accounting.noProgressLimit !== null &&
    accounting.noProgressLimit > 0 &&
    accounting.noProgressCount >= accounting.noProgressLimit
  ) {
    return {
      allowed: false,
      exhausted: true,
      reasonCode: "NO_PROGRESS_EXHAUSTED",
      reason: `no-progress budget exhausted (${accounting.noProgressCount}/${accounting.noProgressLimit})`,
      effectiveElapsedMs,
      remainingElapsedMs,
      remainingContinuations,
      providerWaitPolicy: accounting.providerWaitPolicy,
    };
  }
  return {
    allowed: true,
    exhausted: false,
    reasonCode: "OK",
    reason: "within authorized resource envelope",
    effectiveElapsedMs,
    remainingElapsedMs,
    remainingContinuations,
    providerWaitPolicy: accounting.providerWaitPolicy,
  };
}
