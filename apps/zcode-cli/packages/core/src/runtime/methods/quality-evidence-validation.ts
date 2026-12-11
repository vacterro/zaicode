import {
  ZAICODE_QUALITY_WAIVABLE_OBLIGATIONS,
  type ZaicodeQualityEvidenceKind,
  type ZaicodeQualityEvidenceReceipt,
  type ZaicodeQualityObligation,
} from "@zcode/shared";
import type { SessionGoal } from "../deps.js";
import { resolveArtifactOnDisk } from "./quality-evidence-artifacts.js";

/**
 * Obligation-specific receipt acceptance (T-659 / SAIHANDOFF MODE 2 §8).
 *
 * A positive receipt must not hide a newer negative one; an unknown result
 * fails closed; a missing goal, source or execution identity is not "no
 * disagreement"; and an implementation receipt cannot satisfy independent
 * acceptance.
 */

export type QualityEvidenceRejectionCode =
  | "MISSING_OBLIGATION"
  | "UNBACKED_PROSE_CLAIM"
  | "ARTIFACT_NOT_FOUND"
  | "ARTIFACT_DIGEST_MISMATCH"
  | "ARTIFACT_DIGEST_MISSING"
  | "STALE_SOURCE_GENERATION"
  | "MISSING_SOURCE_IDENTITY"
  | "MISSING_GOAL_IDENTITY"
  | "MISSING_EXECUTION_IDENTITY"
  | "MISSING_ORIGINAL_SOURCE"
  | "UNKNOWN_RESULT"
  | "POLICY_MISMATCH"
  | "NEGATIVE_RECEIPT_PRECEDENCE"
  | "WRONG_EVIDENCE_KIND"
  | "FAILED_VERIFICATION_RECEIPT"
  | "SELF_CERTIFICATION_REJECTED"
  | "GOAL_MISMATCH"
  | "INVALID_NA_WAIVER";

export interface QualityObligationRejection {
  id: ZaicodeQualityObligation;
  code: QualityEvidenceRejectionCode;
  detail: string;
}

export const INDEPENDENT_OBLIGATIONS: ReadonlySet<ZaicodeQualityObligation> = new Set([
  "independent_challenge",
  "independent_final_acceptance",
]);

/**
 * Obligations that judge a concrete source generation. The acceptance path
 * requires the receipt to name the CURRENT generation; a missing fingerprint on
 * either side is not "no disagreement", it is unproven identity.
 */
export const SOURCE_BOUND_OBLIGATIONS: ReadonlySet<ZaicodeQualityObligation> = new Set([
  "root_cause_research",
  "alternative_evaluation",
  "behavioral_verification",
  "refinement",
  "independent_challenge",
  "independent_final_acceptance",
]);

/**
 * Obligation-specific evidence kinds. An implementation receipt cannot satisfy
 * independent acceptance, and an unrelated artifact cannot prove a behavioural
 * test passed.
 */
export const ALLOWED_EVIDENCE_KINDS: Readonly<
  Record<ZaicodeQualityObligation, readonly ZaicodeQualityEvidenceKind[]>
> = {
  original_requirements: ["requirement_source"],
  // MODE 2 §5: a design obligation is satisfied by an ASSESSED artifact, never
  // by bare artifact existence or integrity (`artifact_file`).
  root_cause_research: ["design_assessment"],
  alternative_evaluation: ["design_assessment"],
  implementation: ["source_change", "tool_execution"],
  behavioral_verification: ["test_receipt"],
  independent_challenge: ["independent_review"],
  refinement: ["design_assessment"],
  independent_final_acceptance: ["independent_acceptance"],
};

export const ALLOWED_RESULTS: ReadonlySet<ZaicodeQualityEvidenceReceipt["result"]> = new Set([
  "PASS",
  "FAIL",
  "APPROVED",
  "REJECTED",
  "NOT_APPLICABLE",
]);

const INDEPENDENT_PRODUCER_RE = /^(challenger|director-audit|subagent|host:independent)[:/]/i;
const TRUSTED_EXECUTOR_PRODUCER_RE = /^(host|saipen|tool)[:/]/i;

