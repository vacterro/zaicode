import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  zaicodeAuditAutopilotGrantCovers,
  zaicodeDirectorMissionAuthority,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotCode,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorLifecycleStage,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotDeps, ZaicodeAuditAutopilotGrantAnswer } from "./zaicodeAuditAutopilotPorts.js";
import { errorText } from "./zaicodeAuditAutopilotObservation.js";
import { DIRECTOR_SAME_SOURCE_LIMIT, directorSourceStrikes } from "./zaicodeDirectorExecutorLayer.js";
import { loadDirectorHandoffArtifact } from "./zaicodeDirectorHandoff.js";
import { directorReviewRequirements } from "./zaicodeDirectorConclusion.js";
import { reopenProjectForDirectorReview } from "./zaicodeDirectorAutopilotHelpers.js";
import type {
  ReadSaipenMissionOptions,
  ZaicodeSaipenMissionSnapshot,
} from "./zaicodeSaipenMissionFormat.js";
import {
  classifySaipenMissionDisposition,
  formatCompactSaipenMissionContext,
  saipenMissionInputKeyPart,
} from "./zaicodeSaipenMissionFormat.js";
import type { ZaicodeResourceLeaseManager } from "./zaicodeDirectorResourceLease.js";
import type { ZaicodeDirectorTelemetryCollector } from "./zaicodeDirectorTelemetry.js";
import { readSaipen0Brief } from "./zaicodeSaipen0Hook.js";
import { projectHasSaipen0 } from "./zaicodeSaipenSwitch.js";

/**
 * Cohesive SAIPEN Mission & Resource-Lease Integration Helpers for
 * `ZaicodeAuditAutopilotService` (Handoff §§2-4, §6).
 */

export type SetProjectLifecycleFn = (
  project: ZaicodeAuditAutopilotProject,
  stage: ZaicodeDirectorLifecycleStage,
  summary: string,
  at: string,
  options?: { nextAction?: string; blockerCode?: string },
) => void;

export function defaultResourceLeaseRoot(store: { root?: () => string }): string {
  return typeof store.root === "function" ? store.root() : join(tmpdir(), "zaicode-director-leases");
}

export async function observeSaipenMissionForProject(input: {
  readSaipenMission?: (ws: string, opts?: ReadSaipenMissionOptions) => Promise<ZaicodeSaipenMissionSnapshot>;
  bounded: <T>(label: string, work: Promise<T>) => Promise<T>;
  leases: ZaicodeResourceLeaseManager;
  telemetry: ZaicodeDirectorTelemetryCollector;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  at: string;
  options?: ReadSaipenMissionOptions;
  /** Test hook: the SAIPEN 0.0.1 SessionStart hook answer (the session brief). */
  saipen0SessionBrief?: (workspacePath: string) => Promise<string | null>;
}): Promise<ZaicodeSaipenMissionSnapshot | null> {
  if (!input.readSaipenMission) return null;
  const activeScopes =
    input.options?.activeScopes ?? input.leases.activeScopesForWorkspace(input.project.workspacePath, input.at);
  // SAIPEN 0.x: a task the Director's own executor session started is its own
  // work to resume (after a model switch or a restart), not another worker's.
  const ownSessions =
    input.options?.ownSessions ?? (input.project.lastExecutorSessionId ? [input.project.lastExecutorSessionId] : []);
  let snapshot = await input
    .bounded(
      "SAIPEN canonical mission card",
      input.readSaipenMission(input.project.workspacePath, { ...input.options, activeScopes, ownSessions }),
    )
    .catch(() => null);
  // SAIPEN 0.0.1: the session brief (what the SessionStart hook would tell a
  // session). The Director shows it; it never acts as a session itself.
  if (snapshot?.governed && projectHasSaipen0(input.project.workspacePath)) {
    const brief = await (input.saipen0SessionBrief
      ? input.saipen0SessionBrief(input.project.workspacePath)
      : readSaipen0SessionBrief(input.project.workspacePath));
    if (brief) snapshot = { ...snapshot, brief };
  }
  recordSaipenMissionTelemetryAndGoal(input.telemetry, input.campaign, input.project, snapshot, input.at);
  return snapshot;
}

