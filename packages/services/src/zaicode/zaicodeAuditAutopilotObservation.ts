import {
  zaicodeAuditAutopilotRecordIteration,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
} from "@zcode/shared";
import type { Audited, ZaicodeAuditAutopilotStepResult } from "./zaicodeAuditAutopilotPorts.js";

/**
 * How one iteration's outcome becomes a durable observation, and how that
 * observation is written.
 *
 * Kept apart from the sequencer because it is the only place a result is turned
 * into a state change: `autopilotRecordResult` is the single call into the
 * parent's one transition. Having exactly one such call site is what makes
 * "one authoritative transition path" checkable by reading this file.
 */

export function autopilotCompletedObservation(
  project: ZaicodeAuditAutopilotProject,
  evidence: Audited,
  at: string,
): ZaicodeAuditAutopilotObservation {
  return {
    workspaceKey: project.workspaceKey,
    campaignId: project.campaignId!,
    runId: project.runId!,
    waveArtifacts: evidence.waveArtifacts,
    combinedSha256: evidence.combinedSha256,
    // The artifact evidence belongs to the ADMITTED revision; that is the
    // revision the transition's drift check must compare against.
    sourceIdentity: project.sourceIdentity ?? "",
    findings: evidence.findings,
    remediation: null,
    at,
  };
}

export function autopilotFailedObservation(
  project: ZaicodeAuditAutopilotProject,
  reason: string,
  at: string,
): ZaicodeAuditAutopilotObservation {
  return {
    workspaceKey: project.workspaceKey,
    campaignId: project.campaignId!,
    runId: project.runId!,
    waveArtifacts: {},
    combinedSha256: null,
    sourceIdentity: project.sourceIdentity ?? "",
    findings: [],
    remediation: null,
    failure: reason,
    at,
  };
}

/**
 * The single write path for an iteration result.
 *
 * Returns the transition's own `dispatchNext` rather than only a log line: the
 * transition decides that another audit is now safe and MUST happen (a clean
 * iteration short of the second one, or a verified repair that needs
 * re-auditing). Nobody else can act on that decision -- the next audit has to
 * be created before any job exists to fire a later tick.
 */
export function autopilotRecordResult(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  observation: ZaicodeAuditAutopilotObservation,
  decisions: ZaicodeAuditAutopilotStepResult["decisions"],
  action: string,
): { action: string; dispatchNext: boolean } {
  const decision = zaicodeAuditAutopilotRecordIteration(campaign, observation);
  decisions.push({ workspaceKey: project.workspaceKey, code: decision.code, reason: decision.reason });
  return { action, dispatchNext: decision.dispatchNext };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
