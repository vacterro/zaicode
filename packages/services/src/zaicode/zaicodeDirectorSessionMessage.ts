/**
 * T-609: the canonical Director -> executor session message.
 *
 * A Director finding is NOT a user message. This module builds one immutable,
 * structured envelope that the Host can deliver through the existing deferred
 * input path. It carries its own identity so no renderer can guess the author
 * and no model output can be mistaken for operator ingress.
 */

import { createHash } from "node:crypto";
import type { ZaicodeDirectorHandoffArtifact, ZaicodeDirectorLifecycleRecord } from "@zcode/shared";

export const ZAICODE_DIRECTOR_ACTOR = "AI_DIRECTOR";
export const ZAICODE_DIRECTOR_ORIGIN = "agent_runtime";
export const ZAICODE_DIRECTOR_SENDER_LABEL = "AI Director · Independent Audit";
export const ZAICODE_DIRECTOR_PRODUCER_ID = "ai-director";

/** Structured facts that MUST be present before a finding can be delivered. */
export interface DirectorSessionFinding {
  goalIdentity: string;
  checkedSummary: string;
  findings: readonly {
    severity: string;
    title: string;
    evidence: string[];
    affectedFiles: string[];
    reproduction: string[];
  }[];
  requiredFixes: string[];
  acceptanceTests: string[];
  linkedWork: string | null;
  fullReportRef: string | null;
}

export interface DirectorSessionMessage {
  actor: typeof ZAICODE_DIRECTOR_ACTOR;
  origin: typeof ZAICODE_DIRECTOR_ORIGIN;
  senderLabel: typeof ZAICODE_DIRECTOR_SENDER_LABEL;
  workspaceKey: string;
  workspacePath: string;
  sessionId: string;
  targetSessionId: string;
  directorCampaignId: string;
  auditCampaignId: string;
  auditRunId: string;
  messageId: string;
  deliveryId: string;
  sourceIdentity: string;
  modelIdentity: string;
  policyFingerprint: string | null;
  handoffArtifactId: string | null;
  handoffDigest: string | null;
  handoffArtifactPath: string | null;
  text: string;
  fingerprint: string;
}

const MAX_INLINE_HANDOFF_CHARS = 24_000;

/** Build the exact message that goes on the wire. Never include raw model prose as authority. */
export function buildDirectorSessionMessage(input: {
  finding: DirectorSessionFinding;
  workspaceKey: string;
  workspacePath: string;
  sessionId: string;
  directorCampaignId: string;
  auditCampaignId: string;
  auditRunId: string;
  sourceIdentity: string;
  modelIdentity: string;
  record?: ZaicodeDirectorLifecycleRecord | null;
  handoff?: ZaicodeDirectorHandoffArtifact | null;
  eventId?: string;
}): DirectorSessionMessage {
  const eventId = input.eventId ?? input.auditRunId;
  const messageId = `director-msg:${eventId}`;
  const deliveryId = `director-delivery:${eventId}`;
  let text: string;
  if (input.handoff) {
    const h = input.handoff;
    const inlineBody =
      h.markdown.length <= MAX_INLINE_HANDOFF_CHARS
        ? h.markdown.trim()
        : `${h.markdown.slice(0, MAX_INLINE_HANDOFF_CHARS)}\n\n[Truncated in session preview — read the complete immutable SAIHANDOFF at: ${h.artifactPath ?? "(persisted artifact)"}]`;
    text = [
      ZAICODE_DIRECTOR_SENDER_LABEL,
      inlineBody,
      "",
      `Handoff Artifact ID: ${h.handoffId}`,
      `Handoff Digest (sha256): ${h.contentSha256}`,
      `Full SAIHANDOFF File: ${h.artifactPath ?? "not persisted"}`,
      `Full Combined A3 Report: ${h.combinedArtifactPath ?? h.combinedSha256}`,
      `Source Identity: ${h.sourceIdentity}`,
    ].join("\n");
  } else {
    const lines = [
      ZAICODE_DIRECTOR_SENDER_LABEL,
      "",
      `Goal checked: ${input.finding.goalIdentity}`,
      input.finding.checkedSummary,
      "",
      ...input.finding.findings.flatMap((finding, index) => [
        `${index + 1}. [${finding.severity}] ${finding.title}`,
        ...finding.evidence.map((line) => `   evidence: ${line}`),
        ...finding.affectedFiles.map((file) => `   file: ${file}`),
        ...finding.reproduction.map((line) => `   reproduce: ${line}`),
      ]),
      "",
      "Required fixes:",
      ...input.finding.requiredFixes.map((fix) => `- ${fix}`),
      "",
      "Acceptance tests:",
      ...input.finding.acceptanceTests.map((test) => `- ${test}`),
      "",
      `Linked work: ${input.finding.linkedWork ?? "none"}`,
      `Full A3 report: ${input.finding.fullReportRef ?? "not published"}`,
      `Source identity: ${input.sourceIdentity}`,
    ];
    text = lines.join("\n");
  }
  return {
    actor: ZAICODE_DIRECTOR_ACTOR,
    origin: ZAICODE_DIRECTOR_ORIGIN,
    senderLabel: ZAICODE_DIRECTOR_SENDER_LABEL,
    workspaceKey: input.workspaceKey,
    workspacePath: input.workspacePath,
    sessionId: input.sessionId,
    targetSessionId: input.sessionId,
    directorCampaignId: input.directorCampaignId,
    auditCampaignId: input.auditCampaignId,
    auditRunId: input.auditRunId,
    messageId,
    deliveryId,
    sourceIdentity: input.sourceIdentity,
    modelIdentity: input.modelIdentity,
    policyFingerprint: input.handoff?.policyFingerprint ?? input.record?.policyFingerprint ?? null,
    handoffArtifactId: input.handoff?.handoffId ?? null,
    handoffDigest: input.handoff?.contentSha256 ?? null,
    handoffArtifactPath: input.handoff?.artifactPath ?? null,
    text,
    fingerprint: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}

/**
 * Exactly-once key. The same finding re-delivered by a restart or a duplicate
 * terminal event resolves to the same delivery id and cannot be sent twice.
 */
export function directorDeliveryKey(message: DirectorSessionMessage): string {
  return `${message.deliveryId}|${message.workspaceKey}|${message.sourceIdentity}`;
}