/**
 * The brief a session would be given, read with `saipen brief`: the same text
 * the SessionStart hook injects (`brief::render`), without the hook's session
 * bookkeeping and without taking the store lock a live session may be holding.
 * The Director only observes; it is not a host session.
 */
async function readSaipen0SessionBrief(workspacePath: string): Promise<string | null> {
  try {
    const brief = await readSaipen0Brief(workspacePath);
    return brief.ok && brief.text.trim() ? brief.text : null;
  } catch {
    return null;
  }
}

export function recordSaipenMissionTelemetryAndGoal(
  telemetry: ZaicodeDirectorTelemetryCollector,
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  snapshot: ZaicodeSaipenMissionSnapshot | null,
  at: string,
): void {
  if (!snapshot?.governed) return;
  telemetry.recordMissionPreparation(
    campaign.autopilotId,
    project.workspaceKey,
    {
      durationMs: snapshot.telemetry.durationMs,
      payloadBytes: snapshot.telemetry.payloadBytes,
      bytesSaved: snapshot.missionCard?.guidance.bytes_saved ?? 0,
      cacheHit: snapshot.telemetry.cacheHit,
    },
    Date.parse(at) || Date.now(),
  );
  if (snapshot.ok && snapshot.missionCard?.objective && !project.currentGoalSummary?.trim()) {
    project.currentGoalSummary = snapshot.missionCard.objective;
  }
}

export function evaluateSaipenTickGate(
  project: ZaicodeAuditAutopilotProject,
  saipenMission: ZaicodeSaipenMissionSnapshot | null,
  at: string,
  setLifecycle: SetProjectLifecycleFn,
): string | null {
  const disp = classifySaipenMissionDisposition(saipenMission);
  if (disp.kind === "BLOCKED") {
    project.directorStopReason = "DIRECTOR_MISSION_BLOCKED";
    setLifecycle(
      project,
      disp.requiresHuman ? "AUTHORIZATION_REQUIRED" : "BLOCKED",
      `Canonical SAIPEN blocker [${disp.blockerCode}]: ${disp.reason}`,
      at,
      { nextAction: disp.nextCommand, blockerCode: disp.blockerCode },
    );
    return `${project.projectName}: blocked by canonical SAIPEN [${disp.blockerCode}] — ${disp.reason}`;
  }
  if (disp.kind === "AWAIT_WORKER") {
    project.directorStopReason = "WAITING_FOR_EXECUTOR";
    setLifecycle(
      project,
      "WAITING_FOR_EXECUTOR",
      `SAIPEN reports an active worker lease: ${disp.reason}`,
      at,
      { nextAction: disp.nextCommand },
    );
    return `${project.projectName}: awaiting active SAIPEN worker (${disp.reason})`;
  }
  return null;
}

export function tryReopenDormantFromSaipen(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  saipenMission: ZaicodeSaipenMissionSnapshot | null,
  at: string,
  setLifecycle: SetProjectLifecycleFn,
): { action: string; decision: { workspaceKey: string; code: ZaicodeAuditAutopilotCode; reason: string } } | null {
  const disp = classifySaipenMissionDisposition(saipenMission);
  if (disp.kind !== "RUNNABLE") return null;
  // Open SAIPEN work is no news about a source whose corrections changed nothing.
  if (directorSourceStrikes(project, project.watchedSourceIdentity ?? "") >= DIRECTOR_SAME_SOURCE_LIMIT)
    return null;
  reopenProjectForDirectorReview(campaign, project, at);
  project.watchedSourceIdentity = null;
  project.lastSourceWatchAt = null;
  setLifecycle(
    project,
    "INSPECTING_SOURCE",
    `Canonical SAIPEN mission reports authorized runnable work (${disp.verdict}/${disp.classification}${disp.ticketId ? ` ${disp.ticketId}` : ""}); continuing autonomously`,
    at,
    { nextAction: disp.nextCommand },
  );
  return {
    action: `${project.projectName}: canonical SAIPEN mission reports runnable work (${disp.ticketId ?? disp.classification}); supervision reopened`,
    decision: {
      workspaceKey: project.workspaceKey,
      code: "DIRECTOR_SUPERVISORY_DECISION",
      reason: `canonical SAIPEN mission runnable: ${disp.reason}`,
    },
  };
}

