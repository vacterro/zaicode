/**
 * Read-only projection for the Director Live Console (T-617 / T-619).
 *
 * Separates historical vs open iterations (D1), ignores terminal jobs with
 * retained jobIds (D2), distinguishes AUDIT_JOB_RUNNING / TOOL_RUNNING /
 * MODEL_REQUEST_RUNNING (D3), and expires heartbeats on a UI clock (D4).
 */

import { directorConcurrencyCap, directorConcurrencyMode } from "@zcode/shared";
import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditCampaign,
  ZaicodeDirectorConcurrencyMode,
  ZaicodeDirectorHostLifecycleState,
  ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import { directorShownLifecycle } from "../zaicodeAuditAutopilotView.js";
import {
  classifyDirectorLaneState,
  DIRECTOR_LIVE_STATES,
  DIRECTOR_LIVENESS_STATES,
  indexStreamEvidenceByJob,
  isCampaignOrProjectTerminal,
  MODEL_LIVENESS_WINDOW_MS,
  type DirectorLiveState,
  type DirectorLivenessState,
} from "./zaicodeDirectorLaneClassifier.js";

export {
  DIRECTOR_LIVE_STATES,
  DIRECTOR_LIVENESS_STATES,
  MODEL_LIVENESS_WINDOW_MS,
  type DirectorLiveState,
  type DirectorLivenessState,
};

export interface DirectorLiveLane {
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
  campaignId: string | null;
  autopilotId: string;
  autopilotState: string;
  auditCampaignId: string | null;
  runId: string | null;
  jobId: string | null;
  jobStatus: string | null;
  sessionId: string | null;
  heartbeatAt: string | null;
  lastActivityAt: string | null;
  model: string | null;
  waveCount: number;
  currentWave: string | null;
  historicalIterations: number;
  openIterations: number;
  openFindingsCount: number;
  activeToolName: string | null;
  modelOutputPreview: string | null;
  /** SAIHANDOFF-25 §16 per-project visibility fields. */
  providerSignal: string | null;
  currentGoal: string | null;
  /** SAIHANDOFF XXV §9: the Host-owned meaningful lifecycle, not a UI guess. */
  lifecycleStage: string | null;
  lifecycleDetail: string | null;
  lifecycleNextAction: string | null;
  lifecycleUpdatedAt: string | null;
  /** When the current meaningful state/action began and how long it has held. */
  stateSince: string | null;
  stateElapsedMs: number | null;
  targetSessionId: string | null;
  latestHandoffId: string | null;
  deliveryState: string | null;
  executorResponseSummary: string | null;
  verificationState: string;
  nextActionId: string;
  liveness: DirectorLivenessState;
  state: DirectorLiveState;
  reasonId?: string;
  reasonValues?: Record<string, string | number>;
  reason?: string;
}

export interface DirectorLiveProjection {
  campaignIds: string[];
  modelIds: string[];
  lanes: DirectorLiveLane[];
  historicalIterations: number;
  openIterations: number;
  activeWorkerJobs: number;
  activeModelRequests: number;
  waitingAudits: number;
  waitingExecutors: number;
  blockedProjects: number;
  unconfirmed: number;
  liveness: DirectorLivenessState;
  lastVerifiedProgressAt: number | null;
  configured: boolean;
  /** SAIHANDOFF XXVI §9: acknowledged admission evidence, not configured capacity. */
  concurrencyMode: ZaicodeDirectorConcurrencyMode | "mixed" | null;
  /** Effective cap: null means unlimited (infinity). */
  concurrencyLimit: number | null;
  /** Different campaigns record different caps; no single effective number exists. */
  concurrencyMixed: boolean;
  /** ADAPTIVE is selected, but no local resource telemetry producer is wired yet. */
  adaptiveUnmeasured: boolean;
  enabledProjectCount: number;
  /** Projects waiting for a real audit admission (not merely busy). */
  eligibleQueued: number;
  /** Projects blocked by a provider restriction rather than local work. */
  providerBlocked: number;
}

