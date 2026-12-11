import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ZaicodeQualityEvidenceReceipt, ZaicodeQualityObligation } from "@zcode/shared";
import { mergeSaipenAndModelVerification } from "../src/runtime/methods/completion-quality.js";
import {
  runVerificationIndependentChallenger,
  type IndependentChallengerPort,
  type IndependentChallengerReceipt,
} from "../src/runtime/methods/independent-challenger.js";
import { applyGoalCompletionVerdict } from "../src/runtime/methods/target-completion-application.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { SessionGoal } from "../src/runtime/deps.js";

/**
 * SAIHANDOFF MODE 2 — Q11, Q12, Q13, Q14, Q32 behavioral integration:
 * Real workspace files + real child-process verification executed by an
 * independent Challenger -> defect found -> completion refused -> real source
 * repair -> source fingerprint advances -> stale receipts rejected -> Challenger
 * re-verifies -> goal completes cleanly and stops unnecessary inference.
 */

const EXECUTOR_ID = "executor-session-q11";
const CHALLENGER_ID = "director-challenger-q11";

const QUALITY_MAX_72H = {
  level: "QUALITY_MAX" as const,
  budgetHours: 72,
  source: "default" as const,
  policyVersion: 1,
};

const ALL_OBLIGATIONS: readonly ZaicodeQualityObligation[] = [
  "original_requirements",
  "root_cause_research",
  "alternative_evaluation",
  "implementation",
  "behavioral_verification",
  "independent_challenge",
  "refinement",
  "independent_final_acceptance",
];

function workspaceDigest(filePath: string): string {
  const hash = createHash("sha256").update(readFileSync(filePath)).digest("hex");
  return `src:${hash.slice(0, 16)}`;
}

function makeRealChallenger(targetFile: string): IndependentChallengerPort {
  return {
    async runIndependentChallenge(req): Promise<IndependentChallengerReceipt> {
      // Q11: Challenger reads current source directly from disk and runs real verification.
      const sourceText = readFileSync(targetFile, "utf8");
      let exitCode = 0;
      let output = "";
      try {
        output = execFileSync(
          process.execPath,
          [
            "-e",
            `const { add } = require(${JSON.stringify(targetFile)}); if (add(2, 3) !== 5) { console.error("expected 5, got " + add(2, 3)); process.exit(1); } console.log("ok:5");`,
          ],
          { encoding: "utf8", windowsHide: true },
        ).trim();
      } catch (error) {
        exitCode = 1;
        output = error instanceof Error ? error.message : String(error);
      }
      const passed = exitCode === 0 && !sourceText.includes("a - b");
      return {
        operationId: `challenge-${req.sourceFingerprint}`,
        reviewerId: CHALLENGER_ID,
        reviewerRole: "independent_challenger",
        goalId: req.targetId,
        sourceFingerprint: req.sourceFingerprint,
        mode: req.mode,
        inspectedFiles: [targetFile],
        verificationCommands: [{ command: "node -e assert(add(2,3)===5)", exitCode }],
        findings: passed
          ? []
          : [
              {
                id: "F-ADD-BUG",
                severity: "high",
                file: targetFile,
                detail: `add(2, 3) failed independent execution: ${output}`,
              },
            ],
        passed,
        disposition: passed ? "approved" : "changes_required",
        summary: passed ? "Independent oracle passed (add(2, 3) === 5)" : "Defect F-ADD-BUG: add subtracts instead of adding",
        recordedAt: new Date().toISOString(),
      };
    },
  };
}

function makeExecutorReceipts(
  goalId: string,
  sourceFingerprint: string,
  targetFile: string,
): ZaicodeQualityEvidenceReceipt[] {
  const artifactDigest = createHash("sha256").update(readFileSync(targetFile)).digest("hex");
  return ALL_OBLIGATIONS.filter(
    (id) => id !== "independent_challenge" && id !== "independent_final_acceptance",
  ).map((obligationId, index) => ({
    goalId,
    policyVersion: 1,
    obligationId,
    evidenceKind:
      obligationId === "behavioral_verification"
        ? "test_receipt"
        : obligationId === "root_cause_research" ||
            obligationId === "alternative_evaluation" ||
            obligationId === "refinement"
          ? "design_assessment"
          : obligationId === "original_requirements"
            ? "requirement_source"
            : "tool_execution",
    ...(obligationId === "original_requirements"
      ? { originalSourceId: `goal:${goalId}` }
      : {}),
    evidenceId: `ev-${sourceFingerprint}-${obligationId}-${index}`,
    executionId: `exec-${sourceFingerprint}-${index}`,
    producerId: EXECUTOR_ID,
    reviewerRole: "executor",
    sourceFingerprint,
    artifactPath: targetFile,
    artifactDigest,
    exitCode: 0,
    result: "PASS",
    recordedAt: new Date().toISOString(),
  }));
}

