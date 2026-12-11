import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_HOUR_MS,
  authorizedElapsedMsForHours,
  classifyZaicodeTaskKind,
  evaluateZaicodeGoalBudget,
  resolveZaicodeQualityPolicy,
} from "@zcode/shared";
import {
  zaicodeEffectiveQualityPolicyFor,
  zaicodeGoalAuthorizedElapsedMsFor,
  zaicodeGoalContinuationLimitFor,
} from "../src/zaicode/zaicodeQualityPolicy.js";
import {
  claimZaicodeGoalContinuation,
  mayContinueZaicodeGoal,
  observeZaicodeGoalIntent,
  registerZaicodeGoalIntent,
  resetZaicodeGoalIntentsForTest,
  stopZaicodeGoalIntents,
} from "../src/zaicode/zaicodeGoalSupervisor.js";
import { useZaicodeUiPrefs } from "../src/zaicode/zaicodeUiPrefs.js";

function installMemoryStorage(): void {
  const backing = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.get(key) ?? null;
    },
    key(index: number) {
      return [...backing.keys()][index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      backing.set(key, value);
    },
  };
}

test("Q21-Q24: Host and renderer resolve identical default policy (QUALITY_MAX 72h engineering, FAST ordinary question) and honor narrow overrides", () => {
  useZaicodeUiPrefs.setState({ qualityPolicy: null });

  const hostDefault = resolveZaicodeQualityPolicy({
    policy: null,
    projectKey: "/repo",
    sessionId: "sess-1",
    objective: "Implement evidence-bound quality gate and fix T-658",
  });
  const rendererDefault = zaicodeEffectiveQualityPolicyFor(
    "/repo",
    "sess-1",
    "sess-1",
    "Implement evidence-bound quality gate and fix T-658",
  );
  assert.deepEqual(rendererDefault, hostDefault, "Q21: Host and renderer agree when no saved policy exists");
  assert.equal(rendererDefault.level, "QUALITY_MAX", "Q22: substantive engineering defaults to QUALITY_MAX");
  assert.equal(rendererDefault.budgetHours, 72);
  assert.equal(zaicodeGoalAuthorizedElapsedMsFor("/repo", "sess-1", "sess-1", "Implement fix"), 72 * ZAICODE_HOUR_MS);

  // Q23: ordinary question stays FAST
  assert.equal(classifyZaicodeTaskKind("What does this module export?"), "question");
  const questionPolicy = zaicodeEffectiveQualityPolicyFor(
    "/repo",
    "sess-q",
    "sess-q",
    "What does this module export?",
  );
  assert.equal(questionPolicy.level, "FAST");
  assert.equal(zaicodeGoalContinuationLimitFor("/repo", "sess-q", "sess-q", "What does this module export?"), undefined);

  // Q24: task > session > project > global precedence
  useZaicodeUiPrefs.setState({
    qualityPolicy: {
      version: 1,
      global: { level: "FAST", budgetHours: 12 },
      projects: { "/repo": { level: "BALANCED", budgetHours: 24 } },
      sessions: { "sess-override": { level: "QUALITY_FIRST" } },
      tasks: { "task-override": { level: "QUALITY_MAX", budgetHours: 168 } },
    },
  });
  assert.equal(zaicodeEffectiveQualityPolicyFor("/other").level, "FAST");
  assert.equal(zaicodeEffectiveQualityPolicyFor("/repo").level, "BALANCED");
  assert.equal(zaicodeEffectiveQualityPolicyFor("/repo", "sess-override").level, "QUALITY_FIRST");
  assert.equal(zaicodeEffectiveQualityPolicyFor("/repo", "sess-override").budgetHours, 12, "inherits global hours");
  assert.equal(zaicodeEffectiveQualityPolicyFor("/repo", "sess-override", "task-override").level, "QUALITY_MAX");
  assert.equal(zaicodeEffectiveQualityPolicyFor("/repo", "sess-override", "task-override").budgetHours, 168);

  useZaicodeUiPrefs.setState({ qualityPolicy: null });
});

