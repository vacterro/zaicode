import { existsSync } from "node:fs";
import type { ZaicodeQualityEvidenceReceipt } from "@zcode/shared";
import { collectWorkspaceSourceIdentity } from "@zcode/shared/node";
import { createSubagentIndependentChallenger } from "./subagent-independent-challenger.js";

export {
  classifyDurableAuditCampaign,
  discoverDurableDirectorChallengeReceipts,
  type DurableAuditCampaign,
  type DurableAuditClassification,
  type DurableAuditDisposition,
} from "./durable-audit-evidence.js";
export { createSubagentIndependentChallenger } from "./subagent-independent-challenger.js";

export interface IndependentChallengerFinding {
  id: string;
  severity: "critical" | "high" | "medium" | "low";
  file?: string;
  detail: string;
}

export interface IndependentChallengerCommandReceipt {
  command: string;
  exitCode: number;
  summary?: string;
}

export interface IndependentChallengerReceipt {
  operationId: string;
  reviewerId: string;
  reviewerRole: "independent_challenger" | "director_audit";
  goalId: string;
  sourceFingerprint?: string;
  mode: "challenge" | "final_acceptance";
  inspectedFiles: readonly string[];
  verificationCommands: readonly IndependentChallengerCommandReceipt[];
  findings: readonly IndependentChallengerFinding[];
  passed: boolean;
  disposition: "approved" | "changes_required" | "blocked";
  summary: string;
  artifactPath?: string;
  /** sha256 of the exact review artifact; required when artifactPath is present. */
  artifactDigest?: string;
  recordedAt: string;
}

export interface IndependentChallengerRequest {
  sessionId: string;
  executorId: string;
  targetId: string;
  objective: string;
  workspaceRoot: string;
  sourceFingerprint?: string;
  changedFiles?: readonly string[];
  mode: "challenge" | "final_acceptance";
  abortSignal?: AbortSignal;
}

export interface IndependentChallengerPort {
  runIndependentChallenge(
    request: IndependentChallengerRequest,
  ): Promise<IndependentChallengerReceipt>;
}

export interface QualityEvidenceResolverInput {
  sessionId: string;
  targetId: string;
  objective?: string;
  workspaceRoot?: string;
  sourceFingerprint?: string;
  policyVersion?: number;
}

/**
 * SAIHANDOFF MODE 2 §19 A08/A09 — settlement fence for an independent review.
 *
 * A review is dispatched against a source generation and settles later. Between
 * those two moments the executor may mutate the source (A08) or the operator may
 * Stop the turn (A09). Neither event can be reordered away: a verdict that
 * arrives late is only usable for the generation it actually observed, and an
 * explicit Stop outranks any late positive verdict.
 */
export const STALE_REVIEW_SOURCE_GENERATION = "STALE_REVIEW_SOURCE_GENERATION";
export const EXPLICIT_STOP_REVIEW_SETTLEMENT = "EXPLICIT_STOP_REVIEW_SETTLEMENT";

export type ReviewSettlementFence =
  | { ok: true }
  | { ok: false; code: string; reason: string; nextAction: string };

async function resolveRuntimeSourceFingerprint(
  runtime: import("../internal.js").AgentRuntimeInternal,
  workspaceRoot?: string,
): Promise<string | undefined> {
  return (
    (await runtime.config.resolveSourceFingerprint?.()) ??
    (await resolveWorkspaceSourceFingerprint(workspaceRoot))
  );
}

/**
 * Decide whether a settled review verdict may still certify completion.
 *
 * `certifiedFingerprint` is the identity captured BEFORE dispatch. An undefined
 * certified identity keeps the previous contract: the receipt carries no source
 * binding and the evidence validator rejects it rather than this fence inventing
 * one. Defined identities must still match after settlement, and an aborted
 * signal ends the question regardless of the verdict.
 */
export async function fenceReviewSettlement(input: {
  runtime: import("../internal.js").AgentRuntimeInternal;
  workspaceRoot?: string;
  certifiedFingerprint?: string;
  abortSignal?: AbortSignal;
}): Promise<ReviewSettlementFence> {
  if (input.abortSignal?.aborted) {
    return {
      ok: false,
      code: EXPLICIT_STOP_REVIEW_SETTLEMENT,
      reason: `${EXPLICIT_STOP_REVIEW_SETTLEMENT}: explicit Stop settled before the independent review finished, so its late verdict cannot certify completion`,
      nextAction:
        "Keep the work stopped; re-run independent review only after the operator resumes the goal.",
    };
  }
  const certified = input.certifiedFingerprint?.trim();
  if (!certified) return { ok: true };
  const current = await resolveRuntimeSourceFingerprint(input.runtime, input.workspaceRoot);
  if (!current) {
    return {
      ok: false,
      code: STALE_REVIEW_SOURCE_GENERATION,
      reason: `${STALE_REVIEW_SOURCE_GENERATION}: the source generation the review certified is no longer provable, so the verdict cannot bind current source`,
      nextAction:
        "Restore a provable workspace source identity, then repeat the independent review on the current generation.",
    };
  }
  if (current !== certified) {
    return {
      ok: false,
      code: STALE_REVIEW_SOURCE_GENERATION,
      reason: `${STALE_REVIEW_SOURCE_GENERATION}: the review certified ${certified} but the source is ${current}; the verdict observed different bytes`,
      nextAction:
        `Re-run independent review on the current source generation (${current}) instead of reusing the verdict for ${certified}.`,
    };
  }
  return { ok: true };
}

export type QualityEvidenceResolverPort = (
  input: QualityEvidenceResolverInput,
) => Promise<readonly ZaicodeQualityEvidenceReceipt[]> | readonly ZaicodeQualityEvidenceReceipt[];