export interface ProjectDirectorLiveOptions {
  streamEvents?: readonly ZaicodeDirectorStreamEvent[];
  hostConnectionState?: ZaicodeDirectorHostLifecycleState | "DISCONNECTED" | "SNAPSHOT_UNAVAILABLE" | null;
}

/** Build the live projection from authoritative Host reads taken in one refresh cycle. */
export function projectDirectorLive(
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  auditCampaigns: readonly ZaicodeAuditCampaign[],
  now: number = Date.now(),
  options: ProjectDirectorLiveOptions = {},
): DirectorLiveProjection {
  const auditById = new Map(auditCampaigns.map((audit) => [audit.campaignId, audit]));
  const streamByJob = indexStreamEvidenceByJob(options.streamEvents);
  const disconnected =
    options.hostConnectionState === "HOST_DISCONNECTED" ||
    options.hostConnectionState === "RECONNECTING" ||
    options.hostConnectionState === "DISCONNECTED" ||
    options.hostConnectionState === "SNAPSHOT_UNAVAILABLE";

  const lanes: DirectorLiveLane[] = [];
  const campaignIds = new Set<string>();
  const modelIds = new Set<string>();
  let historicalIterations = 0;
  let openIterations = 0;
  let activeModelRequests = 0;
  let activeWorkerJobs = 0;
  let waitingAudits = 0;
  let waitingExecutors = 0;
  let blockedProjects = 0;
  let unconfirmed = 0;
  let lastVerifiedProgressAt: number | null = null;
  let enabledProjectCount = 0;
  let eligibleQueued = 0;
  let providerBlocked = 0;
  const concurrencyModes = new Set<ZaicodeDirectorConcurrencyMode>();
  const concurrencyLimits: Array<number | null> = [];
  let adaptiveUnmeasured = false;

  const noteProgress = (value: number | string | null | undefined) => {
    if (value == null) return;
    const ms = typeof value === "number" ? value : Date.parse(value);
    if (Number.isFinite(ms)) lastVerifiedProgressAt = Math.max(lastVerifiedProgressAt ?? 0, ms);
  };

  for (const campaign of campaigns) {
    campaignIds.add(campaign.autopilotId);
    if (campaign.directorConfig?.modelId) modelIds.add(campaign.directorConfig.modelId);
    if (campaign.directorConfig) {
      const budgets = campaign.directorConfig.budgets ?? {};
      const mode = directorConcurrencyMode(budgets);
      concurrencyModes.add(mode);
      if (mode === "adaptive") {
        // The Host records its last live resource sample; until one exists the
        // effective cap is unlimited and must be shown as unmeasured.
        const sampled = campaign.directorAdaptiveCapacity ?? null;
        if (sampled === null) adaptiveUnmeasured = true;
        concurrencyLimits.push(sampled);
      } else {
        concurrencyLimits.push(directorConcurrencyCap(budgets));
      }
    }
    for (const project of campaign.projects ?? []) {
      if (project.autopilotEnabled !== false) enabledProjectCount += 1;
      const audit = project.campaignId ? auditById.get(project.campaignId) : undefined;
      if (audit?.effectiveModelIdentity || audit?.modelIdentity) {
        modelIds.add((audit.effectiveModelIdentity ?? audit.modelIdentity)!);
      }

      const iterations = project.iterations ?? [];
      const closedCount = iterations.filter((iter) => iter.outcome !== "open").length;
      const terminalParent = isCampaignOrProjectTerminal(campaign, project);
      const openCount = terminalParent
        ? 0
        : iterations.filter((iter) => iter.outcome === "open").length ||
          (project.campaignId && audit?.status !== "complete" && audit?.status !== "cancelled" && audit?.status !== "blocked" ? 1 : 0);

      historicalIterations += closedCount;
      openIterations += openCount;

      const live = audit?.live;
      const streamEvidence = live?.jobId ? streamByJob.get(live.jobId) : undefined;
      const classified = classifyDirectorLaneState(campaign, project, audit, now, streamEvidence, disconnected);

      if (classified.activeModelRequest) activeModelRequests += 1;
      if (classified.activeWorker) activeWorkerJobs += 1;
      if (classified.state === "AUDIT_QUEUED") eligibleQueued += 1;
      if (
        classified.state === "WAITING_PROVIDER" ||
        classified.state === "WAITING_QUOTA" ||
        classified.state === "WAITING_MODEL"
      ) {
        providerBlocked += 1;
      }
      if (classified.state === "EXECUTION_UNCONFIRMED") unconfirmed += 1;
      if (classified.state === "WAITING_EXECUTOR") waitingExecutors += 1;
      if (classified.state === "FAILED" || classified.state === "NO_PROGRESS") blockedProjects += 1;
      if (
        classified.state === "AUDIT_QUEUED" ||
        classified.state === "WAITING_PROVIDER" ||
        classified.state === "WAITING_TOOL" ||
        classified.state === "WAITING_AUTHORIZATION"
      ) {
        waitingAudits += 1;
      }

      noteProgress(live?.lastActivityAt);
      noteProgress(live?.heartbeatAt);
      noteProgress(streamEvidence?.latestEventMs);
      noteProgress(iterations.at(-1)?.completedAt);

      const currentWaveObj = audit?.waves?.[audit.currentWaveIndex] ?? null;
      const lifecycle = directorShownLifecycle(project);
      const stateSince =
        lifecycle?.updatedAt ??
        iterations.at(-1)?.startedAt ??
        campaign.updatedAt ??
        campaign.createdAt ??
        null;
      const stateSinceMs = stateSince ? Date.parse(stateSince) : Number.NaN;
      lanes.push({
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath ?? "",
        projectName: project.projectName,
        campaignId: project.campaignId,
        autopilotId: campaign.autopilotId,
        autopilotState: campaign.state,
        auditCampaignId: audit?.campaignId ?? project.campaignId ?? null,
        runId: audit?.runId ?? project.runId ?? null,
        jobId: live?.jobId ?? null,
        jobStatus: live?.status ?? null,
        sessionId: live?.sessionId ?? null,
        heartbeatAt: live?.heartbeatAt == null ? null : String(live.heartbeatAt),
        lastActivityAt: live?.lastActivityAt == null ? null : String(live.lastActivityAt),
        model:
          live?.model ??
          audit?.effectiveModelIdentity ??
          audit?.modelIdentity ??
          campaign.directorConfig?.modelPolicy?.projectModelIds?.[project.workspaceKey] ??
          campaign.directorConfig?.modelId ??
          null,
        waveCount: audit?.waves?.length ?? 0,
        currentWave: currentWaveObj
          ? `${(audit?.currentWaveIndex ?? 0) + 1}/${audit?.waves?.length ?? 0} ${currentWaveObj.waveId} (${currentWaveObj.status})`
          : null,
        historicalIterations: closedCount,
        openIterations: openCount,
        openFindingsCount: (project.findings ?? []).filter((f) => !f.resolved).length,
        activeToolName: live?.activeToolName ?? streamEvidence?.activeToolName ?? null,
        modelOutputPreview: live?.modelOutputPreview ?? streamEvidence?.modelOutputPreview ?? null,
        providerSignal: live?.providerSignal ?? null,
        currentGoal:
          project.currentGoalSummary ??
          campaign.directorConfig?.projects?.find((p) => p.workspaceKey === project.workspaceKey)?.acceptanceCriteria?.split(/\r?\n/)[0] ??
          null,
        lifecycleStage: lifecycle?.stage ?? null,
        lifecycleDetail: lifecycle?.detail ?? null,
        lifecycleNextAction: lifecycle?.nextAction ?? null,
        lifecycleUpdatedAt: lifecycle?.updatedAt ?? null,
        stateSince,
        stateElapsedMs: Number.isFinite(stateSinceMs) ? Math.max(0, now - stateSinceMs) : null,
        targetSessionId: project.lastExecutorSessionId ?? live?.sessionId ?? null,
        latestHandoffId: project.latestHandoffId ?? null,
        deliveryState: project.pendingFeedbackRetry
          ? `zaicode.director.projection.retryLine|${project.pendingFeedbackRetry.lastState}|${project.pendingFeedbackRetry.attempts}`
          : project.lastExecutorReplyId
            ? "EXECUTOR_REPLIED"
            : project.latestHandoffId
              ? "HANDOFF_ISSUED"
              : null,
        executorResponseSummary: project.lastExecutorReplySummary ?? null,
        verificationState: project.directorConclusionStatus
          ? project.directorConclusionStatus
          : project.verificationReceipt
            ? `tests=${String(project.verificationReceipt.testsPassed)} build=${String(project.verificationReceipt.buildMatches)}`
            : "UNVERIFIED",
        nextActionId:
          classified.state === "WAITING_EXECUTOR"
            ? "zaicode.director.projection.awaitRemediation"
            : classified.state === "AUDIT_QUEUED"
              ? "zaicode.director.projection.waitAuditSlot"
              : classified.state === "VERIFIED_CLEAN"
                ? "zaicode.director.projection.watchNextEvent"
                : classified.state === "WAITING_AUTHORIZATION"
                  ? "zaicode.director.projection.requiresAuthority"
                  : classified.state === "FAILED" || classified.state === "NO_PROGRESS"
                    ? "zaicode.director.projection.inspectBlocker"
                    : classified.state === "STOPPED"
                      ? "zaicode.director.projection.stopped"
                      : "zaicode.director.projection.observeWave",
        liveness: classified.liveness,
        state: classified.state,
        reasonId: classified.reasonId,
        reasonValues: classified.reasonValues,
        reason: classified.reason,
      });
    }
  }

  let liveness: DirectorLivenessState = "STOPPED";
  if (disconnected) liveness = "DISCONNECTED";
  else if (activeWorkerJobs > 0 || activeModelRequests > 0) liveness = "CONFIRMED_ACTIVE";
  else if (unconfirmed > 0) liveness = "EXECUTION_UNCONFIRMED";
  else if (lanes.some((l) => l.liveness === "NO_PROGRESS")) liveness = "NO_PROGRESS";
  else if (lanes.some((l) => l.liveness === "FAILED")) liveness = "FAILED";
  else if (waitingAudits > 0 || waitingExecutors > 0 || lanes.some((l) => l.liveness === "WAITING")) {
    liveness = "WAITING";
  }

  const concurrencyMode: ZaicodeDirectorConcurrencyMode | "mixed" | null =
    concurrencyModes.size === 0 ? null : concurrencyModes.size === 1 ? [...concurrencyModes][0]! : "mixed";
  const distinctLimits = new Set(concurrencyLimits.map((value) => (value === null ? "∞" : String(value))));
  const concurrencyLimit =
    distinctLimits.size === 1 && concurrencyLimits.length > 0 ? concurrencyLimits[0]! : null;

  return {
    campaignIds: [...campaignIds],
    modelIds: [...modelIds],
    lanes,
    historicalIterations,
    openIterations,
    activeModelRequests,
    activeWorkerJobs,
    waitingAudits,
    waitingExecutors,
    blockedProjects,
    unconfirmed,
    liveness,
    lastVerifiedProgressAt,
    configured: campaigns.length > 0 || auditCampaigns.length > 0,
    concurrencyMode,
    concurrencyLimit,
    concurrencyMixed: concurrencyModes.size > 1 || distinctLimits.size > 1,
    adaptiveUnmeasured,
    enabledProjectCount,
    eligibleQueued,
    providerBlocked,
  };
}
