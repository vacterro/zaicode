/**
 * Provenance-backed Director completion & clean-conclusion evaluator (D3).
 *
 * Pure evaluator: never fabricates positive verification flags.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  ZAICODE_AUDIT_AUTOPILOT_CLEAN_ITERATIONS,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeCompletionStage,
  type ZaicodeDirectorConclusionStatus,
  type ZaicodeDirectorLifecycleRecord,
  type ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import {
  evaluateDirectorCriteria,
  type DirectorVerificationTrust,
} from "./zaicodeDirectorEvidenceTrust.js";

/** How a task may legitimately complete; absence of a commit is not universal. */
export type DirectorWorkType =
  | "IMPLEMENTATION_WORK"
  | "AUDIT_ONLY"
  | "DOCUMENTATION"
  | "CONFIGURATION"
  | "NO_CHANGE_VERIFICATION"
  | "BUG_INVALIDATED"
  | "EXTERNAL_DEPENDENCY";

const NO_DELTA_WORK_TYPES = new Set<DirectorWorkType>([
  "AUDIT_ONLY",
  "DOCUMENTATION",
  "CONFIGURATION",
  "NO_CHANGE_VERIFICATION",
  "BUG_INVALIDATED",
]);

/** Mandatory gates for one work type; `false` means the gate is not applicable. */
export interface DirectorCompletionGates {
  buildRequired?: boolean;
  ticketRequired?: boolean;
  packagedRequired?: boolean;
}

/** Facts a completion claim must carry before the Director accepts it. */
export interface DirectorCompletionEvidence {
  workType: DirectorWorkType;
  sourceIdentity: string;
  priorSourceIdentity: string | null;
  testsPassed: boolean;
  /** null means unknown; unknown never satisfies a required build gate. */
  buildMatches: boolean | null;
  /** null means unknown; unknown never satisfies a required ticket gate. */
  ticketTerminal: boolean | null;
  gates?: DirectorCompletionGates;
  auditAccepted: boolean;
  auditFindingIds: readonly string[];
  acceptanceCriteria: readonly string[];
  blockers: readonly string[];
  executorHandback: boolean;
}

export interface DirectorCompletionVerdict {
  accepted: boolean;
  stage: ZaicodeCompletionStage;
  reason: string;
}

/**
 * A false DONE is a claim whose required objective evidence is absent. An
 * audit-only task with no code delta is legitimate; an implementation task
 * without tests or an independent verdict is not.
 */
export function evaluateDirectorCompletion(
  claim: ZaicodeCompletionStage,
  evidence: DirectorCompletionEvidence,
): DirectorCompletionVerdict {
  if (evidence.blockers.length > 0) {
    return { accepted: false, stage: "TURN_COMPLETED", reason: `open blockers: ${evidence.blockers.join(", ")}` };
  }
  if (evidence.auditFindingIds.length > 0) {
    return {
      accepted: false,
      stage: "TURN_COMPLETED",
      reason: `${evidence.auditFindingIds.length} unresolved audit finding(s)`,
    };
  }
  if (evidence.workType === "EXTERNAL_DEPENDENCY") {
    return { accepted: false, stage: "TURN_COMPLETED", reason: "external dependency is not a verified completion" };
  }
  const hasDelta = evidence.sourceIdentity.length > 0 && evidence.sourceIdentity !== evidence.priorSourceIdentity;
  if (evidence.workType === "IMPLEMENTATION_WORK") {
    if (!hasDelta) {
      return { accepted: false, stage: "TASK_COMPLETED", reason: "implementation DONE without a source delta" };
    }
    if (!evidence.testsPassed) {
      return { accepted: false, stage: "TASK_COMPLETED", reason: "implementation DONE without objective test evidence" };
    }
    if (!evidence.executorHandback) {
      return { accepted: false, stage: "GOAL_CLAIMED_COMPLETE", reason: "no executor handback for the claimed goal" };
    }
  } else if (!NO_DELTA_WORK_TYPES.has(evidence.workType)) {
    return { accepted: false, stage: "TASK_COMPLETED", reason: `unsupported work type: ${evidence.workType}` };
  }
  // Work-type gates are checked for every work type: a required build proof
  // that is absent or unknown is not a pass, and a ticket is terminal only when
  // an authoritative reader said so.
  if (evidence.gates?.buildRequired && evidence.buildMatches !== true) {
    return {
      accepted: false,
      stage: "TASK_COMPLETED",
      reason:
        evidence.buildMatches === false
          ? "build/runtime parity is proven false for this source identity"
          : "build/runtime parity is required and remains unverified",
    };
  }
  if (evidence.gates?.packagedRequired && evidence.buildMatches !== true) {
    return { accepted: false, stage: "TASK_COMPLETED", reason: "packaged acceptance is required and unverified" };
  }
  if (evidence.gates?.ticketRequired && evidence.ticketTerminal !== true) {
    return {
      accepted: false,
      stage: "TICKET_COMPLETED",
      reason: "ticket terminal is not confirmed by authoritative SAIPEN state",
    };
  }
  if (evidence.acceptanceCriteria.length > 0 && !evidence.auditAccepted) {
    return {
      accepted: false,
      stage: "GOAL_CLAIMED_COMPLETE",
      reason: "acceptance criteria have no independent audit verdict",
    };
  }
  const stage: ZaicodeCompletionStage = claim === "TURN_COMPLETED" ? "TASK_COMPLETED" : claim;
  return { accepted: true, stage, reason: "claim supported by work-type evidence" };
}