export async function acquireCorrectiveResourceLease(input: {
  leases: ZaicodeResourceLeaseManager;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  decisionId: string;
  saipenMission: ZaicodeSaipenMissionSnapshot | null;
  currentMission: ZaicodeSaipenMissionSnapshot | null;
  at: string;
  setLifecycle: SetProjectLifecycleFn;
}): Promise<{ ok: true; leaseId: string } | { ok: false; action: string }> {
  const { leases, campaign, project, decisionId, saipenMission, at, setLifecycle } = input;
  // 检查源码或权限期间任务依赖可能变化；不能用旧决策写入新任务。
  const current = input.currentMission;
  const changed = JSON.stringify(saipenMissionInputKeyPart(saipenMission)) !==
    JSON.stringify(saipenMissionInputKeyPart(current));
  if (changed || (current?.governed && classifySaipenMissionDisposition(current).kind !== "RUNNABLE")) {
    const reason = changed ? "mission dependencies or write scope changed" : "mission is no longer runnable";
    setLifecycle(project, "WAITING_FOR_EXTERNAL_DEPENDENCY", reason, at, {
      nextAction: "Recheck the current mission before dispatch",
      blockerCode: "MISSION_CHANGED",
    });
    return { ok: false, action: `${project.projectName}: corrective dispatch deferred because ${reason}` };
  }
  const card = current?.ok ? current.missionCard : null;
  if (card && card.write_ownership.exclusive === false) {
    const detail =
      card.write_ownership.rejected_paths.length > 0
        ? `SAIPEN refused non-canonical write scope: ${card.write_ownership.rejected_paths.join(", ")}`
        : `SAIPEN write_ownership conflict (${card.write_ownership.conflict_count} overlap(s))`;
    setLifecycle(project, "WAITING_FOR_EXTERNAL_DEPENDENCY", `Corrective mutation deferred: ${detail}`, at, {
      nextAction: "Wait for conflicting write lease to release",
      blockerCode: "RESOURCE_CONFLICT",
    });
    return { ok: false, action: `${project.projectName}: corrective dispatch deferred due to ${detail}` };
  }
  const ownerId = `${campaign.autopilotId}:${project.workspaceKey}:${project.lastExecutorSessionId ?? decisionId}`;
  const acquired = await leases.acquire({
    ownerId,
    laneKind: "repair_worker",
    workspaceKey: project.workspaceKey,
    workspacePath: project.workspacePath,
    autopilotId: campaign.autopilotId,
    ticketId: card?.ticket_id && card.ticket_id !== "none" ? card.ticket_id : null,
    sessionId: project.lastExecutorSessionId ?? null,
    writePaths: card?.write_scope ?? [],
    readOnly: false,
    nowIso: at,
  });
  if (!acquired.acquired) {
    setLifecycle(project, "WAITING_FOR_EXTERNAL_DEPENDENCY", `Corrective mutation deferred: ${acquired.reason}`, at, {
      nextAction: "Retry after conflicting resource lease releases",
      blockerCode: acquired.code,
    });
    return { ok: false, action: `${project.projectName}: corrective dispatch deferred (${acquired.reason})` };
  }
  return { ok: true, leaseId: acquired.lease.leaseId };
}

