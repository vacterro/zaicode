import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeSaipenAndModelVerification } from "../src/runtime/methods/completion-quality.js";
import {
  runVerificationIndependentChallenger,
  type IndependentChallengerPort,
  type IndependentChallengerReceipt,
} from "../src/runtime/methods/independent-challenger.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { SessionGoal } from "../src/runtime/deps.js";

/**
 * SAIHANDOFF MODE 2 §19 A08/A09 — review settlement fencing.
 *
 * A08: a positive reviewer verdict that settles AFTER the certified source
 * generation changed cannot certify the new bytes.
 * A09: an explicit Stop settles the turn; a late positive review and the
 * explicit Stop must not be reordered. Stop wins.
 */

const QUALITY_MAX_72H = {
  level: "QUALITY_MAX" as const,
  budgetHours: 72,
  source: "default" as const,
  policyVersion: 1,
};

function makeGoal(): SessionGoal {
  return {
    sessionID: "executor-session-a08",
    targetID: "goal_a08",
    objective: "Hold review fencing under a mutating workspace",
    summaryTitle: null,
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    time: { created: 1, updated: 2 },
  };
}

function approvedReceipt(
  request: Parameters<IndependentChallengerPort["runIndependentChallenge"]>[0],
): IndependentChallengerReceipt {
  return {
    operationId: `challenge-${request.mode}`,
    reviewerId: "reviewer-a08",
    reviewerRole: "independent_challenger",
    goalId: request.targetId,
    sourceFingerprint: request.sourceFingerprint,
    mode: request.mode,
    inspectedFiles: [],
    verificationCommands: [],
    findings: [],
    passed: true,
    disposition: "approved",
    summary: "review clean",
    recordedAt: new Date().toISOString(),
  };
}

function makeRuntime(options: {
  getFingerprint: () => string | undefined;
  challenger: IndependentChallengerPort;
}): AgentRuntimeInternal {
  return {
    sessionId: "executor-session-a08",
    workspaceRoot: process.cwd(),
    workingDirectory: process.cwd(),
    config: {
      qualityPolicy: QUALITY_MAX_72H,
      independentChallenger: options.challenger,
      resolveSourceFingerprint: () => options.getFingerprint(),
      executorIdentity: "executor-session-a08",
    },
    logger: { info: () => {}, warn: () => {} },
  } as unknown as AgentRuntimeInternal;
}

test("A08: an approved review that settles after the source changed cannot certify the new generation", async () => {
  let fingerprint = "gen-A";
  // The executor mutates the source while the reviewer is still running.
  const challenger: IndependentChallengerPort = {
    async runIndependentChallenge(request) {
      fingerprint = "gen-B";
      return approvedReceipt(request);
    },
  };
  const result = await runVerificationIndependentChallenger(
    makeRuntime({ getFingerprint: () => fingerprint, challenger }),
    makeGoal(),
    { disposition: "complete", passed: true, reason: "board clear" },
    mergeSaipenAndModelVerification,
  );

  assert.equal(result.challengerReceipt, null, "stale approval is not attached to the verdict");
  assert.equal(result.verification.passed, false, "stale approval cannot complete the goal");
  assert.match(result.verification.reason, /STALE_REVIEW_SOURCE_GENERATION/);
});

test("A08 control: an approved review on an unchanged generation still certifies", async () => {
  const fingerprint = "gen-unchanged";
  const challenger: IndependentChallengerPort = {
    async runIndependentChallenge(request) {
      return approvedReceipt(request);
    },
  };
  const result = await runVerificationIndependentChallenger(
    makeRuntime({ getFingerprint: () => fingerprint, challenger }),
    makeGoal(),
    { disposition: "complete", passed: true, reason: "board clear" },
    mergeSaipenAndModelVerification,
  );

  assert.equal(result.challengerReceipt?.disposition, "approved");
  assert.equal(result.verification.passed, true);
});

test("A09: an explicit Stop before a late approved review wins over that review", async () => {
  const controller = new AbortController();
  const challenger: IndependentChallengerPort = {
    async runIndependentChallenge(request) {
      controller.abort();
      return approvedReceipt(request);
    },
  };
  const result = await runVerificationIndependentChallenger(
    makeRuntime({ getFingerprint: () => "gen-unchanged", challenger }),
    makeGoal(),
    { disposition: "complete", passed: true, reason: "board clear" },
    mergeSaipenAndModelVerification,
    controller.signal,
  );

  assert.equal(result.challengerReceipt, null, "late approval is discarded after Stop");
  assert.equal(result.verification.passed, false, "Stop keeps the goal from completing");
  assert.match(result.verification.reason, /EXPLICIT_STOP_REVIEW_SETTLEMENT/);
});