/** One clean pass must be a distinct successful run on the current revision. */
export interface CleanPass {
  runId: string;
  sourceIdentity: string;
  findings: number;
  auditSucceeded: boolean;
}

export function cleanVerification(
  passes: readonly CleanPass[],
  currentSourceIdentity: string,
): { verified: boolean; reason: string } {
  const distinct = new Map<string, CleanPass>();
  for (const pass of passes) {
    if (pass.auditSucceeded && pass.findings === 0 && pass.sourceIdentity === currentSourceIdentity) {
      distinct.set(pass.runId, pass);
    }
  }
  if (distinct.size >= ZAICODE_AUDIT_AUTOPILOT_CLEAN_ITERATIONS) {
    return { verified: true, reason: "two independent clean passes on the same source generation" };
  }
  return {
    verified: false,
    reason: `only ${distinct.size} distinct clean pass(es) on the current source generation`,
  };
}

/** Build an honest, provenance-backed clean conclusion from durable facts (D3). */
export function directorConclusionInput(project: ZaicodeAuditAutopilotProject): string {
  return createHash("sha256").update(JSON.stringify([
    project.convergenceBaseIndex ?? 0, project.lastExecutorHandbackId, project.lastExecutorReplyId,
    project.lastExecutorReplyFinal, project.lastExecutorReplySummary, project.currentGoalSummary,
    project.lastExecutorToolReceipts, project.verificationReceipt, project.iterations.at(-1)?.combinedSha256,
    project.reviewCycle, project.directReviewPasses?.at(-1)?.runId,
  ])).digest("hex");
}

export function directorReviewRequirements(campaign: ZaicodeAuditAutopilotCampaign, project: ZaicodeAuditAutopilotProject): string[] {
  const criteria = campaign.directorConfig?.projects.find((entry) => entry.workspaceKey === project.workspaceKey)?.acceptanceCriteria ?? "";
  return [project.currentGoalSummary ?? "", ...criteria.split(/\r?\n/u)].map((line) => line.trim()).filter(Boolean);
}

export function directorVerificationCycleKey(campaign: ZaicodeAuditAutopilotCampaign, project: ZaicodeAuditAutopilotProject): string {
  return createHash("sha256").update(JSON.stringify([
    campaign.autopilotId, campaign.missionGeneration ?? 1, project.workspaceKey, project.reviewCycle ?? 0,
    project.convergenceBaseIndex ?? 0, project.lastExecutorHandbackId, project.lastExecutorSessionId,
    directorReviewRequirements(campaign, project),
  ])).digest("hex");
}

