import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ZaicodeQualityEvidenceReceipt, ZaicodeQualityObligation } from "@zcode/shared";
import { applyGoalCompletionVerdict } from "../src/runtime/methods/target-completion-application.js";
import { mergeSaipenAndModelVerification } from "../src/runtime/methods/completion-quality.js";
import type {
  IndependentChallengerPort,
  IndependentChallengerReceipt,
} from "../src/runtime/methods/independent-challenger.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { SessionGoal } from "../src/runtime/deps.js";

// SAIHANDOFF F-01 (Q1) + MODE 2 QUALITY MAX (Q01-Q20, Q30):
// Evidence-bound completion gate, independent review merge, durable strategy
// persistence, and completion write CAS fencing.

const activeGoal: SessionGoal = {
  sessionID: "sess_t281",
  targetID: "goal_t281",
  objective: "cc all",
  summaryTitle: null,
  status: "active",
  tokenBudget: null,
  tokensUsed: 0,
  timeUsedSeconds: 0,
  time: { created: 1, updated: 2 },
};

const CURRENT_FINGERPRINT = "content:aaaa1111bbbb0000111122223333444455556666777788889999aaaabbbbcccc";
const EXECUTOR_ID = "sess_t281";
const REVIEWER_ID = "challenger:worker-42";

interface Recorded {
  status?: string;
  lastUpdateInput?: Record<string, unknown>;
  changes: { action?: string; target?: SessionGoal }[];
  appendedEvents: Array<{ type: string; payload: Record<string, unknown> }>;
  writes: number;
}

const QUALITY_MAX_POLICY = {
  level: "QUALITY_MAX" as const,
  budgetHours: 72,
  source: "session" as const,
  policyVersion: 1,
};

const ALL_QUALITY_OBLIGATIONS: readonly ZaicodeQualityObligation[] = [
  "original_requirements",
  "root_cause_research",
  "alternative_evaluation",
  "implementation",
  "behavioral_verification",
  "independent_challenge",
  "refinement",
  "independent_final_acceptance",
] as const;

function validReceiptsFor(
  obligations: readonly ZaicodeQualityObligation[],
  overrides: Partial<ZaicodeQualityEvidenceReceipt> = {},
): ZaicodeQualityEvidenceReceipt[] {
  return obligations.map((obligationId, idx) => ({
    goalId: activeGoal.targetID,
    policyVersion: 1,
    obligationId,
    evidenceKind:
      obligationId === "behavioral_verification"
        ? "test_receipt"
        : obligationId === "independent_challenge"
          ? "independent_review"
          : obligationId === "independent_final_acceptance"
            ? "independent_acceptance"
            : obligationId === "root_cause_research" ||
                obligationId === "alternative_evaluation" ||
                obligationId === "refinement"
              ? "design_assessment"
              : obligationId === "original_requirements"
                ? "requirement_source"
                : "tool_execution",
    ...(obligationId === "original_requirements"
      ? { originalSourceId: `goal:${activeGoal.targetID}` }
      : {}),
    evidenceId: `ev-${obligationId}-${idx}`,
    executionId: `exec-${idx}`,
    producerId:
      obligationId === "independent_challenge" || obligationId === "independent_final_acceptance"
        ? REVIEWER_ID
        : EXECUTOR_ID,
    reviewerRole:
      obligationId === "independent_challenge" || obligationId === "independent_final_acceptance"
        ? "independent_challenger"
        : "executor",
    sourceFingerprint: CURRENT_FINGERPRINT,
    exitCode: 0,
    result:
      obligationId === "independent_challenge" || obligationId === "independent_final_acceptance"
        ? "APPROVED"
        : "PASS",
    recordedAt: "2026-11-26T22:00:00.000Z",
    ...overrides,
  }));
}

interface StubOptions {
  qualityPolicy?: typeof QUALITY_MAX_POLICY;
  priorQualityDemotions?: number;
  priorTimeline?: Array<{
    targetId: string;
    goalIteration?: number;
    verification?: Record<string, unknown>;
  }>;
  receipts?: readonly ZaicodeQualityEvidenceReceipt[];
  sourceFingerprint?: string;
  workspaceRoot?: string;
  independentChallenger?: IndependentChallengerPort;
  casRejectWrite?: boolean;
}

