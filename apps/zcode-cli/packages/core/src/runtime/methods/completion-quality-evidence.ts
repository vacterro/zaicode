import {
  ZAICODE_QUALITY_WAIVABLE_OBLIGATIONS,
  requiredZaicodeQualityObligations,
  type ResolvedZaicodeQualityPolicy,
  type ZaicodeQualityEvidenceReceipt,
  type ZaicodeQualityObligation,
} from "@zcode/shared";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  challengerReceiptToEvidenceReceipts,
  discoverDurableDirectorChallengeReceipts,
  resolveWorkspaceSourceFingerprint,
  type IndependentChallengerReceipt,
} from "./independent-challenger.js";
import {
  goalRequirementReceipt,
  mintDesignAssessmentReceipts,
  resolveArtifactOnDisk,
} from "./quality-evidence-artifacts.js";
import {
  INDEPENDENT_OBLIGATIONS,
  isNegativeReceipt,
  recordedAtMs,
  validateReceiptAgainstConstraints,
  type QualityEvidenceRejectionCode,
  type QualityObligationRejection,
} from "./quality-evidence-validation.js";

export type { QualityEvidenceRejectionCode, QualityObligationRejection };

export interface QualityEvidenceValidationResult {
  complete: boolean;
  required: readonly ZaicodeQualityObligation[];
  satisfied: readonly ZaicodeQualityObligation[];
  notApplicable: readonly ZaicodeQualityObligation[];
  missing: readonly ZaicodeQualityObligation[];
  rejections: readonly QualityObligationRejection[];
  sourceFingerprint?: string;
}

const TRIVIAL_CLAIM_RE =
  /^(?:x|ok|yes|done|pass|passed|true|checked|verified|n\/a|na|none|[\w-]+:\s*(?:checked|done|ok|pass|verified))$/i;

/**
 * Resolve model-proposed obligation claims against authoritative Host/runtime
 * evidence. Arbitrary prose ("x", "checked") and unbacked claims never pass.
 */
