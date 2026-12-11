import {
  evaluateZaicodeGoalBudget,
  type ZaicodeBudgetProviderWaitPolicy,
} from "@zcode/shared";
import {
  readZaicodeGoalBudgetRecord,
  spentZaicodeGoalContinuations,
  writeZaicodeGoalBudgetRecord,
} from "./zaicodeGoalLedgers.js";

export interface ZaicodeGoalContinuationBudgetSpec {
  continuationLimit?: number;
  authorizedElapsedMs?: number;
  nowMs?: number;
  providerWaitPolicy?: ZaicodeBudgetProviderWaitPolicy;
  tokenBudget?: number | null;
  monetaryBudgetUsd?: number | null;
  monetarySpendUsd?: number | null;
  noProgressLimit?: number | null;
}

export function resolveInitialZaicodeGoalBudget(
  intentId: string,
  fresh: boolean,
): { continuations: number; startedAtMs: number } {
  const existingBudget = fresh ? null : readZaicodeGoalBudgetRecord(intentId);
  const continuations = fresh
    ? 0
    : (existingBudget?.continuations ?? spentZaicodeGoalContinuations(intentId));
  const startedAtMs = fresh
    ? Date.now()
    : (existingBudget?.startedAtMs && existingBudget.startedAtMs > 0
        ? existingBudget.startedAtMs
        : Date.now());
  if (fresh) {
    writeZaicodeGoalBudgetRecord(intentId, {
      continuations: 0,
      startedAtMs,
      activeExecutionMs: 0,
      providerWaitMs: 0,
      tokensUsed: 0,
      noProgressCount: 0,
    });
  }
  return { continuations, startedAtMs };
}

export function checkZaicodeGoalContinuationBudget(input: {
  intentId: string;
  continuations: number;
  startedAtMs?: number;
  defaultLimit: number;
  continuationLimitOrBudget?: number | ZaicodeGoalContinuationBudgetSpec;
}): { allowed: boolean; reason?: string } {
  const budgetSpec: ZaicodeGoalContinuationBudgetSpec =
    typeof input.continuationLimitOrBudget === "number"
      ? { continuationLimit: input.continuationLimitOrBudget }
      : (input.continuationLimitOrBudget ?? {});
  const limit =
    typeof budgetSpec.continuationLimit === "number" &&
    Number.isFinite(budgetSpec.continuationLimit) &&
    budgetSpec.continuationLimit > 0
      ? Math.trunc(budgetSpec.continuationLimit)
      : input.defaultLimit;
  if (
    typeof budgetSpec.authorizedElapsedMs === "number" &&
    Number.isFinite(budgetSpec.authorizedElapsedMs) &&
    budgetSpec.authorizedElapsedMs > 0
  ) {
    const ledger = readZaicodeGoalBudgetRecord(input.intentId);
    const verdict = evaluateZaicodeGoalBudget(
      {
        startedAtMs: ledger?.startedAtMs || input.startedAtMs || budgetSpec.nowMs || Date.now(),
        authorizedElapsedMs: budgetSpec.authorizedElapsedMs,
        activeExecutionMs: ledger?.activeExecutionMs ?? 0,
        providerWaitMs: ledger?.providerWaitMs ?? 0,
        providerWaitPolicy: budgetSpec.providerWaitPolicy ?? "wall_clock",
        continuationsSpent: input.continuations,
        continuationAllowance: limit,
        tokensUsed: ledger?.tokensUsed ?? 0,
        tokenBudget: budgetSpec.tokenBudget ?? null,
        monetarySpendUsd: budgetSpec.monetarySpendUsd ?? null,
        monetaryBudgetUsd: budgetSpec.monetaryBudgetUsd ?? null,
        noProgressCount: ledger?.noProgressCount ?? 0,
        noProgressLimit: budgetSpec.noProgressLimit ?? null,
      },
      budgetSpec.nowMs ?? Date.now(),
    );
    return verdict.allowed ? { allowed: true } : { allowed: false, reason: verdict.reason };
  }
  if (input.continuations >= limit) {
    return { allowed: false, reason: "continuation budget exhausted" };
  }
  return { allowed: true };
}