function runtimeStub(
  current: SessionGoal | null,
  recording: Recorded,
  options: StubOptions = {},
): AgentRuntimeInternal {
  const timeline =
    options.priorTimeline ??
    Array.from({ length: options.priorQualityDemotions ?? 0 }, (_, index) => ({
      targetId: activeGoal.targetID,
      goalIteration: index + 1,
      verification: {
        disposition: "continue",
        passed: false,
        reason: "unsupported [quality gate QUALITY_MAX v1: missing reasons]",
        quality: {
          level: "QUALITY_MAX",
          obligations: [],
          sourceFingerprint: options.sourceFingerprint ?? CURRENT_FINGERPRINT,
          // The runtime always records the original requirement from the goal
          // itself, so a real demotion timeline is missing the other seven.
          missingObligations: ALL_QUALITY_OBLIGATIONS.filter(
            (obligation) => obligation !== "original_requirements",
          ),
        },
      },
    }));

  const store = {
    updateTargetStatus: async (input: {
      sessionID: string;
      status: string;
      expectedTargetID?: string;
      expectedTargetStatus?: string;
      expectedTargetUpdatedAt?: number;
    }) => {
      recording.lastUpdateInput = input;
      if (options.casRejectWrite) return null;
      if (
        input.expectedTargetID &&
        current &&
        (current.targetID !== input.expectedTargetID ||
          (input.expectedTargetStatus && current.status !== input.expectedTargetStatus))
      ) {
        return null;
      }
      recording.writes += 1;
      recording.status = input.status;
      return { ...(current ?? activeGoal), status: input.status } as SessionGoal;
    },
  };
  const stub = {
    config: {
      ...(options.qualityPolicy ? { qualityPolicy: options.qualityPolicy } : {}),
      ...(options.receipts !== undefined
        ? { qualityEvidenceResolver: () => options.receipts! }
        : {}),
      ...(options.sourceFingerprint !== undefined
        ? { resolveSourceFingerprint: () => options.sourceFingerprint }
        : { resolveSourceFingerprint: () => CURRENT_FINGERPRINT }),
      ...(options.independentChallenger
        ? { independentChallenger: options.independentChallenger }
        : {}),
      executorIdentity: EXECUTOR_ID,
    },
    workspaceRoot: options.workspaceRoot ?? "",
    workingDirectory: options.workspaceRoot ?? "",
    rebuildProjection: async () => ({
      targetCompletionVerificationTimeline: [
        ...timeline,
        ...recording.appendedEvents.map((ev, idx) => ({
          targetId: String(ev.payload.targetId ?? activeGoal.targetID),
          goalIteration: timeline.length + idx + 1,
          verification: ev.payload.verification,
        })),
      ],
    }),
    createEvent: (type: string, payload: Record<string, unknown>) => ({ type, payload }),
    appendEvent: async (ev: { type: string; payload: Record<string, unknown> }) => {
      recording.appendedEvents.push(ev);
    },
    logger: { info: () => {}, warn: () => {} },
    readSessionTargetForContext: async () => current,
    recordTargetChanged: async (payload: { action?: string; target?: SessionGoal }) => {
      recording.changes.push(payload);
    },
    sessionId: EXECUTOR_ID,
    sessionStore: store,
  };
  return stub as unknown as AgentRuntimeInternal;
}

function recording(): Recorded {
  return { changes: [], appendedEvents: [], writes: 0 };
}

test("a COMPLETE verdict marks the goal complete with CAS expectations", async () => {
  const calls = recording();
  const result = await applyGoalCompletionVerdict.call(runtimeStub(activeGoal, calls), {
    target: activeGoal,
    traceContext: {} as never,
    verification: { disposition: "complete", passed: true, reason: "board clear: 43 done" },
  });
  assert.equal(calls.status, "complete");
  assert.equal(result.target.status, "complete");
  assert.equal(calls.lastUpdateInput?.expectedTargetID, activeGoal.targetID);
  assert.equal(calls.lastUpdateInput?.expectedTargetStatus, "active");
  assert.equal(calls.lastUpdateInput?.expectedTargetUpdatedAt, activeGoal.time.updated);
});

test("a human-blocked verdict parks the goal and never writes complete", async () => {
  const calls = recording();
  const result = await applyGoalCompletionVerdict.call(runtimeStub(activeGoal, calls), {
    target: activeGoal,
    traceContext: {} as never,
    verification: {
      disposition: "blocked_human",
      passed: false,
      reason: "SAIPEN still needs a human for 1 ticket(s) (T-1402) after 43 done",
    },
  });
  assert.equal(calls.status, "paused");
  assert.equal(result.target.status, "active");
  assert.equal(result.verification.disposition, "blocked_human");
});