export async function resolveAndValidateQualityEvidence(input: {
  runtime: AgentRuntimeInternal;
  target: SessionGoal;
  policy: ResolvedZaicodeQualityPolicy;
  verification: GoalCompletionVerificationOutput;
  challengerReceipt?: IndependentChallengerReceipt | null;
}): Promise<QualityEvidenceValidationResult> {
  const { runtime, target, policy, verification, challengerReceipt } = input;
  const required = requiredZaicodeQualityObligations(policy.level, {
    independentReview: policy.independentReview,
  });
  const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || undefined;
  const executorId =
    runtime.config?.executorIdentity?.trim() || String(runtime.sessionId ?? "executor");
  const currentSourceFingerprint =
    (await runtime.config?.resolveSourceFingerprint?.()) ??
    (await resolveWorkspaceSourceFingerprint(workspaceRoot));

  const trustedReceipts: ZaicodeQualityEvidenceReceipt[] = [];
  if (runtime.config?.qualityEvidenceResolver) {
    const resolved = await runtime.config.qualityEvidenceResolver({
      sessionId: String(runtime.sessionId),
      targetId: target.targetID,
      objective: target.objective,
      workspaceRoot,
      sourceFingerprint: currentSourceFingerprint,
      policyVersion: policy.policyVersion,
    });
    trustedReceipts.push(...resolved);
  } else if (workspaceRoot) {
    trustedReceipts.push(
      ...discoverDurableDirectorChallengeReceipts({
        workspaceRoot,
        goalId: target.targetID,
        objective: target.objective,
        sourceFingerprint: currentSourceFingerprint,
        policyVersion: policy.policyVersion,
      }),
    );
  }
  if (challengerReceipt) {
    trustedReceipts.push(
      ...challengerReceiptToEvidenceReceipts(challengerReceipt, policy.policyVersion),
    );
  }
  trustedReceipts.push(goalRequirementReceipt(target, policy));
  trustedReceipts.push(
    ...mintDesignAssessmentReceipts({
      target,
      policy,
      claims: verification.quality?.obligations ?? [],
      workspaceRoot,
      currentSourceFingerprint,
    }),
  );

  const claimedById = new Map(
    (verification.quality?.obligations ?? []).map((entry) => [entry.id, entry] as const),
  );
  const satisfied: ZaicodeQualityObligation[] = [];
  const notApplicable: ZaicodeQualityObligation[] = [];
  const missing: ZaicodeQualityObligation[] = [];
  const rejections: QualityObligationRejection[] = [];

  for (const obligation of required) {
    const claim = claimedById.get(obligation);
    const applicable = trustedReceipts
      .filter((receipt) => receipt.obligationId === obligation)
      .sort((left, right) => recordedAtMs(right) - recordedAtMs(left));
    const newestNegative = applicable.find(isNegativeReceipt);

    // 1. Explicit NOT_APPLICABLE_WITH_JUSTIFICATION (§11)
    if (claim?.status === "NOT_APPLICABLE_WITH_JUSTIFICATION") {
      const justification = (claim.justification ?? claim.evidence ?? "").trim();
      const hasCleanChallenge = trustedReceipts.some(
        (receipt) =>
          (receipt.obligationId === "independent_challenge" ||
            receipt.obligationId === "independent_final_acceptance") &&
          validateReceiptAgainstConstraints({
            obligation: receipt.obligationId,
            receipt,
            target,
            executorId,
            policyVersion: policy.policyVersion,
            currentSourceFingerprint,
            workspaceRoot,
          }) === null,
      );
      if (
        !ZAICODE_QUALITY_WAIVABLE_OBLIGATIONS.has(obligation) ||
        justification.length < 20 ||
        TRIVIAL_CLAIM_RE.test(justification) ||
        (obligation === "refinement" && !hasCleanChallenge)
      ) {
        missing.push(obligation);
        rejections.push({
          id: obligation,
          code: "INVALID_NA_WAIVER",
          detail: ZAICODE_QUALITY_WAIVABLE_OBLIGATIONS.has(obligation)
            ? `${obligation} N/A waiver requires substantive justification and clean independent review`
            : `${obligation} is mandatory under ${policy.level} and cannot be waived`,
        });
        continue;
      }
      notApplicable.push(obligation);
      continue;
    }

    // 2. A claim that names an artifact is validated directly, even before the
    // authoritative receipt set is consulted.
    if (claim?.artifactPath) {
      const disk = resolveArtifactOnDisk(claim.artifactPath, workspaceRoot);
      if (!disk.ok) {
        missing.push(obligation);
        rejections.push({ id: obligation, code: disk.code, detail: disk.detail });
        continue;
      }
      if (claim.artifactDigest && claim.artifactDigest.toLowerCase() !== disk.digest.toLowerCase()) {
        missing.push(obligation);
        rejections.push({
          id: obligation,
          code: "ARTIFACT_DIGEST_MISMATCH",
          detail: `artifact digest mismatch for ${claim.artifactPath}`,
        });
        continue;
      }
    }
    if (claim?.goalId && claim.goalId !== target.targetID) {
      missing.push(obligation);
      rejections.push({
        id: obligation,
        code: "GOAL_MISMATCH",
        detail: `claimed goal ${claim.goalId} does not match active goal ${target.targetID}`,
      });
      continue;
    }
    if (
      claim?.sourceFingerprint &&
      currentSourceFingerprint &&
      claim.sourceFingerprint !== currentSourceFingerprint
    ) {
      missing.push(obligation);
      rejections.push({
        id: obligation,
        code: "STALE_SOURCE_GENERATION",
        detail: `claimed source ${claim.sourceFingerprint} is stale (current ${currentSourceFingerprint})`,
      });
      continue;
    }
    if (
      claim?.result === "FAIL" ||
      claim?.result === "REJECTED" ||
      (typeof claim?.exitCode === "number" && claim.exitCode !== 0)
    ) {
      missing.push(obligation);
      rejections.push({
        id: obligation,
        code: "FAILED_VERIFICATION_RECEIPT",
        detail: `claimed result for ${obligation} was ${claim.result ?? `exit ${claim.exitCode}`}`,
      });
      continue;
    }

    // 3. Validate against authoritative trusted receipts. The newest applicable
    // negative receipt outranks any older positive one.
    const candidates = applicable.filter(
      (receipt) => !claim?.evidenceId || receipt.evidenceId === claim.evidenceId,
    );
    let firstRejection: QualityObligationRejection | null = null;
    let passedReceipt: ZaicodeQualityEvidenceReceipt | null = null;
    for (const candidate of candidates) {
      const failure = validateReceiptAgainstConstraints({
        obligation,
        receipt: candidate,
        target,
        executorId,
        policyVersion: policy.policyVersion,
        currentSourceFingerprint,
        workspaceRoot,
      });
      if (!failure) {
        passedReceipt = candidate;
        break;
      }
      firstRejection ??= failure;
    }
    if (passedReceipt) {
      if (newestNegative && recordedAtMs(newestNegative) >= recordedAtMs(passedReceipt)) {
        missing.push(obligation);
        rejections.push({
          id: obligation,
          code: "NEGATIVE_RECEIPT_PRECEDENCE",
          detail: `a newer applicable ${obligation} receipt recorded ${newestNegative.result}: ${newestNegative.summary ?? newestNegative.evidenceId}`,
        });
        continue;
      }
      if (passedReceipt.result === "NOT_APPLICABLE") {
        notApplicable.push(obligation);
      } else {
        satisfied.push(obligation);
      }
      continue;
    }
    if (applicable.length > 0) {
      missing.push(obligation);
      rejections.push(
        firstRejection ?? {
          id: obligation,
          code: "UNBACKED_PROSE_CLAIM",
          detail: `no valid authoritative receipt satisfied ${obligation}`,
        },
      );
      continue;
    }

    // 4. No trusted receipt backed this obligation
    if (!claim) {
      missing.push(obligation);
      rejections.push({
        id: obligation,
        code: "MISSING_OBLIGATION",
        detail: `obligation ${obligation} was not evidenced`,
      });
      continue;
    }

    // A claimed string without authoritative Host/runtime receipt is NEVER trusted
    missing.push(obligation);
    rejections.push({
      id: obligation,
      code:
        INDEPENDENT_OBLIGATIONS.has(obligation) &&
        (!claim.producerId || claim.producerId === executorId)
          ? "SELF_CERTIFICATION_REJECTED"
          : "UNBACKED_PROSE_CLAIM",
      detail: TRIVIAL_CLAIM_RE.test(claim.evidence.trim())
        ? `trivial prose "${claim.evidence.trim()}" is not trusted evidence for ${obligation}`
        : `no authoritative runtime/artifact receipt backs ${obligation}`,
    });
  }

  return {
    complete: missing.length === 0 && rejections.length === 0,
    required,
    satisfied,
    notApplicable,
    missing,
    rejections,
    sourceFingerprint: currentSourceFingerprint,
  };
}
