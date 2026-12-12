import assert from "node:assert/strict";
import { test } from "node:test";
import type { GoalCompletionVerificationOutput } from "@zcode/contracts";
import {
  mergeSaipenAndModelVerification,
  qualityPromptFor,
} from "../src/runtime/methods/completion-quality.js";

/**
 * T-650: the verifier merge is the seam between the deterministic board verdict
 * and the independent model pass. The board keeps disposition/evidence; only an
 * evidenced quality block crosses over, so a model that fails to produce one
 * cannot silently satisfy the gate.
 */

const boardVerdict: GoalCompletionVerificationOutput = {
  disposition: "complete",
  passed: true,
  reason: "board clear: 43 done",
};

const modelWithQuality: GoalCompletionVerificationOutput = {
  passed: true,
  reason: "all obligations evidenced",
  quality: {
    level: "QUALITY_MAX",
    obligations: [{ id: "implementation", evidence: "src/queue.ts:1" }],
  },
};

test("T650-M1: the prompt obligations follow the effective policy level", () => {
  assert.equal(qualityPromptFor(undefined), undefined);
  assert.deepEqual(
    qualityPromptFor({
      level: "BALANCED",
      budgetHours: 12,
      source: "global",
      policyVersion: 1,
    }),
    { level: "BALANCED", obligations: ["implementation", "behavioral_verification"] },
  );
  const max = qualityPromptFor({
    level: "QUALITY_MAX",
    budgetHours: 72,
    source: "session",
    policyVersion: 1,
  });
  assert.equal(max?.obligations.length, 8);
});

test("T650-M2: when both board and reviewer pass, merged keeps complete and attaches quality dispositions", () => {
  const merged = mergeSaipenAndModelVerification(boardVerdict, modelWithQuality);
  assert.equal(merged.disposition, "complete");
  assert.equal(merged.passed, true);
  assert.equal(merged.reason, "board clear: 43 done");
  assert.deepEqual(merged.quality, {
    ...modelWithQuality.quality,
    protocolDisposition: "complete",
    reviewDisposition: "complete",
  });
});

test("T650-M3: Q08/Q09 board COMPLETE cannot override negative reviewer and positive reviewer cannot override blocker", () => {
  const merged = mergeSaipenAndModelVerification(boardVerdict, {
    passed: false,
    reason: "runtime failed",
    nextAction: "fix the runtime",
  });
  assert.equal(merged.passed, false);
  assert.equal(merged.disposition, "continue");
  assert.match(merged.reason, /runtime failed/);

  // T-825: the verifier prompt defines an empty next action as "only a human can go on".
  const humanBound = mergeSaipenAndModelVerification(boardVerdict, {
    passed: false,
    reason: "the operator has not looked at the game",
  });
  assert.equal(humanBound.passed, false);
  assert.equal(humanBound.disposition, "blocked_human");
  assert.equal(humanBound.nextAction, undefined);

  const blocked = mergeSaipenAndModelVerification(
    { disposition: "blocked_human", passed: false, reason: "operator decision needed" },
    modelWithQuality,
  );
  assert.equal(blocked.passed, false);
  assert.equal(blocked.disposition, "blocked_human");
  assert.equal(blocked.quality?.protocolDisposition, "blocked_human");
  assert.equal(blocked.quality?.reviewDisposition, "complete");
});

test("T650-M4: without a board verdict the model verdict is authoritative", () => {
  assert.deepEqual(mergeSaipenAndModelVerification(null, modelWithQuality), modelWithQuality);
});

test("T650-M5: the verifier request names the effective policy and its obligations", async () => {
  const { formatGoalCompletionVerificationPrompt } = await import("@zcode/contracts");
  const goal = {
    sessionID: "sess_t650",
    targetID: "goal_t650",
    objective: "finish the campaign",
    summaryTitle: null,
    status: "active",
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    time: { created: 1, updated: 2 },
  } as never;
  const prompt = formatGoalCompletionVerificationPrompt(goal, {
    level: "QUALITY_MAX",
    obligations: ["original_requirements", "implementation", "behavioral_verification"],
  });
  assert.match(prompt, /QUALITY_MAX/);
  assert.match(prompt, /original_requirements/);
  assert.match(prompt, /behavioral_verification/);
  assert.match(prompt, /evidence pointer/);
});

test("T650-M6: the escalation ladder clamps to its documented steps", async () => {
  const { zaicodeQualityEscalationFor } = await import("@zcode/shared");
  assert.equal(zaicodeQualityEscalationFor({ consecutiveDemotions: 1 }), "narrow_repro");
  assert.equal(zaicodeQualityEscalationFor({ consecutiveDemotions: 2 }), "better_evidence");
  assert.equal(zaicodeQualityEscalationFor({ consecutiveDemotions: 3 }), "alternative_solution");
  assert.equal(zaicodeQualityEscalationFor({ consecutiveDemotions: 4 }), "independent_review");
  assert.equal(zaicodeQualityEscalationFor({ consecutiveDemotions: 5 }), "decompose");
  assert.equal(zaicodeQualityEscalationFor({ consecutiveDemotions: 99 }), "decompose");
});