test("Q30: stale completion verdict for replaced/stopped Goal A cannot complete Goal B", async () => {
  const calls = recording();
  const goalB: SessionGoal = { ...activeGoal, targetID: "goal_B", status: "active" };
  const result = await applyGoalCompletionVerdict.call(runtimeStub(goalB, calls), {
    target: activeGoal,
    traceContext: {} as never,
    verification: { disposition: "complete", passed: true, reason: "late Goal A verdict" },
  });
  assert.equal(calls.writes, 0, "Goal A verdict must NEVER complete Goal B");
  assert.equal(result.target.targetID, activeGoal.targetID);

  const casCalls = recording();
  await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, casCalls, { casRejectWrite: true }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "CAS race lost" },
    },
  );
  assert.equal(casCalls.writes, 0);
  assert.equal(casCalls.changes.length, 0);
});

test("Q01: missing obligations refuse completion", async () => {
  const calls = recording();
  const result = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, calls, { qualityPolicy: QUALITY_MAX_POLICY, receipts: [] }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "board clear" },
    },
  );
  assert.equal(calls.writes, 0);
  assert.equal(result.verification.passed, false);
  assert.equal(result.verification.disposition, "continue");
  assert.match(result.verification.nextAction ?? "", /root_cause_research/);
  assert.doesNotMatch(result.verification.reason, /missing original_requirements/);
  assert.equal(calls.appendedEvents.length, 1, "Q15: demotion is durably persisted");
});

test("Q02: all eight obligation IDs with evidence='x' or 'checked' refuse completion", async () => {
  for (const bogus of ["x", "checked", "done"]) {
    const calls = recording();
    const result = await applyGoalCompletionVerdict.call(
      runtimeStub(activeGoal, calls, { qualityPolicy: QUALITY_MAX_POLICY, receipts: [] }),
      {
        target: activeGoal,
        traceContext: {} as never,
        verification: {
          disposition: "complete",
          passed: true,
          reason: "model self-checklist",
          quality: {
            level: "QUALITY_MAX",
            obligations: ALL_QUALITY_OBLIGATIONS.map((id) => ({ id, evidence: bogus })),
          },
        },
      },
    );
    assert.equal(calls.writes, 0, `bogus prose "${bogus}" must NEVER complete QUALITY_MAX`);
    assert.equal(result.verification.passed, false);
    assert.match(result.verification.reason, /UNBACKED_PROSE_CLAIM|SELF_CERTIFICATION_REJECTED/);
  }
});

