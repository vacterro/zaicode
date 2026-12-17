import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  zaicodeAuditAutopilotMergeFindings,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotFoundFinding,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditValidatedFinding,
  type ZaicodeDirectorHandoffArtifact,
  type ZaicodeDirectorHandoffDeliveryState,
  type ZaicodeDirectorPendingFeedbackRetry,
} from "@zcode/shared";
import {
  buildDirectorSaihandoffArtifact,
  loadDirectorHandoffArtifact,
  nextDirectorHandoffSequence,
  saveDirectorHandoffArtifact,
} from "./zaicodeDirectorHandoff.js";
import type { DirectorSessionFinding } from "./zaicodeDirectorSessionMessage.js";

/**
 * What one settled DIRECT REVIEW proved: its findings filed into the project,
 * and the one corrective handoff built from them. The service decides when a
 * review settles and where the handoff goes; nothing here dispatches.
 */

/**
 * File the review's findings and its verdicts on earlier ones. A finding is
 * closed only by a verdict that cites a file the review actually read.
 */
export function mergeDirectReviewFindings(input: {
  project: ZaicodeAuditAutopilotProject;
  reviewId: string;
  scope: string;
  report: string;
  reviewSource: string;
  parsedFindings: readonly ZaicodeAuditValidatedFinding[];
  filesRead: readonly string[];
}): {
  found: ZaicodeAuditAutopilotFoundFinding[];
  citesInspectedFile: (evidence: string) => boolean;
} {
  const { project, report, reviewSource } = input;
  const canonicalFile = (file: string) => {
    const path = resolve(project.workspacePath, file);
    return process.platform === "win32" ? path.toLowerCase() : path;
  };
  const inspected = new Set(input.filesRead.map(canonicalFile));
  const citesInspectedFile = (evidence: string): boolean =>
    [...evidence.matchAll(/(?:^|[\s`(])([^\s`:]+\.[a-z][a-z0-9]*):\d+\b/gimu)].some(
      (match) => match[1] !== undefined && inspected.has(canonicalFile(match[1])),
    );
  const normalize = (value: string) => value.toLowerCase().replace(/\s+/gu, " ").trim();
  const defectKey = (finding: ZaicodeAuditValidatedFinding) =>
    normalize(finding.fields.DEFECT?.join(" ") || finding.title);
  const priorIds = new Set(
    project.findings.filter((entry) => !entry.resolved).map((entry) => entry.id),
  );
  const currentFindings = new Map(
    input.parsedFindings.map((finding) => {
      const defect = defectKey(finding);
      const matches = project.findings.filter((entry) =>
        entry.directEvidence
          ? defectKey(entry.directEvidence) === defect
          : finding.title !== finding.ticketKey &&
            normalize(entry.ticket.replace(/^[A-Z0-9]+-\d+[\s:\-–—]*/u, "")) ===
              normalize(finding.title),
      );
      const id =
        matches.length === 1
          ? matches[0]!.id
          : `direct:${createHash("sha256").update(defect).digest("hex")}`;
      return [id, finding] as const;
    }),
  );
  const found = [...currentFindings].map(([id, finding]) => ({
    id,
    waveId: "direct",
    ticket: finding.ticket,
  }));
  zaicodeAuditAutopilotMergeFindings(project, project.iteration, found);
  const dispositions = new Map<string, { disposition: string; evidence: string } | null>();
  for (const match of report.matchAll(
    /^PRIOR_FINDING\s+(\S+)\s+(CONFIRMED_FIXED|STILL_REPRODUCIBLE|NOT_REPRODUCED_WITH_APPLICABLE_EVIDENCE|NOT_EXAMINED|INSUFFICIENT_EVIDENCE|SUPERSEDED_BY_VERIFIED_REPLACEMENT):[ \t]+([^\r\n]+)$/gmu,
  )) {
    const [, id, disposition, evidence] = match;
    if (id && disposition && evidence) {
      dispositions.set(
        id,
        dispositions.has(id) ? null : { disposition, evidence: evidence.trim() },
      );
    }
  }
  for (const entry of project.findings) {
    const current = currentFindings.get(entry.id);
    if (current) {
      entry.lastSightedSource = reviewSource;
      entry.directEvidence = current;
      continue;
    }
    const disposition = priorIds.has(entry.id) ? dispositions.get(entry.id) : null;
    if (!disposition) continue;
    entry.directVerification = {
      runId: input.reviewId,
      sourceIdentity: reviewSource,
      scope: input.scope,
      ...disposition,
    };
    if (
      (disposition.disposition === "CONFIRMED_FIXED" ||
        disposition.disposition === "NOT_REPRODUCED_WITH_APPLICABLE_EVIDENCE") &&
      citesInspectedFile(disposition.evidence)
    ) {
      entry.resolved = true;
      entry.resolution = `${disposition.disposition} on ${reviewSource}: ${disposition.evidence}`;
    }
  }
  return { found, citesInspectedFile };
}