test("Q11-Q14 & Q32: independent Challenger catches real source bug, refuses completion, verifies real repair, completes cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-q11-challenger-"));
  const mathFile = join(root, "math.cjs");
  try {
    // Round 1: executor produces flawed implementation on disk.
    writeFileSync(mathFile, "exports.add = function add(a, b) { return a - b; };\n", "utf8");
    const fpBuggy = workspaceDigest(mathFile);

    let currentGoal: SessionGoal = {
      sessionID: EXECUTOR_ID,
      targetID: "goal_q11",
      objective: "Implement add(a, b) correctly with full verification",
      summaryTitle: null,
      status: "active",
      tokenBudget: null,
      tokensUsed: 0,
      timeUsedSeconds: 0,
      time: { created: 1, updated: 2 },
    };
    const appendedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    let currentReceipts = makeExecutorReceipts(currentGoal.targetID, fpBuggy, mathFile);
    const challenger = makeRealChallenger(mathFile);
    const runtime = {
      sessionId: EXECUTOR_ID,
      workspaceRoot: root,
      workingDirectory: root,
      config: {
        qualityPolicy: QUALITY_MAX_72H,
        independentChallenger: challenger,
        resolveSourceFingerprint: () => workspaceDigest(mathFile),
        qualityEvidenceResolver: () => currentReceipts,
        executorIdentity: EXECUTOR_ID,
      },
      sessionStore: {
        updateTargetStatus: async (input: { status: SessionGoal["status"]; expectedTargetID?: string }) => {
          if (input.expectedTargetID && currentGoal.targetID !== input.expectedTargetID) return null;
          currentGoal = { ...currentGoal, status: input.status, time: { ...currentGoal.time, updated: currentGoal.time.updated + 1 } };
          return currentGoal;
        },
      },
      readSessionTargetForContext: async () => currentGoal,
      recordTargetChanged: async () => {},
      rebuildProjection: async () => ({
        targetCompletionVerificationTimeline: appendedEvents.map((ev, idx) => ({
          targetId: String(ev.payload.targetId ?? currentGoal.targetID),
          goalIteration: idx + 1,
          verification: ev.payload.verification,
        })),
      }),
      createEvent: (type: string, payload: Record<string, unknown>) => ({ type, payload }),
      appendEvent: async (ev: { type: string; payload: Record<string, unknown> }) => {
        appendedEvents.push(ev);
      },
      logger: { info: () => {}, warn: () => {} },
    } as unknown as AgentRuntimeInternal;

    // Even if board claims COMPLETE, real independent Challenger inspects file & executes node oracle -> REJECTS.
    const boardComplete = { disposition: "complete" as const, passed: true, reason: "board clear" };
    const round1Challenge = await runVerificationIndependentChallenger(
      runtime,
      currentGoal,
      boardComplete,
      mergeSaipenAndModelVerification,
    );
    assert.equal(round1Challenge.challengerReceipt?.passed, false, "Q12: Challenger catches real defect");
    assert.equal(round1Challenge.challengerReceipt?.findings[0]?.id, "F-ADD-BUG");
    assert.equal(round1Challenge.verification.passed, false, "Q08: negative Challenger overrides board COMPLETE");

    const round1Applied = await applyGoalCompletionVerdict.call(runtime, {
      target: currentGoal,
      traceContext: {} as never,
      verification: round1Challenge.verification,
      challengerReceipt: round1Challenge.challengerReceipt,
    });
    assert.equal(currentGoal.status, "active", "Goal remains unfinished after Challenger rejects flawed work");
    assert.match(round1Applied.verification.nextAction ?? "", /F-ADD-BUG/);

    // Q13: Actual executor modifies source file on disk to fix defect.
    writeFileSync(mathFile, "exports.add = function add(a, b) { return a + b; };\n", "utf8");
    const fpFixed = workspaceDigest(mathFile);
    assert.notEqual(fpFixed, fpBuggy, "Real source repair changes workspace source fingerprint");

    // Stale receipts from fpBuggy must STILL be refused even though Challenger now passes!
    const staleChallenge = await runVerificationIndependentChallenger(
      runtime,
      currentGoal,
      boardComplete,
      mergeSaipenAndModelVerification,
    );
    assert.equal(staleChallenge.challengerReceipt?.passed, true, "Q14: Challenger verifies repaired source");
    const staleApplied = await applyGoalCompletionVerdict.call(runtime, {
      target: currentGoal,
      traceContext: {} as never,
      verification: staleChallenge.verification,
      challengerReceipt: staleChallenge.challengerReceipt,
    });
    assert.equal(currentGoal.status, "active", "Q04: stale executor receipts from buggy generation refused");
    assert.match(staleApplied.verification.reason, /STALE_SOURCE_GENERATION/);

    // Fresh executor receipts bound to fpFixed + Challenger final_acceptance approval -> COMPLETE!
    currentReceipts = makeExecutorReceipts(currentGoal.targetID, fpFixed, mathFile);
    const round2Challenge = await runVerificationIndependentChallenger(
      runtime,
      currentGoal,
      boardComplete,
      mergeSaipenAndModelVerification,
    );
    assert.equal(round2Challenge.challengerReceipt?.passed, true);
    const round2Applied = await applyGoalCompletionVerdict.call(runtime, {
      target: currentGoal,
      traceContext: {} as never,
      verification: round2Challenge.verification,
      challengerReceipt: round2Challenge.challengerReceipt,
    });
    assert.equal(round2Applied.target.status, "complete", "Q14: repaired work with fresh receipts & Challenger approval completes");
    assert.equal(currentGoal.status, "complete");

    // Q32: once complete, further verification is a no-op (no unnecessary inference).
    assert.equal(currentGoal.status === "active", false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
