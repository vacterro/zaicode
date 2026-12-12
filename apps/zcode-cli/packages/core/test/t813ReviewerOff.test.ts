import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResolvedZaicodeQualityPolicy } from "@zcode/shared";
import { mergeSaipenAndModelVerification } from "../src/runtime/methods/completion-quality.js";
import {
  runVerificationIndependentChallenger,
  type IndependentChallengerPort,
} from "../src/runtime/methods/independent-challenger.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { SessionGoal } from "../src/runtime/deps.js";

/**
 * T-813: the operator turned the project's Reviewer (REV) OFF, yet an
 * "Independent quality challenge" subagent still ran on every completion.
 * REV OFF reaches the runtime as `independentReview: false` on the resolved
 * policy; the challenger must not be dispatched then, and must still run when
 * the operator leaves REV on.
 */

const GOAL: SessionGoal = {
  sessionID: "sess-t813",
  targetID: "goal_t813",
  objective: "Fix the composer menu",
  summaryTitle: null,
  status: "active",
  tokenBudget: null,
  tokensUsed: 0,
  timeUsedSeconds: 0,
  time: { created: 1, updated: 2 },
};

function runtimeWith(policy: ResolvedZaicodeQualityPolicy, calls: string[]): AgentRuntimeInternal {
  const challenger: IndependentChallengerPort = {
    async runIndependentChallenge(req) {
      calls.push(req.targetId);
      return {
        operationId: "op-t813",
        reviewerId: "reviewer-t813",
        reviewerRole: "independent_challenger",
        goalId: req.targetId,
        sourceFingerprint: req.sourceFingerprint,
        mode: req.mode,
        inspectedFiles: [],
        verificationCommands: [],
        findings: [],
        passed: true,
        disposition: "approved",
        summary: "approved",
        recordedAt: new Date().toISOString(),
      };
    },
  };
  return {
    sessionId: GOAL.sessionID,
    workspaceRoot: "",
    workingDirectory: "",
    config: {
      qualityPolicy: policy,
      independentChallenger: challenger,
      resolveSourceFingerprint: () => "src:t813",
      executorIdentity: GOAL.sessionID,
    },
    readSessionTargetForContext: async () => GOAL,
    logger: { info: () => {}, warn: () => {} },
  } as unknown as AgentRuntimeInternal;
}

const BOARD = { disposition: "complete" as const, passed: true, reason: "board clear" };
const QUALITY_MAX = {
  level: "QUALITY_MAX" as const,
  budgetHours: 72,
  source: "default" as const,
  policyVersion: 1,
};

test("T813-R1: REV OFF dispatches no independent challenger", async () => {
  const calls: string[] = [];
  const result = await runVerificationIndependentChallenger(
    runtimeWith({ ...QUALITY_MAX, independentReview: false }, calls),
    GOAL,
    BOARD,
    mergeSaipenAndModelVerification,
  );
  assert.deepEqual(calls, [], "the reviewer the operator switched off was dispatched");
  assert.equal(result.challengerReceipt, null);
  assert.equal(result.verification, BOARD, "the verdict passes through untouched");
});

test("T813-R2: REV on (absent or true) still dispatches the challenger", async () => {
  for (const policy of [QUALITY_MAX, { ...QUALITY_MAX, independentReview: true }]) {
    const calls: string[] = [];
    const result = await runVerificationIndependentChallenger(
      runtimeWith(policy, calls),
      GOAL,
      BOARD,
      mergeSaipenAndModelVerification,
    );
    assert.deepEqual(calls, [GOAL.targetID]);
    assert.equal(result.challengerReceipt?.passed, true);
  }
});