export function buildCorrectiveFindingWithMission(input: {
  project: ZaicodeAuditAutopilotProject;
  sup: { action: string; rationale: string; decisionId: string; evidenceRefs: string[] };
  directiveText: string;
  saipenMission: ZaicodeSaipenMissionSnapshot | null;
}) {
  const { project, sup, directiveText, saipenMission } = input;
  const card = saipenMission?.ok ? saipenMission.missionCard : null;
  const header = saipenMission?.governed && saipenMission.ok ? formatCompactSaipenMissionContext(saipenMission) : null;
  return {
    goalIdentity: project.currentGoalSummary ?? card?.objective ?? sup.decisionId,
    checkedSummary: header
      ? `Director supervisory decision ${sup.action}: ${sup.rationale}\n\n${header}`
      : `Director supervisory decision ${sup.action}: ${sup.rationale}`,
    findings: project.findings
      .filter((f) => !f.resolved)
      .map((f) => ({
        severity: "P1" as const,
        title: f.ticket,
        evidence: sup.evidenceRefs.length > 0 ? sup.evidenceRefs : [sup.rationale],
        affectedFiles: card?.write_scope ?? [],
        reproduction: [],
      })),
    requiredFixes: [directiveText],
    acceptanceTests: card?.completion_proof.required_checks.length
      ? [...(card.verify ? [card.verify] : []), ...card.completion_proof.required_checks]
      : ["Run targeted regression checks and report objective verification evidence."],
    linkedWork: card?.ticket_id && card.ticket_id !== "none" ? card.ticket_id : null,
    fullReportRef: sup.decisionId,
  };
}

export function directorReviewRequirementsWithMission(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  saipenMission: ZaicodeSaipenMissionSnapshot | null,
): string[] {
  const card = saipenMission?.ok ? saipenMission.missionCard : null;
  return [
    ...directorReviewRequirements(campaign, project),
    ...(card?.verify ? [`SAIPEN verify (${card.ticket_id}): ${card.verify}`] : []),
    ...(card?.completion_proof.tier ? [`SAIPEN proof tier: ${card.completion_proof.tier}`] : []),
  ];
}

export function recordDirectorStepTelemetry(
  telemetry: ZaicodeDirectorTelemetryCollector,
  autopilotId: string,
  workspaceKey: string,
  durationMs: number,
  action: string | null | undefined,
  at: string,
): void {
  const ts = Date.parse(at) || Date.now();
  telemetry.recordScheduling(autopilotId, workspaceKey, durationMs, ts);
  if (!action) return;
  if (/\b(?:waiting|cooling down|deferred|awaiting)\b/i.test(action)) {
    telemetry.recordIdleIteration(autopilotId, workspaceKey, ts);
  } else {
    telemetry.recordUsefulAction(autopilotId, workspaceKey, ts);
  }
}

const RECONCILABLE_DELIVERY = new Set(["PREPARED", "ADMITTED", "QUEUED", "MODEL_INPUT_COMMITTED"]);