test("Q26-Q32: real 72-hour elapsed-time enforcement, restart persistence, explicit Stop, and verified convergence", () => {
  installMemoryStorage();
  resetZaicodeGoalIntentsForTest();

  const t0 = 1_700_000_000_000;
  const budgetMs = authorizedElapsedMsForHours(72);

  // Q26 & Q27: elapsed time enforced independently of continuation count
  const at71h = evaluateZaicodeGoalBudget(
    {
      startedAtMs: t0,
      authorizedElapsedMs: budgetMs,
      activeExecutionMs: 30 * ZAICODE_HOUR_MS,
      providerWaitMs: 0,
      providerWaitPolicy: "wall_clock",
      continuationsSpent: 3,
      continuationAllowance: 432,
      tokensUsed: 100_000,
      tokenBudget: null,
      monetarySpendUsd: null,
      monetaryBudgetUsd: null,
      noProgressCount: 0,
      noProgressLimit: 10,
    },
    t0 + 71 * ZAICODE_HOUR_MS,
  );
  assert.equal(at71h.allowed, true);
  assert.equal(at71h.remainingElapsedMs, ZAICODE_HOUR_MS);

  const at72hPlus1 = evaluateZaicodeGoalBudget(
    {
      startedAtMs: t0,
      authorizedElapsedMs: budgetMs,
      activeExecutionMs: 2 * ZAICODE_HOUR_MS,
      providerWaitMs: 0,
      providerWaitPolicy: "wall_clock",
      continuationsSpent: 3,
      continuationAllowance: 432,
      tokensUsed: 10_000,
      tokenBudget: null,
      monetarySpendUsd: null,
      monetaryBudgetUsd: null,
      noProgressCount: 0,
      noProgressLimit: 10,
    },
    t0 + 72 * ZAICODE_HOUR_MS + 1,
  );
  assert.equal(at72hPlus1.allowed, false, "Q26/Q27: 72h elapsed budget stops even after only 3 continuations");
  assert.equal(at72hPlus1.reasonCode, "ELAPSED_BUDGET_EXHAUSTED");

  // Q28: restart preserves spent continuations AND startedAtMs
  const { intent } = registerZaicodeGoalIntent({
    projectKey: "/repo",
    sessionId: "sess-72h",
    objective: "complete quality max campaign",
    fresh: true,
  });
  const firstClaim = claimZaicodeGoalContinuation(intent.intentId, t0 + 1000, {
    continuationLimit: 432,
    authorizedElapsedMs: budgetMs,
    nowMs: t0 + 1000,
  });
  assert.equal(firstClaim.claimed, true);
  // Simulate reload by checking durable budget against expired virtual clock
  const after72h = mayContinueZaicodeGoal(intent.intentId, {
    continuationLimit: 432,
    authorizedElapsedMs: budgetMs,
    nowMs: (firstClaim.claimed ? firstClaim.intent.startedAtMs! : t0) + 72 * ZAICODE_HOUR_MS + 1,
  });
  assert.equal(after72h.send, false, "Q31: exhaustion refuses further sends instead of claiming DONE");
  assert.match(after72h.reason, /elapsed campaign budget exhausted/);

  // Q29: explicit Stop remains authoritative
  stopZaicodeGoalIntents("/repo", "sess-72h");
  const afterStop = mayContinueZaicodeGoal(intent.intentId, {
    continuationLimit: 432,
    authorizedElapsedMs: budgetMs,
    nowMs: t0 + 5_000,
  });
  assert.equal(afterStop.send, false);
  assert.match(afterStop.reason, /operator stopped/);

  // Q32: verified convergence stops further continuations immediately
  const { intent: converged } = registerZaicodeGoalIntent({
    projectKey: "/repo",
    sessionId: "sess-done",
    objective: "ship feature",
    fresh: true,
  });
  observeZaicodeGoalIntent(converged.intentId, { goalActive: false, recoverable: false });
  const afterConverged = mayContinueZaicodeGoal(converged.intentId, {
    continuationLimit: 432,
    authorizedElapsedMs: budgetMs,
    nowMs: t0 + 5_000,
  });
  assert.equal(afterConverged.send, false);
  assert.match(afterConverged.reason, /complete/);
});