test("Q03: nonexistent artifact reference or wrong digest refuses completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-q03-"));
  try {
    const realFile = join(root, "receipt.txt");
    writeFileSync(realFile, "real test output\n", "utf8");

    const missingCalls = recording();
    const missingRes = await applyGoalCompletionVerdict.call(
      runtimeStub(activeGoal, missingCalls, {
        qualityPolicy: QUALITY_MAX_POLICY,
        workspaceRoot: root,
        receipts: validReceiptsFor(ALL_QUALITY_OBLIGATIONS),
      }),
      {
        target: activeGoal,
        traceContext: {} as never,
        verification: {
          disposition: "complete",
          passed: true,
          reason: "claims missing file",
          quality: {
            level: "QUALITY_MAX",
            obligations: ALL_QUALITY_OBLIGATIONS.map((id) => ({
              id,
              evidence: "ref",
              ...(id === "behavioral_verification" ? { artifactPath: "does-not-exist.json" } : {}),
            })),
          },
        },
      },
    );
    assert.equal(missingCalls.writes, 0);
    assert.match(missingRes.verification.reason, /ARTIFACT_NOT_FOUND/);

    const digestCalls = recording();
    const digestRes = await applyGoalCompletionVerdict.call(
      runtimeStub(activeGoal, digestCalls, {
        qualityPolicy: QUALITY_MAX_POLICY,
        workspaceRoot: root,
        receipts: validReceiptsFor(ALL_QUALITY_OBLIGATIONS),
      }),
      {
        target: activeGoal,
        traceContext: {} as never,
        verification: {
          disposition: "complete",
          passed: true,
          reason: "wrong digest",
          quality: {
            level: "QUALITY_MAX",
            obligations: ALL_QUALITY_OBLIGATIONS.map((id) => ({
              id,
              evidence: "ref",
              ...(id === "behavioral_verification"
                ? { artifactPath: "receipt.txt", artifactDigest: "0".repeat(64) }
                : {}),
            })),
          },
        },
      },
    );
    assert.equal(digestCalls.writes, 0);
    assert.match(digestRes.verification.reason, /ARTIFACT_DIGEST_MISMATCH/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Q04, Q05, Q07, Q10: stale source, failed test, unrelated goal, and self-certified audit all refuse", async () => {
  // Q04: stale source fingerprint
  const staleCalls = recording();
  const staleRes = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, staleCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: validReceiptsFor(ALL_QUALITY_OBLIGATIONS, { sourceFingerprint: "git:old000:stale111" }),
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "stale" },
    },
  );
  assert.equal(staleCalls.writes, 0);
  assert.match(staleRes.verification.reason, /STALE_SOURCE_GENERATION/);

  // Q05: failed test receipt cannot satisfy behavioral_verification
  const failedTestReceipts = validReceiptsFor(ALL_QUALITY_OBLIGATIONS).map((r) =>
    r.obligationId === "behavioral_verification" ? { ...r, exitCode: 1, result: "FAIL" as const } : r,
  );
  const failCalls = recording();
  const failRes = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, failCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: failedTestReceipts,
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "failed test" },
    },
  );
  assert.equal(failCalls.writes, 0);
  assert.match(failRes.verification.reason, /FAILED_VERIFICATION_RECEIPT/);

  // Q07: unrelated goal receipt cannot satisfy active target
  const wrongGoalCalls = recording();
  const wrongGoalRes = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, wrongGoalCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: validReceiptsFor(ALL_QUALITY_OBLIGATIONS, { goalId: "goal_unrelated_99" }),
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "other goal" },
    },
  );
  assert.equal(wrongGoalCalls.writes, 0);
  assert.match(wrongGoalRes.verification.reason, /GOAL_MISMATCH/);

  // Q10: executor self-review cannot satisfy independent_challenge
  const selfReviewReceipts = validReceiptsFor(ALL_QUALITY_OBLIGATIONS).map((r) =>
    r.obligationId === "independent_challenge"
      ? { ...r, producerId: EXECUTOR_ID, reviewerRole: "executor" as const }
      : r,
  );
  const selfCalls = recording();
  const selfRes = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, selfCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: selfReviewReceipts,
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "self audit" },
    },
  );
  assert.equal(selfCalls.writes, 0);
  assert.match(selfRes.verification.reason, /SELF_CERTIFICATION_REJECTED/);
});

test("Q06 & §11: genuine applicable evidence completes; valid N/A waiver for refinement succeeds after clean review", async () => {
  const calls = recording();
  const result = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, calls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: validReceiptsFor(ALL_QUALITY_OBLIGATIONS),
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: {
        disposition: "complete",
        passed: true,
        reason: "all obligations backed by trusted receipts",
      },
    },
  );
  assert.equal(calls.writes, 1);
  assert.equal(result.target.status, "complete");

  // §11: refinement marked NOT_APPLICABLE_WITH_JUSTIFICATION after clean independent review
  const naCalls = recording();
  const withoutRefinement = validReceiptsFor(
    ALL_QUALITY_OBLIGATIONS.filter((id) => id !== "refinement"),
  );
  const naResult = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, naCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: withoutRefinement,
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: {
        disposition: "complete",
        passed: true,
        reason: "converged cleanly on first independent review",
        quality: {
          level: "QUALITY_MAX",
          obligations: [
            {
              id: "refinement",
              status: "NOT_APPLICABLE_WITH_JUSTIFICATION",
              evidence: "Clean independent review found zero defects; no needless refactor required.",
              justification: "Clean independent review found zero defects; no needless refactor required.",
            },
          ],
        },
      },
    },
  );
  assert.equal(naCalls.writes, 1, "substantive N/A waiver for contextual refinement passes after clean challenge");
  assert.equal(naResult.target.status, "complete");

  // Mandatory obligation cannot be waived even with long justification
  const waiveMandatoryCalls = recording();
  const waiveMandatory = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, waiveMandatoryCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: validReceiptsFor(
        ALL_QUALITY_OBLIGATIONS.filter((id) => id !== "behavioral_verification"),
      ),
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: {
        disposition: "complete",
        passed: true,
        reason: "trying to waive tests",
        quality: {
          level: "QUALITY_MAX",
          obligations: [
            {
              id: "behavioral_verification",
              status: "NOT_APPLICABLE_WITH_JUSTIFICATION",
              evidence: "Skipping tests to save time even though this is an engineering change.",
              justification: "Skipping tests to save time even though this is an engineering change.",
            },
          ],
        },
      },
    },
  );
  assert.equal(waiveMandatoryCalls.writes, 0);
  assert.match(waiveMandatory.verification.reason, /INVALID_NA_WAIVER/);
});