export function resolveSupervisoryWaitDependency(input: {
  storeRoot: string;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  decision: NonNullable<ZaicodeAuditAutopilotProject["lastSupervisoryDecision"]>;
  saipenMission?: ZaicodeSaipenMissionSnapshot | null;
  verificationAssigned: boolean;
}): { kind: "AUTHORITY" | "EXECUTOR" | "VERIFICATION" | "DELIVERY"; id: string; condition: string } | null {
  const { storeRoot, campaign, project, decision, saipenMission, verificationAssigned } = input;
  if (decision.action === "RECONCILE_UNCERTAIN_STATE") {
    if (!project.latestHandoffId) return null;
    const handoff = loadDirectorHandoffArtifact(storeRoot, campaign.autopilotId, project.latestHandoffId);
    if (!handoff?.targetSessionId || !handoff.hostCommandId || !RECONCILABLE_DELIVERY.has(handoff.deliveryState)) {
      return null;
    }
    return { kind: "DELIVERY", id: project.latestHandoffId, condition: "a durable command outcome" };
  }
  if (decision.action === "OBSERVE_EXECUTOR") {
    const target =
      decision.targetSessionId && project.bindingReconciliationStatus?.status !== "BOUND_CANDIDATE"
        ? decision.targetSessionId
        : null;
    if (!target || project.lastExecutorSessionId !== target) return null;
    const handoff = project.latestHandoffId
      ? loadDirectorHandoffArtifact(storeRoot, campaign.autopilotId, project.latestHandoffId)
      : null;
    const outstanding =
      Boolean(project.executorWait) ||
      Boolean(
        handoff?.targetSessionId === target &&
          ["ADMITTED", "QUEUED", "MODEL_INPUT_COMMITTED", "EXECUTOR_TURN_STARTED"].includes(handoff.deliveryState),
      );
    return outstanding ? { kind: "EXECUTOR", id: target, condition: "a new bound executor completion" } : null;
  }
  const disp = classifySaipenMissionDisposition(saipenMission);
  if (disp.kind === "AWAIT_WORKER") {
    return { kind: "EXECUTOR", id: project.lastExecutorSessionId ?? project.workspaceKey, condition: disp.reason };
  }
  if (!campaign.grants?.[project.workspaceKey] && disp.kind !== "RUNNABLE") {
    return { kind: "AUTHORITY", id: project.workspaceKey, condition: "restored SAIPEN authority" };
  }
  if (verificationAssigned) {
    return { kind: "VERIFICATION", id: decision.sourceIdentity, condition: "fresh objective verification evidence" };
  }
  return null;
}

export async function fenceReplacedSessionLease(input: {
  leases: ZaicodeResourceLeaseManager;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  previousSessionId: string;
  candidateSessionId: string;
  reason: string;
  at: string;
}): Promise<void> {
  await input.leases.replaceOwner({
    workspacePath: input.project.workspacePath,
    workspaceKey: input.project.workspaceKey,
    previousSessionId: input.previousSessionId,
    reason: input.reason,
    newOwnerId: `${input.campaign.autopilotId}:${input.project.workspaceKey}:${input.candidateSessionId}`,
    newSessionId: input.candidateSessionId,
    laneKind: "executor_worker",
    autopilotId: input.campaign.autopilotId,
    readOnly: true,
    nowIso: input.at,
  });
}

export async function verifySaipenGrantForRepair(input: {
  readGrant: ZaicodeAuditAutopilotDeps["readGrant"];
  recordGrantAnswer: (
    campaign: ZaicodeAuditAutopilotCampaign,
    workspaceKey: string,
    answer: ZaicodeAuditAutopilotGrantAnswer,
    at: string,
  ) => void;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  at: string;
}): Promise<{
  covered: boolean;
  reason: string;
  detail: string;
  checkpointDue: boolean;
  goalIngress: string | null;
}> {
  const { readGrant, recordGrantAnswer, campaign, project, at } = input;
  let answer: ZaicodeAuditAutopilotGrantAnswer;
  try {
    answer = await readGrant(
      project.workspacePath,
      zaicodeDirectorMissionAuthority(campaign, project.workspaceKey, at),
    );
  } catch (error) {
    recordGrantAnswer(campaign, project.workspaceKey, { granted: false, detail: "query failed" }, at);
    return {
      covered: false,
      reason: `repair needs authority, and the SAIPEN query failed (${errorText(error)})`,
      detail: "the authority query failed",
      checkpointDue: false,
      goalIngress: null,
    };
  }
  recordGrantAnswer(campaign, project.workspaceKey, answer, at);
  const covers = zaicodeAuditAutopilotGrantCovers(campaign, project.workspaceKey, at);
  return {
    covered: covers.covered,
    // A refusal says why in the reader's own words ("the operator paused ...").
    reason: `repair needs authority, and ${answer.granted ? covers.reason : `${covers.reason} (${answer.detail})`}`,
    detail: answer.detail,
    checkpointDue: answer.grant?.checkpointDue === true,
    goalIngress: answer.grant?.goalIngress ?? null,
  };
}