export function buildCleanConclusion(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  at: string,
  verification?: ZaicodeDirectorVerificationReceipt | null,
  trust?: DirectorVerificationTrust | null,
  observedSource?: string | null,
): ZaicodeDirectorLifecycleRecord | null {
  if (!campaign.directorConfig?.enabled) return null;
  if (project.findings.some((finding) => !finding.resolved) || project.executorWait || project.campaignId || project.directorDirectReview ||
    (project.pendingFeedbackRetry && !project.pendingFeedbackRetry.disabled)) return null;
  // §11: only iterations of the CURRENT review cycle are convergence evidence.
  // A reopened review fences the previous cycle's clean passes.
  const baseIndex = project.convergenceBaseIndex ?? 0;
  const iterationPasses: CleanPass[] = project.iterations
    .slice(baseIndex)
    .map((iteration) => ({
      runId: iteration.runId,
      sourceIdentity: iteration.completedSourceIdentity ?? iteration.sourceIdentity,
      findings: iteration.findingIds.length,
      auditSucceeded: iteration.outcome === "clean",
    }));
  // SAIHANDOFF-14 §9/§14 (T-686): clean DIRECT REVIEW passes of the current
  // cycle are the same class of objective verification evidence -- distinct
  // run identities that verified the current source generation. Only clean
  // reviews are ever recorded here, so findings are zero by construction.
  const cycleKey = directorVerificationCycleKey(campaign, project);
  const directReviewPasses: CleanPass[] = (project.directReviewPasses ?? [])
    .filter((pass) => pass.baseIndex === baseIndex && pass.cycleKey === cycleKey && pass.scope)
    .map((pass) => ({
      runId: pass.runId,
      sourceIdentity: pass.sourceIdentity,
      findings: 0,
      auditSucceeded: true,
    }));
  const passes: CleanPass[] = [...iterationPasses, ...directReviewPasses];
  const recordedSource =
    project.sourceIdentity ??
    project.iterations.at(-1)?.completedSourceIdentity ??
    project.iterations.at(-1)?.sourceIdentity ??
    "";
  const currentSource = observedSource === undefined ? recordedSource : observedSource;
  if (!currentSource || currentSource === "unknown" || currentSource.startsWith("partial:")) return null;
  const clean = cleanVerification(passes, currentSource);
  if (!clean.verified) return null;

  const projectConfig = campaign.directorConfig.projects.find(
    (entry) => entry.workspaceKey === project.workspaceKey,
  );
  const criteriaLines = (projectConfig?.acceptanceCriteria ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const receipt = verification ?? project.verificationReceipt ?? null;
  const receiptMatchesSource = Boolean(receipt && receipt.sourceIdentity === currentSource);
  const effectiveReceipt = receiptMatchesSource ? receipt! : null;
  const evidenceTrust: DirectorVerificationTrust | null =
    trust ??
    (effectiveReceipt
      ? {
          sourceIdentity: "VERIFIED",
          tests: effectiveReceipt.testsPassed === false ? "FAILED" : "UNVERIFIED",
          build: effectiveReceipt.buildMatches === false ? "FAILED" : "UNVERIFIED",
          packagedAcceptance:
            effectiveReceipt.packagedAcceptanceRequired !== true
              ? "NOT_APPLICABLE"
              : effectiveReceipt.packagedAcceptancePassed === false
                ? "FAILED"
                : "UNVERIFIED",
          ticketTerminal: "UNAVAILABLE",
          criteria: evaluateDirectorCriteria(criteriaLines, effectiveReceipt.verifiedCriteria),
          notes: ["claim-only evidence: no trusted execution receipt was resolved"],
        }
      : null);

  const directRemediationSource = project.findings.find((finding) => finding.directEvidence &&
    finding.lastSightedSource && finding.lastSightedSource !== currentSource &&
    finding.directVerification?.sourceIdentity === currentSource)?.lastSightedSource;
  const hadRemediation = Boolean(directRemediationSource) || project.iterations.some(
    (iteration) =>
      iteration.remediationApplied || iteration.outcomeCode === "REMEDIATION_DELEGATED",
  );
  const workType: DirectorWorkType =
    directRemediationSource ? "IMPLEMENTATION_WORK" : effectiveReceipt?.workType ?? (hadRemediation ? "IMPLEMENTATION_WORK" : "AUDIT_ONLY");
  const previousDirectSource = project.directReviewPasses?.findLast((pass) => pass.cycleKey && pass.cycleKey !== cycleKey)?.sourceIdentity;
  const priorSource =
    directRemediationSource ?? (directReviewPasses.length > 0 ? previousDirectSource : null) ??
    project.iterations.find((iteration) => iteration.sourceIdentity !== currentSource)?.sourceIdentity ??
    (iterationPasses.length > 1 ? iterationPasses.at(-2)?.sourceIdentity ?? null : null);
  const blockers = effectiveReceipt?.blockers ?? [];
  const testsPassed = evidenceTrust?.tests === "VERIFIED";
  const packagedRequired = effectiveReceipt?.packagedAcceptanceRequired === true;
  // Build parity is mandatory for implementation work, and whenever the claim
  // itself points at a build or packaged receipt. An unknown build fact
  // (`null`/absent) never satisfies a mandatory gate.
  const buildRequired =
    workType === "IMPLEMENTATION_WORK" ||
    Boolean(effectiveReceipt?.buildReceiptRef) ||
    packagedRequired;
  const buildVerified = evidenceTrust?.build === "VERIFIED";
  const packagedVerified = evidenceTrust?.packagedAcceptance === "VERIFIED";
  const ticketRequired = workType === "IMPLEMENTATION_WORK" && Boolean(effectiveReceipt?.ticketId);
  const ticketVerified = evidenceTrust?.ticketTerminal === "VERIFIED";
  const criteriaVerified =
    criteriaLines.length === 0 || evidenceTrust?.criteria.satisfied === "VERIFIED";

  let conclusionStatus: ZaicodeDirectorConclusionStatus;
  let reason: string;
  if (blockers.length > 0 || workType === "EXTERNAL_DEPENDENCY") {
    conclusionStatus = "BLOCKED";
    reason = blockers.length > 0 ? `open blockers: ${blockers.join(", ")}` : "external dependency blocks verification";
  } else if (workType === "IMPLEMENTATION_WORK") {
    const verdict = evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
      workType,
      sourceIdentity: currentSource,
      priorSourceIdentity: priorSource,
      testsPassed,
      buildMatches: buildVerified ? true : evidenceTrust?.build === "FAILED" ? false : null,
      ticketTerminal: ticketVerified ? true : evidenceTrust?.ticketTerminal === "OPEN" ? false : null,
      auditAccepted: clean.verified && criteriaVerified,
      auditFindingIds: [],
      acceptanceCriteria: criteriaLines,
      blockers,
      executorHandback: project.executorWait === null,
      gates: { buildRequired, ticketRequired, packagedRequired },
    });
    if (!testsPassed) {
      conclusionStatus = "VERIFICATION_PENDING";
      reason =
        evidenceTrust?.tests === "FAILED"
          ? "recorded test receipt failed for this source identity"
          : "two clean audits exist, but required objective test receipts are missing or unverifiable for this source identity";
    } else if (buildRequired && !buildVerified) {
      conclusionStatus = "BUILD_UNVERIFIED";
      reason = "build/runtime parity has no trusted build receipt for this source identity";
    } else if (packagedRequired && !packagedVerified) {
      conclusionStatus = "BUILD_UNVERIFIED";
      reason = "packaged acceptance verification is required and not yet proven for this source identity";
    } else if (!criteriaVerified) {
      conclusionStatus = "REQUIREMENTS_UNVERIFIED";
      reason = "project acceptance criteria have no matching verification receipt";
    } else if (ticketRequired && !ticketVerified) {
      conclusionStatus = "VERIFICATION_PENDING";
      reason = "ticket terminal is not confirmed by authoritative SAIPEN state";
    } else if (!verdict.accepted) {
      conclusionStatus = "VERIFICATION_PENDING";
      reason = verdict.reason;
    } else {
      conclusionStatus = "CLEAN_VERIFIED";
      reason = verdict.reason;
    }
  } else if (evidenceTrust?.tests === "FAILED") {
    conclusionStatus = "VERIFICATION_PENDING";
    reason = "recorded test receipt failed for this source identity";
  } else if (buildRequired && !buildVerified) {
    conclusionStatus = "BUILD_UNVERIFIED";
    reason = "required build verification is unverified for this source identity";
  } else if (packagedRequired && !packagedVerified) {
    conclusionStatus = "BUILD_UNVERIFIED";
    reason = "required packaged verification is unverified for this source identity";
  } else if (!criteriaVerified) {
    conclusionStatus = "REQUIREMENTS_UNVERIFIED";
    reason = "project acceptance criteria have no matching verification receipt";
  } else {
    conclusionStatus = "CLEAN_VERIFIED";
    reason = `${workType} verified by two independent clean passes on the same source identity`;
  }

  const runId = project.iterations.at(-1)?.runId ?? directReviewPasses.at(-1)?.runId ?? "";
  const key = `CONCLUSION|${conclusionStatus}|${project.workspaceKey}|${currentSource}|${runId}`;
  const accepted = conclusionStatus === "CLEAN_VERIFIED";
  const provenance = [
    clean.reason,
    reason,
    ...(effectiveReceipt?.provenance ?? []),
    ...(receipt && !receiptMatchesSource ? ["stale verification receipt ignored due to source identity mismatch"] : []),
  ];
  return {
    id: randomUUID(),
    at,
    kind: "GOAL_VERIFIED_COMPLETE",
    key,
    project: project.projectName,
    workspaceKey: project.workspaceKey,
    state: accepted ? "CLEAN_VERIFIED" : conclusionStatus === "BLOCKED" ? "BLOCKED" : "VERIFYING",
    stage: accepted ? "GOAL_VERIFIED_COMPLETE" : "GOAL_CLAIMED_COMPLETE",
    conclusionStatus,
    sourceHead: currentSource,
    modelIdentity: campaign.directorConfig.modelId,
    policyFingerprint: null,
    evidence: provenance,
  };
}