/**
 * Content-bound source identity of the workspace.
 *
 * T-659 / SAIHANDOFF MODE 2 §4: Git HEAD plus the TEXT of `git status` is not a
 * fingerprint -- every content of a modified file prints the same status line.
 * The implementation is the shared Node identity: tracked + relevant untracked
 * bytes under the project's own .gitignore policy, plus nested repositories
 * (this workspace's product lives in its own repo ignored by the outer one).
 *
 * Returns undefined when the identity cannot be proven complete; callers that
 * gate completion must then fail closed instead of accepting a receipt that
 * merely "does not disagree".
 */
export async function resolveWorkspaceSourceFingerprint(
  workspaceRoot?: string,
): Promise<string | undefined> {
  const root = workspaceRoot?.trim();
  if (!root || !existsSync(root)) return undefined;
  try {
    const identity = await collectWorkspaceSourceIdentity(root);
    return identity.authoritative && identity.identity ? identity.identity : undefined;
  } catch {
    return undefined;
  }
}

function independentProducerId(reviewerId: string): string {
  if (/^(challenger|director-audit|subagent|host:independent)[:/]/i.test(reviewerId)) {
    return reviewerId;
  }
  return `challenger:${reviewerId}`;
}

export function challengerReceiptToEvidenceReceipts(
  receipt: IndependentChallengerReceipt,
  policyVersion = 1,
): ZaicodeQualityEvidenceReceipt[] {
  const result = receipt.passed && receipt.disposition === "approved" ? "APPROVED" : "REJECTED";
  const base = {
    goalId: receipt.goalId,
    policyVersion,
    evidenceId: receipt.operationId,
    executionId: receipt.operationId,
    producerId: independentProducerId(receipt.reviewerId),
    reviewerRole: receipt.reviewerRole,
    ...(receipt.sourceFingerprint ? { sourceFingerprint: receipt.sourceFingerprint } : {}),
    ...(receipt.artifactPath ? { artifactPath: receipt.artifactPath } : {}),
    ...(receipt.artifactDigest ? { artifactDigest: receipt.artifactDigest } : {}),
    result: result as "APPROVED" | "REJECTED",
    recordedAt: receipt.recordedAt,
    summary: receipt.summary,
  };
  if (receipt.mode === "final_acceptance") {
    return [
      { ...base, obligationId: "independent_challenge", evidenceKind: "independent_review" },
      { ...base, obligationId: "independent_final_acceptance", evidenceKind: "independent_acceptance" },
    ];
  }
  return [{ ...base, obligationId: "independent_challenge", evidenceKind: "independent_review" }];
}

/** Configured adapter first, else the runtime's production subagent reviewer. */
export function resolveIndependentChallenger(
  runtime: import("../internal.js").AgentRuntimeInternal,
): IndependentChallengerPort | undefined {
  return runtime.config.independentChallenger ?? createSubagentIndependentChallenger(runtime);
}

export async function runVerificationIndependentChallenger(
  runtime: import("../internal.js").AgentRuntimeInternal,
  target: import("../deps.js").SessionGoal,
  verification: import("../deps.js").GoalCompletionVerificationOutput,
  merge: (
    board: import("../deps.js").GoalCompletionVerificationOutput,
    model: import("../deps.js").GoalCompletionVerificationOutput,
  ) => import("../deps.js").GoalCompletionVerificationOutput,
  abortSignal?: AbortSignal,
): Promise<{
  verification: import("../deps.js").GoalCompletionVerificationOutput;
  challengerReceipt: IndependentChallengerReceipt | null;
}> {
  const policy =
    runtime.config.resolveQualityPolicyForObjective?.(target.objective) ??
    runtime.config.qualityPolicy;
  // T-813: the operator's REV OFF for this project dispatches no reviewer.
  if (!policy || policy.independentReview === false) {
    return { verification, challengerReceipt: null };
  }
  const challenger = resolveIndependentChallenger(runtime);
  if (!challenger) {
    return { verification, challengerReceipt: null };
  }
  const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || "";
  const sourceFingerprint = await resolveRuntimeSourceFingerprint(runtime, workspaceRoot);
  const challengerReceipt = await challenger.runIndependentChallenge({
    sessionId: String(runtime.sessionId),
    executorId: runtime.config.executorIdentity ?? String(runtime.sessionId),
    targetId: target.targetID,
    objective: target.objective,
    workspaceRoot,
    sourceFingerprint,
    mode: "final_acceptance",
    abortSignal,
  });

  // A08/A09: the verdict settles after the dispatch, so it may not certify bytes
  // it never observed, and an explicit Stop outranks a late approval.
  const fence = await fenceReviewSettlement({
    runtime,
    workspaceRoot,
    certifiedFingerprint: sourceFingerprint,
    abortSignal,
  });
  if (!fence.ok) {
    return {
      challengerReceipt: null,
      verification: merge(verification, {
        passed: false,
        reason: fence.reason,
        nextAction: fence.nextAction,
      }),
    };
  }

  if (!challengerReceipt.passed || challengerReceipt.disposition !== "approved") {
    return {
      challengerReceipt,
      verification: merge(verification, {
        passed: false,
        reason: `independent challenger (${challengerReceipt.reviewerId}): ${challengerReceipt.summary}`,
        nextAction:
          challengerReceipt.findings.length > 0
            ? `Fix challenger findings: ${challengerReceipt.findings.map((f) => `${f.id} (${f.detail})`).join("; ")}`
            : `Address independent challenger verdict: ${challengerReceipt.summary}`,
      }),
    };
  }
  return { verification, challengerReceipt };
}