/** The durable SAIHANDOFF for this review; a retried settlement reuses it. */
export function saveDirectReviewHandoff(input: {
  storeRoot: string;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  reviewId: string;
  scope: string;
  auditCampaignId: string;
  modelIdentity: string;
  report: string;
  reviewSource: string;
  observedSource: string;
  at: string;
}): ZaicodeDirectorHandoffArtifact {
  const { storeRoot, campaign, project, reviewId, auditCampaignId, modelIdentity } = input;
  const { report, reviewSource, observedSource, at } = input;
  const openFindings = project.findings.filter((entry) => !entry.resolved);
  const previous = project.latestHandoffId
    ? loadDirectorHandoffArtifact(storeRoot, campaign.autopilotId, project.latestHandoffId)
    : null;
  const reportDigest = createHash("sha256").update(report).digest("hex");
  if (previous?.auditRunId === reviewId) return previous;
  return saveDirectorHandoffArtifact(
    storeRoot,
    buildDirectorSaihandoffArtifact(storeRoot, {
      campaign,
      project,
      evidence: {
        kind: "audited",
        auditedSourceIdentity: reviewSource,
        findings: openFindings,
        verifiedFindings: openFindings.map((entry) => ({
          id: entry.id,
          waveId: entry.waveId,
          ticket: entry.ticket,
          severity: entry.directEvidence?.severity ?? "UNSPECIFIED",
          title: entry.directEvidence?.title ?? entry.ticket,
          evidence: entry.directEvidence?.evidence ?? [],
          affectedFiles: entry.directEvidence?.affectedFiles ?? [],
          reproduction: entry.directEvidence?.reproduction ?? [],
          requiredFixes: entry.directEvidence?.requiredFixes ?? [],
          acceptanceTests: entry.directEvidence?.acceptanceTests ?? [],
          classification: entry.directEvidence?.classification ?? null,
          investigationRequired: entry.directEvidence
            ? null
            : "Consult the original audit evidence for this unresolved finding.",
        })),
        waveArtifacts: { direct: reportDigest },
        waveReports: { direct: report },
        waveArtifactPaths: {},
        combinedSha256: reportDigest,
        combinedMarkdown: report,
        combinedArtifactPath: null,
      },
      auditCampaignId,
      auditRunId: reviewId,
      auditedSourceIdentity: reviewSource,
      observedDeliverySourceIdentity: observedSource,
      sourceDriftDetected: false,
      modelIdentity,
      policyVersion: campaign.directorConfig?.policy.version ?? "unknown",
      policyFingerprint: null,
      originalGoal: project.currentGoalSummary ?? null,
      goalGeneration: campaign.grants?.[project.workspaceKey]?.goalIngress ?? null,
      previousHandoff: previous,
      previousExecutorReplyRef: project.lastExecutorReplyId ?? null,
      previousExecutorReplySummary: project.lastExecutorReplySummary ?? null,
      sourceDiffSummary: null,
      verificationReceipt: project.verificationReceipt ?? null,
      saipenLayerRel: null,
      acceptanceCriteria: (
        campaign.directorConfig?.projects.find(
          (entry) => entry.workspaceKey === project.workspaceKey,
        )?.acceptanceCriteria ?? ""
      )
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean),
      linkedWorkIds: [],
      sequenceNumber: nextDirectorHandoffSequence(storeRoot, campaign.autopilotId),
      synthesizedNotes: `Direct Review scope: ${input.scope}`,
      at,
    }),
  );
}

/** The same evidence as the executor session reads it. */
export function directReviewSessionFinding(
  project: ZaicodeAuditAutopilotProject,
  reviewId: string,
  scope: string,
): DirectorSessionFinding {
  const openFindings = project.findings.filter((entry) => !entry.resolved);
  const evidence = openFindings.flatMap((entry) => entry.directEvidence ?? []);
  return {
    goalIdentity: project.currentGoalSummary ?? reviewId,
    checkedSummary: `Director direct review of: ${scope}`,
    // §8: ONE consolidated handoff whose corrective instruction is the
    // review's OWN evidence -- the finding blocks the artifact gate
    // already parsed (EVIDENCE/REPAIR/VERIFY), never the review scope
    // sentence the executor cannot act on semantically.
    findings: openFindings.map((f) => {
      const structured = f.directEvidence;
      return {
        severity: structured?.severity ?? "UNSPECIFIED",
        title: f.ticket,
        evidence: structured?.evidence.length
          ? structured.evidence
          : [`Previously recorded finding ${f.id}`],
        affectedFiles: structured?.affectedFiles ?? [],
        reproduction: structured?.reproduction ?? [],
      };
    }),
    requiredFixes: evidence.flatMap((p) => p.requiredFixes),
    acceptanceTests: evidence.some((p) => p.acceptanceTests.length)
      ? evidence.flatMap((p) => p.acceptanceTests)
      : ["Run targeted regression checks and report objective verification evidence."],
    linkedWork: null,
    fullReportRef: reviewId,
  };
}

/** The durable record of a corrective handoff that did not reach its executor. */
export function directReviewRetry(input: {
  reviewId: string;
  handoffId: string;
  reviewSource: string;
  attempts: number;
  state: ZaicodeDirectorHandoffDeliveryState;
  reason: string;
  at: string;
  /** Null: due as soon as the project may deliver at all. */
  nextRetryAt: string | null;
  disabled: boolean;
}): ZaicodeDirectorPendingFeedbackRetry {
  return {
    handoffId: input.handoffId,
    deliveryKey: `direct-review-delivery:${input.reviewId}`,
    auditCampaignId: `direct-review:${input.reviewId}`,
    auditRunId: input.reviewId,
    auditedSourceIdentity: input.reviewSource,
    attempts: input.attempts,
    lastError: input.reason,
    lastState: input.state,
    lastAttemptAt: input.at,
    nextRetryAt: input.nextRetryAt,
    disabled: input.disabled,
  };
}