test("Q08 & Q09: negative reviewer overrides board COMPLETE; positive reviewer never overrides protocol blocker", () => {
  // Q08: Board COMPLETE + negative reviewer -> INCOMPLETE
  const q08 = mergeSaipenAndModelVerification(
    { disposition: "complete", passed: true, reason: "SAIPEN board clear" },
    {
      disposition: "continue",
      passed: false,
      reason: "runtime failed under load",
      nextAction: "fix memory leak before completion",
      quality: {
        level: "QUALITY_MAX",
        obligations: ALL_QUALITY_OBLIGATIONS.map((id) => ({ id, evidence: "x" })),
      },
    },
  );
  assert.equal(q08.passed, false);
  assert.equal(q08.disposition, "continue");
  assert.match(q08.reason, /independent quality review rejected: runtime failed under load/);
  assert.equal(q08.quality?.protocolDisposition, "complete");
  assert.equal(q08.quality?.reviewDisposition, "continue");

  // Q09: Board blocked_human + positive reviewer -> stays blocked_human
  const q09 = mergeSaipenAndModelVerification(
    { disposition: "blocked_human", passed: false, reason: "awaiting operator decision" },
    { disposition: "complete", passed: true, reason: "looks great" },
  );
  assert.equal(q09.passed, false);
  assert.equal(q09.disposition, "blocked_human");
});

test("Q15-Q20: durable demotions advance ladder, progress resets streak, independent_review dispatches Challenger, exhaustion parks cleanly", async () => {
  // Q15 + Q16: repeated refusals persist and advance from narrow_repro -> better_evidence
  const calls = recording();
  const stub = runtimeStub(activeGoal, calls, { qualityPolicy: QUALITY_MAX_POLICY, receipts: [] });
  const r1 = await applyGoalCompletionVerdict.call(stub, {
    target: activeGoal,
    traceContext: {} as never,
    verification: { disposition: "complete", passed: true, reason: "attempt 1" },
  });
  assert.match(r1.verification.nextAction ?? "", /narrow_repro/);
  const r2 = await applyGoalCompletionVerdict.call(stub, {
    target: activeGoal,
    traceContext: {} as never,
    verification: { disposition: "complete", passed: true, reason: "attempt 2" },
  });
  assert.match(r2.verification.nextAction ?? "", /better_evidence/);

  // Q17a: changed bytes are NOT progress. The fingerprint moved but the
  // unresolved set did not, so the streak keeps advancing.
  const sameSetCalls = recording();
  const sameSetRes = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, sameSetCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: [],
      sourceFingerprint: "content:new999changed888",
      priorTimeline: [
        {
          targetId: activeGoal.targetID,
          verification: {
            disposition: "continue",
            passed: false,
            reason: "old [quality gate QUALITY_MAX v1: missing all]",
            quality: {
              level: "QUALITY_MAX",
              obligations: [],
              sourceFingerprint: "content:old111before222",
              missingObligations: ALL_QUALITY_OBLIGATIONS.filter(
                (obligation) => obligation !== "original_requirements",
              ),
            },
          },
        },
      ],
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "after unrelated code change" },
    },
  );
  assert.match(sameSetRes.verification.nextAction ?? "", /better_evidence/);

  // Q17b: a strictly smaller unresolved set IS progress and resets the streak.
  const progressCalls = recording();
  const progressRes = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, progressCalls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: [],
      priorTimeline: [
        {
          targetId: activeGoal.targetID,
          verification: {
            disposition: "continue",
            passed: false,
            reason: "old [quality gate QUALITY_MAX v1: missing all]",
            quality: {
              level: "QUALITY_MAX",
              obligations: [],
              sourceFingerprint: CURRENT_FINGERPRINT,
              missingObligations: [...ALL_QUALITY_OBLIGATIONS],
            },
          },
        },
      ],
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "one obligation evidenced" },
    },
  );
  assert.match(progressRes.verification.nextAction ?? "", /narrow_repro/);

  // Q18: 4th consecutive demotion dispatches independent_review Challenger
  let challengerDispatched = false;
  const challenger: IndependentChallengerPort = {
    runIndependentChallenge: async (req): Promise<IndependentChallengerReceipt> => {
      challengerDispatched = true;
      return {
        operationId: "chal-op-1",
        reviewerId: REVIEWER_ID,
        reviewerRole: "independent_challenger",
        goalId: req.targetId,
        sourceFingerprint: req.sourceFingerprint,
        mode: req.mode,
        inspectedFiles: ["src/core.ts"],
        verificationCommands: [{ command: "pnpm test", exitCode: 1 }],
        findings: [{ id: "F-1", severity: "high", file: "src/core.ts", detail: "null guard missing" }],
        passed: false,
        disposition: "changes_required",
        summary: "null guard missing in src/core.ts",
        recordedAt: "2026-11-26T22:05:00.000Z",
      };
    },
  };
  const q18Calls = recording();
  const q18Res = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, q18Calls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      priorQualityDemotions: 3,
      receipts: [],
      independentChallenger: challenger,
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "4th attempt" },
    },
  );
  assert.equal(challengerDispatched, true, "independent_review escalation dispatches actual Challenger");
  assert.match(q18Res.verification.nextAction ?? "", /independent_review/);
  assert.match(q18Res.verification.nextAction ?? "", /null guard missing/);

  // Q19: 5th demotion selects decompose with verifiable sub-units
  const q19Calls = recording();
  const q19Res = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, q19Calls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      priorQualityDemotions: 4,
      receipts: [],
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "5th attempt" },
    },
  );
  assert.match(q19Res.verification.nextAction ?? "", /decompose/);
  assert.match(q19Res.verification.nextAction ?? "", /Verifiable sub-units:/);

  // Q20: 6th consecutive demotion exhausts ladder and parks goal (never loops forever, never completes)
  const q20Calls = recording();
  const q20Res = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, q20Calls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      priorQualityDemotions: 5,
      receipts: [],
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "6th attempt" },
    },
  );
  assert.equal(q20Res.verification.passed, false);
  assert.equal(q20Res.verification.disposition, "blocked_external");
  assert.equal(q20Res.verification.quality?.strategyExhausted, true);
  assert.equal(q20Calls.status, "paused", "exhausted ladder parks goal for operator instead of looping forever");
});