export function recordedAtMs(receipt: ZaicodeQualityEvidenceReceipt): number {
  const parsed = Date.parse(receipt.recordedAt ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isNegativeReceipt(receipt: ZaicodeQualityEvidenceReceipt): boolean {
  return (
    receipt.result === "FAIL" ||
    receipt.result === "REJECTED" ||
    (typeof receipt.exitCode === "number" && receipt.exitCode !== 0)
  );
}

export function validateReceiptAgainstConstraints(input: {
  obligation: ZaicodeQualityObligation;
  receipt: ZaicodeQualityEvidenceReceipt;
  target: SessionGoal;
  executorId: string;
  policyVersion: number;
  currentSourceFingerprint?: string;
  workspaceRoot?: string;
}): QualityObligationRejection | null {
  const {
    obligation,
    receipt,
    target,
    executorId,
    policyVersion,
    currentSourceFingerprint,
    workspaceRoot,
  } = input;
  if (!receipt.goalId) {
    return {
      id: obligation,
      code: "MISSING_GOAL_IDENTITY",
      detail: `receipt ${receipt.evidenceId || "<unknown>"} carries no goal identity`,
    };
  }
  if (receipt.goalId !== target.targetID) {
    return {
      id: obligation,
      code: "GOAL_MISMATCH",
      detail: `receipt ${receipt.evidenceId} belongs to goal ${receipt.goalId}, not ${target.targetID}`,
    };
  }
  if (!receipt.evidenceId?.trim()) {
    return {
      id: obligation,
      code: "UNBACKED_PROSE_CLAIM",
      detail: `a ${obligation} receipt carries no evidence identity`,
    };
  }
  const allowedKinds = ALLOWED_EVIDENCE_KINDS[obligation];
  if (!receipt.evidenceKind || !allowedKinds.includes(receipt.evidenceKind)) {
    return {
      id: obligation,
      code: "WRONG_EVIDENCE_KIND",
      detail: `${obligation} requires ${allowedKinds.join("|")}, got ${String(receipt.evidenceKind)}`,
    };
  }
  if (!receipt.result || !ALLOWED_RESULTS.has(receipt.result)) {
    return {
      id: obligation,
      code: "UNKNOWN_RESULT",
      detail: `receipt ${receipt.evidenceId} has an unknown result ${String(receipt.result)}`,
    };
  }
  if (receipt.policyVersion !== policyVersion) {
    return {
      id: obligation,
      code: "POLICY_MISMATCH",
      detail: `receipt ${receipt.evidenceId} was judged under policy ${String(receipt.policyVersion)}, active policy is ${policyVersion}`,
    };
  }
  if (obligation === "original_requirements" && !receipt.originalSourceId?.trim()) {
    return {
      id: obligation,
      code: "MISSING_ORIGINAL_SOURCE",
      detail: `receipt ${receipt.evidenceId} does not name the original requirement source`,
    };
  }
  if (SOURCE_BOUND_OBLIGATIONS.has(obligation)) {
    if (!receipt.sourceFingerprint?.trim() || !currentSourceFingerprint) {
      return {
        id: obligation,
        code: "MISSING_SOURCE_IDENTITY",
        detail: `receipt ${receipt.evidenceId} and the live source must both name a source generation`,
      };
    }
    if (receipt.sourceFingerprint !== currentSourceFingerprint) {
      return {
        id: obligation,
        code: "STALE_SOURCE_GENERATION",
        detail: `receipt ${receipt.evidenceId} reflects ${receipt.sourceFingerprint}, current source is ${currentSourceFingerprint}`,
      };
    }
  }
  if (obligation === "implementation") {
    // A source_change receipt binds the concrete file bytes; a tool_execution
    // receipt binds the whole source generation. One of the two must be real.
    if (receipt.evidenceKind === "source_change") {
      if (!receipt.artifactPath?.trim() || !receipt.artifactDigest?.trim()) {
        return {
          id: obligation,
          code: "ARTIFACT_DIGEST_MISSING",
          detail: `implementation receipt ${receipt.evidenceId} must carry the written file and its digest`,
        };
      }
    } else if (!receipt.sourceFingerprint?.trim() || !currentSourceFingerprint) {
      return {
        id: obligation,
        code: "MISSING_SOURCE_IDENTITY",
        detail: `implementation receipt ${receipt.evidenceId} and the live source must both name a source generation`,
      };
    } else if (receipt.sourceFingerprint !== currentSourceFingerprint) {
      return {
        id: obligation,
        code: "STALE_SOURCE_GENERATION",
        detail: `implementation receipt ${receipt.evidenceId} reflects ${receipt.sourceFingerprint}, current source is ${currentSourceFingerprint}`,
      };
    }
  }
  if (receipt.artifactPath) {
    if (!receipt.artifactDigest?.trim()) {
      return {
        id: obligation,
        code: "ARTIFACT_DIGEST_MISSING",
        detail: `receipt ${receipt.evidenceId} names an artifact without its digest`,
      };
    }
    const disk = resolveArtifactOnDisk(receipt.artifactPath, workspaceRoot);
    if (!disk.ok) {
      return { id: obligation, code: disk.code, detail: disk.detail };
    }
    if (receipt.artifactDigest.toLowerCase() !== disk.digest.toLowerCase()) {
      return {
        id: obligation,
        code: "ARTIFACT_DIGEST_MISMATCH",
        detail: `artifact digest mismatch for ${receipt.artifactPath}`,
      };
    }
  }
  if (isNegativeReceipt(receipt)) {
    return {
      id: obligation,
      code: "FAILED_VERIFICATION_RECEIPT",
      detail: `receipt ${receipt.evidenceId} recorded ${receipt.result}${typeof receipt.exitCode === "number" ? ` (exit ${receipt.exitCode})` : ""}`,
    };
  }
  if (receipt.result === "NOT_APPLICABLE") {
    if (
      !ZAICODE_QUALITY_WAIVABLE_OBLIGATIONS.has(obligation) ||
      (receipt.summary ?? "").trim().length < 20
    ) {
      return {
        id: obligation,
        code: "INVALID_NA_WAIVER",
        detail: `${obligation} cannot be waived by this receipt`,
      };
    }
  }
  if (!receipt.executionId?.trim()) {
    return {
      id: obligation,
      code: "MISSING_EXECUTION_IDENTITY",
      detail: `receipt ${receipt.evidenceId} carries no execution identity`,
    };
  }
  if (!receipt.producerId?.trim()) {
    return {
      id: obligation,
      code: "SELF_CERTIFICATION_REJECTED",
      detail: `${obligation} receipt carries no producer identity`,
    };
  }
  if (INDEPENDENT_OBLIGATIONS.has(obligation)) {
    const role = receipt.reviewerRole;
    if (role !== "independent_challenger" && role !== "director_audit") {
      return {
        id: obligation,
        code: "SELF_CERTIFICATION_REJECTED",
        detail: `${obligation} requires an independent reviewer role, got ${String(role)}`,
      };
    }
    if (receipt.producerId.trim() === executorId) {
      return {
        id: obligation,
        code: "SELF_CERTIFICATION_REJECTED",
        detail: `executor (${executorId}) cannot self-certify ${obligation}`,
      };
    }
    if (!INDEPENDENT_PRODUCER_RE.test(receipt.producerId.trim())) {
      return {
        id: obligation,
        code: "SELF_CERTIFICATION_REJECTED",
        detail: `${obligation} producer ${receipt.producerId} is not an independent review authority`,
      };
    }
  } else if (
    receipt.producerId.trim() !== executorId &&
    !TRUSTED_EXECUTOR_PRODUCER_RE.test(receipt.producerId.trim())
  ) {
    return {
      id: obligation,
      code: "UNBACKED_PROSE_CLAIM",
      detail: `${obligation} producer ${receipt.producerId} is not the executor or a trusted Host producer`,
    };
  }
  return null;
}
