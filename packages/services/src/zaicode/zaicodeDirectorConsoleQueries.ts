import { randomUUID } from "node:crypto";
import {
  evaluateA3AutopilotPrecedence,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotRollUp,
  zaicodeDirectorMissionAuthority,
  type ZaicodeA3AutopilotEffectiveStatus,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorChatRequest,
  type ZaicodeDirectorChatResult,
  type ZaicodeDirectorConversationItem,
  type ZaicodeDirectorHandoffArtifact,
  type ZaicodeDirectorHistoryPage,
  type ZaicodeDirectorHistoryQuery,
  type ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import { errorText } from "./zaicodeAuditAutopilotObservation.js";
import type {
  ZaicodeAuditAutopilotDeps,
  ZaicodeAuditAutopilotGrantAnswer,
} from "./zaicodeAuditAutopilotPorts.js";
import { collectDirectorLiveEvents, runDirectorModelChatNonBlocking } from "./zaicodeDirectorChat.js";
import { buildDirectorConversations } from "./zaicodeDirectorConversations.js";
import { reopenProjectForDirectorReview } from "./zaicodeDirectorAutopilotHelpers.js";
import { listDirectorHandoffArtifacts, loadDirectorHandoffArtifact } from "./zaicodeDirectorHandoff.js";
import { queryDirectorHistoryStore } from "./zaicodeDirectorHistoryStore.js";

const LIVE_CAMPAIGN_STATES = new Set([
  "RUNNING",
  "PUBLISHING",
  "WAITING_EXECUTOR",
  "RE_AUDITING",
  "PAUSED",
  "WAITING_AUTHORIZATION",
]);

export function isDirectorCampaignLiveState(state: string): boolean {
  return LIVE_CAMPAIGN_STATES.has(state);
}

export async function archiveOneDirectorCampaign(
  deps: ZaicodeAuditAutopilotDeps,
  autopilotId: string,
  now: () => string,
  commit: (campaign: ZaicodeAuditAutopilotCampaign, at: string) => void,
): Promise<ZaicodeAuditAutopilotCampaign | null> {
  return deps.store.withCampaign(autopilotId, () => {
    const campaign = deps.store.load(autopilotId);
    if (!campaign) return null;
    if (isDirectorCampaignLiveState(campaign.state)) {
      throw new Error(`Cannot archive active Director campaign ${autopilotId} (${campaign.state}). Stop it first.`);
    }
    if (!campaign.archivedAt) {
      const at = now();
      campaign.archivedAt = at;
      campaign.updatedAt = at;
      commit(campaign, at);
    }
    return campaign;
  });
}

export async function archiveAllFinishedDirectorCampaigns(
  deps: ZaicodeAuditAutopilotDeps,
  now: () => string,
  commit: (campaign: ZaicodeAuditAutopilotCampaign, at: string) => void,
): Promise<{ archivedIds: string[] }> {
  const archivedIds: string[] = [];
  for (const campaign of deps.store.list()) {
    if (campaign.archivedAt || isDirectorCampaignLiveState(campaign.state)) continue;
    const archived = await archiveOneDirectorCampaign(deps, campaign.autopilotId, now, commit);
    if (archived?.archivedAt) archivedIds.push(archived.autopilotId);
  }
  return { archivedIds };
}

export async function queryDirectorHistory(
  deps: ZaicodeAuditAutopilotDeps,
  query?: ZaicodeDirectorHistoryQuery,
): Promise<ZaicodeDirectorHistoryPage> {
  return queryDirectorHistoryStore(deps.store.root(), deps.store.list(), query);
}

export async function queryDirectorLiveEvents(
  deps: ZaicodeAuditAutopilotDeps,
  params?: { autopilotId?: string | null; workspaceKey?: string | null; afterSequence?: number; limit?: number },
): Promise<ZaicodeDirectorStreamEvent[]> {
  return collectDirectorLiveEvents(deps, deps.store, params);
}

export async function queryDirectorConversations(
  deps: ZaicodeAuditAutopilotDeps,
  params?: { autopilotId?: string | null; workspaceKey?: string | null; limit?: number },
): Promise<ZaicodeDirectorConversationItem[]> {
  const all = deps.store.list();
  const campaigns = params?.autopilotId
    ? all.filter((campaign) => campaign.autopilotId === params.autopilotId)
    : all.filter((campaign) => !campaign.archivedAt);
  const reader = deps.readSessionMessages ? { readSessionMessages: deps.readSessionMessages } : null;
  return buildDirectorConversations(
    campaigns,
    (autopilotId) => deps.store.readDirectorEvents?.(autopilotId) ?? deps.store.load(autopilotId)?.directorEvents ?? [],
    reader,
    { workspaceKey: params?.workspaceKey ?? null, limit: params?.limit },
  );
}

export async function queryDirectorHandoffs(
  deps: ZaicodeAuditAutopilotDeps,
  params?: { autopilotId?: string | null; workspaceKey?: string | null; limit?: number },
): Promise<ZaicodeDirectorHandoffArtifact[]> {
  return listDirectorHandoffArtifacts(deps.store.root(), deps.store.list(), params);
}

export async function queryDirectorHandoff(
  deps: ZaicodeAuditAutopilotDeps,
  autopilotId: string,
  handoffId: string,
): Promise<ZaicodeDirectorHandoffArtifact | null> {
  return loadDirectorHandoffArtifact(deps.store.root(), autopilotId, handoffId);
}

export async function queryDirectorAuditReport(
  deps: ZaicodeAuditAutopilotDeps,
  auditCampaignId: string,
): Promise<{ combined: string | null; waves: Record<string, string> } | null> {
  const [combined, core, second, performance] = await Promise.all([
    deps.audit.readCombined ? deps.audit.readCombined(auditCampaignId).catch(() => null) : Promise.resolve(null),
    deps.audit.readReport(auditCampaignId, "core").catch(() => null),
    deps.audit.readReport(auditCampaignId, "second").catch(() => null),
    deps.audit.readReport(auditCampaignId, "performance").catch(() => null),
  ]);
  const waves: Record<string, string> = {};
  if (core !== null) waves.core = core;
  if (second !== null) waves.second = second;
  if (performance !== null) waves.performance = performance;
  if (combined === null && Object.keys(waves).length === 0) return null;
  return { combined, waves };
}

export async function runDirectorModelChat(
  deps: ZaicodeAuditAutopilotDeps,
  request: ZaicodeDirectorChatRequest,
  now: () => string,
  commit: (campaign: ZaicodeAuditAutopilotCampaign, at: string) => void,
): Promise<ZaicodeDirectorChatResult> {
  // Never hold the campaign lock across network model generation (SAIHANDOFF-25 §13).
  return runDirectorModelChatNonBlocking(deps, deps.store, request, now, commit);
}

/** Toggle A3 Autopilot for one project under deterministic precedence (Brick A / G2). */
export async function toggleProjectAutopilotEnabled(
  deps: ZaicodeAuditAutopilotDeps,
  params: {
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
    enabled: boolean;
    operatorActionId: string;
    /**
     * SAIHANDOFF §4: the campaign this project-local toggle must act on. The
     * composer holds the live campaign it renders; without a hint the most
     * recent live campaign containing the project wins, so an old stopped
     * record can never swallow a project-local OFF meant for a live one.
     */
    autopilotId?: string | null;
  },
  hooks: {
    now: () => string;
    recordGrantAnswer: (
      campaign: ZaicodeAuditAutopilotCampaign,
      workspaceKey: string,
      answer: ZaicodeAuditAutopilotGrantAnswer,
      at: string,
    ) => void;
    commit: (campaign: ZaicodeAuditAutopilotCampaign, at: string) => void;
    step: (autopilotId: string) => Promise<unknown>;
  },
): Promise<{
  campaign: ZaicodeAuditAutopilotCampaign;
  effectiveStatus: ZaicodeA3AutopilotEffectiveStatus;
}> {
  const { workspaceKey, workspacePath, projectName, enabled, operatorActionId, autopilotId } = params;
  let existing: ZaicodeAuditAutopilotCampaign | undefined;
  if (autopilotId) {
    // The pinned target is authoritative; its project membership is completed
    // inside the campaign lock below. A stale pin must not silently create a
    // second campaign for the project.
    existing = deps.store.list().find((candidate) => candidate.autopilotId === autopilotId);
    if (!existing) {
      throw new Error(`director campaign ${autopilotId} not found for project-local toggle`);
    }
  } else {
    const containing = deps.store
      .list()
      .filter((candidate) => candidate.projects.some((p) => p.workspaceKey === workspaceKey));
    // Prefer the newest live campaign: a project-local OFF is aimed at active
    // supervision, not at a historical record that happens to list the project.
    const live = containing
      .filter((candidate) => candidate.state !== "STOPPED" && candidate.state !== "CLEAN_VERIFIED")
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    existing = live[0] ?? containing[0];
  }

  let campaign: ZaicodeAuditAutopilotCampaign;
  if (existing) {
    campaign = existing;
  } else {
    campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: randomUUID(),
      operatorActionId,
      mode: "UNTIL_CLEAN",
      projects: [{ workspaceKey, workspacePath, projectName }],
      now: hooks.now(),
    });
    await deps.store.withCampaign(campaign.autopilotId, () => {
      deps.store.save(campaign);
    });
  }

  const at = hooks.now();
  let grantAnswer: ZaicodeAuditAutopilotGrantAnswer = { granted: false, detail: "not verified" };
  if (enabled) {
    try {
      // The switch itself is the authority, so judge the mission as it stands
      // once this project is on.
      grantAnswer = await deps.readGrant(
        workspacePath,
        zaicodeDirectorMissionAuthority(
          {
            ...campaign,
            projects: campaign.projects.map((entry) =>
              entry.workspaceKey === workspaceKey ? { ...entry, autopilotEnabled: true } : entry,
            ),
          },
          workspaceKey,
          at,
        ),
      );
    } catch (err) {
      grantAnswer = { granted: false, detail: errorText(err) };
    }
  }

  let statusResult: ZaicodeA3AutopilotEffectiveStatus = evaluateA3AutopilotPrecedence({
    globalStop: campaign.state === "STOPPED",
    projectEnabled: enabled,
    manualPause: campaign.state === "PAUSED",
    saipenAuthorized: grantAnswer.granted,
  });

  await deps.store.withCampaign(campaign.autopilotId, () => {
    const live = deps.store.load(campaign.autopilotId);
    if (!live) return;
    hooks.recordGrantAnswer(live, workspaceKey, grantAnswer, at);
    let project = live.projects.find((p) => p.workspaceKey === workspaceKey);
    if (!project) {
      project = {
        workspaceKey,
        workspacePath,
        projectName,
        state: "RUNNING",
        iteration: 0,
        campaignId: null,
        runId: null,
        sourceIdentity: null,
        executorWait: null,
        consecutiveClean: 0,
        lastOpenFindingFingerprint: null,
        repeatedFindingStreak: 0,
        iterations: [],
        findings: [],
        stop: null,
      };
      live.projects.push(project);
    }
    const wasDetached = project.autopilotEnabled === false;
    if (wasDetached === enabled) {
      project.supervisionGeneration = (project.supervisionGeneration ?? 0) + 1;
    }
    project.autopilotEnabled = enabled;

    statusResult = evaluateA3AutopilotPrecedence({
      globalStop: live.state === "STOPPED",
      projectEnabled: enabled,
      manualPause: live.state === "PAUSED",
      saipenAuthorized: grantAnswer.granted,
    });

    if (!enabled) {
      if (!wasDetached) project.detachedState = project.state;
      // SAIHANDOFF §4: local OFF also detaches an open executor wait -- a late
      // completion arriving afterwards must not reopen stopped supervision.
      // executorWait stays on the record so re-ON resumes the observation
      // instead of re-auditing from scratch.
      if (
        project.state === "RUNNING" ||
        project.state === "WAITING_AUTHORIZATION" ||
        project.state === "WAITING_EXECUTOR" ||
        project.state === "RE_AUDITING" ||
        project.state === "PUBLISHING"
      ) {
        project.state = "PAUSED";
      }
    } else if (wasDetached && live.directorConfig?.enabled && live.state !== "STOPPED" && live.state !== "PAUSED") {
      // Re-enable resumes the existing observation and audit state. The live
      // repair gate still verifies grant scope before any mutation.
      project.state = project.detachedState ?? (project.executorWait ? "WAITING_EXECUTOR" : "RUNNING");
      delete project.detachedState;
      // A parked project has no observation to resume: OFF and ON again is the
      // operator asking the Director to try once more.
      if (project.state === "BLOCKED" || project.state === "NO_PROGRESS")
        reopenProjectForDirectorReview(live, project, at);
    } else if (statusResult.effectiveStatus === "WAITING_AUTHORIZATION") {
      project.state = "WAITING_AUTHORIZATION";
    } else if (statusResult.effectiveStatus === "RUNNING") {
      if (project.state === "PAUSED") {
        project.state = project.executorWait !== null ? "WAITING_EXECUTOR" : "RUNNING";
      } else if (project.state === "WAITING_AUTHORIZATION") {
        project.state = "RUNNING";
      }
    }

    zaicodeAuditAutopilotRollUp(live, at);
    hooks.commit(live, at);
    campaign = live;
  });

  if (enabled && (statusResult.effectiveStatus === "RUNNING" ||
    (campaign.directorConfig?.enabled && campaign.state !== "STOPPED" && campaign.state !== "PAUSED"))) {
    await hooks.step(campaign.autopilotId);
    campaign = deps.store.load(campaign.autopilotId) ?? campaign;
  }

  return { campaign, effectiveStatus: statusResult };
}