test("Q21: a newer applicable FAIL outranks an older PASS", async () => {
  const calls = recording();
  const receipts = validReceiptsFor(ALL_QUALITY_OBLIGATIONS);
  const behavioral = receipts.find((receipt) => receipt.obligationId === "behavioral_verification")!;
  const result = await applyGoalCompletionVerdict.call(
    runtimeStub(activeGoal, calls, {
      qualityPolicy: QUALITY_MAX_POLICY,
      receipts: [
        ...receipts,
        {
          ...behavioral,
          evidenceId: "ev-newer-failing-test",
          executionId: "exec-newer-failing-test",
          exitCode: 1,
          result: "FAIL",
          recordedAt: "2026-11-26T23:00:00.000Z",
        },
      ],
    }),
    {
      target: activeGoal,
      traceContext: {} as never,
      verification: { disposition: "complete", passed: true, reason: "positive receipt hides a newer failure" },
    },
  );
  assert.equal(calls.writes, 0);
  assert.match(result.verification.reason, /NEGATIVE_RECEIPT_PRECEDENCE/);
});

test("Q22: missing goal, source, execution or unknown result fails closed", async () => {
  for (const [override, expected] of [
    [{ goalId: undefined }, /MISSING_GOAL_IDENTITY/],
    [{ sourceFingerprint: undefined }, /MISSING_SOURCE_IDENTITY/],
    [{ executionId: undefined }, /MISSING_EXECUTION_IDENTITY/],
    [{ result: "MAYBE" as never }, /UNKNOWN_RESULT/],
    [{ policyVersion: 2 }, /POLICY_MISMATCH/],
  ] as const) {
    const calls = recording();
    const result = await applyGoalCompletionVerdict.call(
      runtimeStub(activeGoal, calls, {
        qualityPolicy: QUALITY_MAX_POLICY,
        receipts: validReceiptsFor(ALL_QUALITY_OBLIGATIONS, override),
      }),
      {
        target: activeGoal,
        traceContext: {} as never,
        verification: { disposition: "complete", passed: true, reason: "bad identity" },
      },
    );
    assert.equal(calls.writes, 0, String(expected));
    assert.match(result.verification.reason, expected);
  }
});
