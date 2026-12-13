import {
  evaluateA3AutopilotPrecedence,
  zaicodeAuditAutopilotHoldsWorkspace,
  zaicodeAuditAutopilotOpenFindings,
  type ZaicodeA3AutopilotEffectiveStatus,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditAutopilotMode,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditAutopilotState,
  type ZaicodeAuditInteractionRecord,
} from "@zcode/shared";

/**
 * How the A3 autopilot reads on screen, as pure functions.
 *
 * The panel must never derive a verdict of its own: "converged", "blocked" and
 * "no progress" are the parent's recorded state, and the only thing this file
 * does is put that state into words. Anything computed here from evidence would
 * be a second opinion the operator could mistake for the engine's.
 */

export const ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL_ID: Record<ZaicodeAuditAutopilotState, string> = {
  RUNNING: "zaicode.auditAutopilot.state.RUNNING",
  PUBLISHING: "zaicode.auditAutopilot.state.PUBLISHING",
  WAITING_EXECUTOR: "zaicode.auditAutopilot.state.WAITING_EXECUTOR",
  RE_AUDITING: "zaicode.auditAutopilot.state.RE_AUDITING",
  QUIESCENT: "zaicode.auditAutopilot.state.QUIESCENT",
  PAUSED: "zaicode.auditAutopilot.state.PAUSED",
  STOPPED: "zaicode.auditAutopilot.state.STOPPED",
  CLEAN_VERIFIED: "zaicode.auditAutopilot.state.CLEAN_VERIFIED",
  NO_PROGRESS: "zaicode.auditAutopilot.state.NO_PROGRESS",
  BLOCKED: "zaicode.auditAutopilot.state.BLOCKED",
  WAITING_AUTHORIZATION: "zaicode.auditAutopilot.state.WAITING_AUTHORIZATION",
};

/** Back-compat English label (tests) — prefer the Id map in UI. */
export const ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL: Record<ZaicodeAuditAutopilotState, string> = {
  RUNNING: "running",
  PUBLISHING: "publishing audit",
  WAITING_EXECUTOR: "waiting for the SAIPEN executor",
  RE_AUDITING: "re-auditing new source",
  QUIESCENT: "quiescent",
  PAUSED: "paused",
  STOPPED: "stopped",
  CLEAN_VERIFIED: "clean verified",
  NO_PROGRESS: "no progress",
  BLOCKED: "blocked",
  WAITING_AUTHORIZATION: "waiting for authorization",
};

/**
 * A state that will not move again without the operator.
 *
 * A wait is deliberately NOT in this set: the executor that owns the published
 * findings is expected to move it, and telling the operator to intervene would
 * be exactly the per-audit babysitting the autopilot exists to remove.
 */
export function zaicodeAuditAutopilotNeedsOperator(state: ZaicodeAuditAutopilotState): boolean {
  return state === "BLOCKED" || state === "NO_PROGRESS" || state === "STOPPED" || state === "WAITING_AUTHORIZATION";
}

const HALT_STAGES: readonly string[] = [
  "BLOCKED",
  "AUTHORIZATION_REQUIRED",
  "MODEL_UNAVAILABLE",
  "WAITING_FOR_EXTERNAL_DEPENDENCY",
  "OFF",
];

export interface DirectorShownLifecycle {
  stage: string;
  detail: string;
  nextAction?: string | null;
  blockerCode?: string | null;
  updatedAt: string;
}

/**
 * The Director stage to show for a project. The recorded stage is the last thing the Director did, and
 * the gates that park a project write only its state and stop: a blocked project went on reading
 * "AUDITING". Once it waits for the operator, the recorded state and reason are what is shown.
 */
export function directorShownLifecycle(
  project: Pick<ZaicodeAuditAutopilotProject, "state" | "stop" | "directorStopReason" | "directorLifecycle">,
): DirectorShownLifecycle | null {
  const recorded = project.directorLifecycle ?? null;
  if (!recorded || !zaicodeAuditAutopilotNeedsOperator(project.state) || HALT_STAGES.includes(recorded.stage)) {
    return recorded;
  }
  return {
    stage: project.state,
    detail: project.stop?.reason ?? project.directorStopReason ?? project.state,
    nextAction: null,
    blockerCode: project.stop?.code ?? null,
    updatedAt: project.stop?.at ?? recorded.updatedAt,
  };
}

export interface ZaicodeAuditAutopilotRow {
  workspaceKey: string;
  projectName: string;
  state: ZaicodeAuditAutopilotState;
  stateLabelId: string;
  stateLabel: string;
  /** `iteration 3` or `no iteration yet` (formatted from iterationId/iterationValues). */
  iterationId: string;
  iterationValues?: Record<string, string | number>;
  iteration: string;
  /** `1 of 2 clean` — the streak that actually decides convergence. */
  cleanStreakId: string;
  cleanStreakValues?: Record<string, string | number>;
  cleanStreak: string;
  openFindings: number;
  /** Why it stopped, verbatim from the parent, or null while it still runs. */
  stopReason: string | null;
  /**
   * What the campaign is waiting on right now, when it is waiting rather than
   * stopped: the published layer another executor owns. Null otherwise, so the
   * panel never shows a wait that is not happening.
   */
  waitingOnId?: string;
  waitingOnValues?: Record<string, string | number>;
  waitingOn: string | null;
  /** True when the operator's next action is the only way forward. */
  needsOperator: boolean;
  /**
   * What this project is doing right now, read from the Quick3 campaign the
   * parent points at. Each is null when that campaign does not carry it, and the
   * panel says "not dispatched yet" rather than showing a plausible zero.
   */
  elapsed: string | null;
  /** `provider / model` as the audit campaign recorded it. */
  model: string | null;
  /** The queue job currently doing a wave, or the last one that did. */
  worker: string | null;
  /** The published layer, else the combined handoff, else the newest wave file. */
  latestArtifact: string | null;
}

/** The subset of a Quick3 campaign the autopilot row reads. */
export interface ZaicodeAuditAutopilotAuditDetail {
  campaignId: string;
  modelIdentity?: string | null;
  combined?: { file: string } | null;
  delivery?: { rel: string | null } | null;
  waves?: readonly { reportFile: string | null; status: string }[];
  live?: { jobId: string } | null;
}

/**
 * `3h 12m` / `48s` from the parent's own timestamps.
 *
 * A finished iteration reports the duration it actually took, so the number
 * does not keep growing after the work stopped. An open one grows to `at`.
 */
export function zaicodeAuditAutopilotElapsed(
  iteration: Pick<ZaicodeAuditAutopilotIteration, "startedAt" | "completedAt">,
  at: number = Date.now(),
): string {
  const start = Date.parse(iteration.startedAt);
  if (!Number.isFinite(start)) return "unknown";
  const end = iteration.completedAt ? Date.parse(iteration.completedAt) : at;
  const ms = Number.isFinite(end) ? Math.max(0, end - start) : 0;
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * The last artifact this project produced, in the order that matters to a
 * reader: what was published, then the combined handoff the gate accepted,
 * then the newest wave report that exists. A path is only ever one of those
 * three recorded values -- never assembled here.
 */
function zaicodeAuditAutopilotArtifact(detail: ZaicodeAuditAutopilotAuditDetail | null): string | null {
  if (!detail) return null;
  if (detail.delivery?.rel) return detail.delivery.rel;
  if (detail.combined?.file) return detail.combined.file;
  const waves = detail.waves ?? [];
  for (let index = waves.length - 1; index >= 0; index -= 1) {
    const file = waves[index]?.reportFile;
    if (file) return file;
  }
  return null;
}

export function zaicodeAuditAutopilotRow(
  project: ZaicodeAuditAutopilotProject,
  required: number,
  detail: ZaicodeAuditAutopilotAuditDetail | null = null,
  at: number = Date.now(),
): ZaicodeAuditAutopilotRow {
  const wait = project.state === "WAITING_EXECUTOR" ? project.executorWait : null;
  const newest = project.iterations[project.iterations.length - 1];
  return {
    workspaceKey: project.workspaceKey,
    projectName: project.projectName,
    state: project.state,
    stateLabelId: ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL_ID[project.state],
    stateLabel: ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL[project.state],
    iterationId: project.iteration === 0 ? "zaicode.auditAutopilot.noIterationYet" : "zaicode.auditAutopilot.iterationN",
    iterationValues: project.iteration === 0 ? undefined : { n: project.iteration },
    iteration: project.iteration === 0 ? "no iteration yet" : `iteration ${project.iteration}`,
    cleanStreakId: "zaicode.auditAutopilot.cleanStreak",
    cleanStreakValues: { clean: project.consecutiveClean, required },
    cleanStreak: `${project.consecutiveClean} of ${required} clean`,
    openFindings: zaicodeAuditAutopilotOpenFindings(project).length,
    stopReason: project.stop?.reason ?? null,
    waitingOnId: wait ? "zaicode.auditAutopilot.waitingOn" : undefined,
    waitingOnValues: wait ? { layer: wait.layerRel, workRef: wait.workRef ? ` (${wait.workRef})` : "", checks: wait.checks } : undefined,
    waitingOn: wait
      ? `${wait.layerRel}${wait.workRef ? ` (${wait.workRef})` : ""}, checked ${wait.checks} time(s)`
      : null,
    needsOperator: zaicodeAuditAutopilotNeedsOperator(project.state),
    elapsed: newest ? zaicodeAuditAutopilotElapsed(newest, at) : null,
    model: detail?.modelIdentity ?? null,
    worker: detail?.live?.jobId ?? null,
    latestArtifact: zaicodeAuditAutopilotArtifact(detail),
  };
}

/**
 * Rows for one campaign, with each project's live Quick3 detail joined in.
 *
 * The audit campaigns are the source of model, worker and artifact, and they
 * already exist as a list the panel loads. Joining by campaign id means the
 * autopilot shows those facts without a second poller or a second truth.
 */
export function zaicodeAuditAutopilotRows(
  campaign: ZaicodeAuditAutopilotCampaign,
  details: readonly ZaicodeAuditAutopilotAuditDetail[] = [],
  at: number = Date.now(),
): ZaicodeAuditAutopilotRow[] {
  const byId = new Map(details.map((detail) => [detail.campaignId, detail]));
  return campaign.projects.map((project) =>
    zaicodeAuditAutopilotRow(
      project,
      campaign.cleanIterationsRequired,
      project.campaignId ? (byId.get(project.campaignId) ?? null) : null,
      at,
    ),
  );
}

export interface ZaicodeAuditAutopilotGrantSummary {
  /** The projects that actually hold verified authority right now. */
  projects: { projectName: string; authoritySource: string; scope: string }[];
  /** True when any covered project is at a SAIPEN budget checkpoint. */
  checkpointDue: boolean;
}

/**
 * Which projects in this campaign hold verified authority.
 *
 * Reads the per-key map, never a campaign-wide flag: a campaign can be half
 * covered, and saying "authorized" because one project is would tell the
 * operator that repairs are possible where they are not.
 */
export function zaicodeAuditAutopilotGrantSummary(
  campaign: ZaicodeAuditAutopilotCampaign,
): ZaicodeAuditAutopilotGrantSummary | null {
  const projects: ZaicodeAuditAutopilotGrantSummary["projects"] = [];
  let checkpointDue = false;
  for (const project of campaign.projects) {
    const grant = (campaign.grants ?? {})[project.workspaceKey];
    if (!grant) continue;
    projects.push({
      projectName: project.projectName,
      authoritySource: grant.authoritySource,
      scope: grant.scope,
    });
    if (grant.checkpointDue === true) checkpointDue = true;
  }
  return projects.length > 0 ? { projects, checkpointDue } : null;
}

export interface ZaicodeAuditAutopilotStartForm {
  mode: ZaicodeAuditAutopilotMode;
  /** Only meaningful in BOUNDED mode; ignored otherwise. */
  maxIterations: string;
  projects: readonly { workspaceKey: string; workspacePath: string; projectName: string }[];
}

export type ZaicodeAuditAutopilotStartPlan =
  | {
      ok: true;
      mode: ZaicodeAuditAutopilotMode;
      maxIterations: number | null;
      projects: { workspaceKey: string; workspacePath: string; projectName: string }[];
    }
  | { ok: false; reason: string; reasonId?: string };

/**
 * Validate the operator's Start before anything is sent.
 *
 * An empty project list would create a campaign that can never do anything, and
 * a bounded run with a nonsense bound would either become until-clean or stop
 * after one iteration -- both are decisions the operator did not make, so both
 * are refused here instead of being repaired silently.
 */
export function zaicodeAuditAutopilotStartPlan(
  form: ZaicodeAuditAutopilotStartForm,
): ZaicodeAuditAutopilotStartPlan {
  if (form.projects.length === 0) {
    return { ok: false, reason: "zaicode.auditAutopilot.planNoProjects", reasonId: "zaicode.auditAutopilot.planNoProjects" };
  }
  if (form.mode === "UNTIL_CLEAN") {
    return { ok: true, mode: form.mode, maxIterations: null, projects: [...form.projects] };
  }
  const bound = Number(form.maxIterations.trim());
  if (!Number.isInteger(bound) || bound < 1) {
    return { ok: false, reason: "zaicode.auditAutopilot.planBoundedInvalid", reasonId: "zaicode.auditAutopilot.planBoundedInvalid" };
  }
  return { ok: true, mode: form.mode, maxIterations: bound, projects: [...form.projects] };
}

/**
 * Whether the panel should offer the campaign as live. A campaign the operator
 * stopped or that converged is history: it is still readable, but starting it
 * again is a NEW Start, never a resume.
 *
 * A WAITING_EXECUTOR campaign is live even though it dispatches nothing: the
 * operator may still pause or stop it, and the campaign will resume by itself.
 */
export function zaicodeAuditAutopilotIsLive(campaign: ZaicodeAuditAutopilotCampaign): boolean {
  return zaicodeAuditAutopilotHoldsWorkspace(campaign.state);
}

export interface ZaicodeAuditAutopilotEvent {
  /** What happened, in the campaign's own vocabulary. */
  transition: string;
  /** Who decided. Policy is spelled out; this panel never says "approved". */
  decidedById?: string;
  decidedBy: string;
  /** The wave this belongs to, when the record carries one. */
  wave: string;
  at: string;
  /** The classification the policy applied, verbatim. */
  classification: string;
}

/**
 * The campaign's event history from the durable interaction journal.
 *
 * The journal records the QUICK3 campaign id, because that is the identity the
 * host guard gets from trusted job metadata. An autopilot campaign covers many
 * Quick3 campaigns (one per iteration), so the history is every record whose
 * campaign id belongs to one of this campaign's projects -- current or a past
 * iteration. Filtering on the autopilot id alone would show nothing.
 *
 * Ordered oldest first so the newest transition reads last, which is how the
 * other campaign facts are laid out.
 *
 * `decidedBy` never says the human approved anything. A record exists precisely
 * because no human answered, and calling that an approval would be a false
 * claim about the operator.
 */
export function zaicodeAuditAutopilotEventHistory(
  campaign: ZaicodeAuditAutopilotCampaign,
  records: readonly ZaicodeAuditInteractionRecord[],
): ZaicodeAuditAutopilotEvent[] {
  const campaignIds = new Set<string>();
  for (const project of campaign.projects) {
    if (project.campaignId) campaignIds.add(project.campaignId);
    for (const iteration of project.iterations) campaignIds.add(iteration.campaignId);
  }
  return records
    .filter((record) => campaignIds.has(record.campaignId))
    .map((record) => ({
      transition: record.nextTransition,
      decidedById: "zaicode.auditAutopilot.decidedByPolicy",
      decidedBy: "workflow policy — no human answered",
      wave: record.waveId || "—",
      at: record.timestamp,
      classification: record.classification,
    }));
}


export type ZaicodeA3ProjectEffectiveStatus =
  | ZaicodeAuditAutopilotState
  | ZaicodeA3AutopilotEffectiveStatus["effectiveStatus"];

export interface ZaicodeA3ProjectSummary {
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
  intent: "ON" | "OFF";
  effectiveStatus: ZaicodeA3ProjectEffectiveStatus;
  effectiveStatusLabelId?: string;
  effectiveStatusLabel: string;
  authorityId?: string;
  authorityValues?: Record<string, string | number>;
  authority: string;
  campaignId: string | null;
  currentIterationId?: string;
  currentIterationValues?: Record<string, string | number>;
  currentIteration: string;
  currentStageId?: string;
  currentStageValues?: Record<string, string | number>;
  currentStage: string;
  nextActionId?: string;
  nextActionValues?: Record<string, string | number>;
  nextAction: string;
  lastCheckpoint: string | null;
  blockerId?: string;
  blockerValues?: Record<string, string | number>;
  blocker: string | null;
}

export function zaicodeA3ProjectSummary(
  workspaceKey: string,
  workspacePath: string,
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  details: readonly ZaicodeAuditAutopilotAuditDetail[] = [],
): ZaicodeA3ProjectSummary {
  const projectName = workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? workspacePath;
  const campaign = campaigns.find((c) => c.projects.some((p) => p.workspaceKey === workspaceKey)) ?? null;
  const project = campaign?.projects.find((p) => p.workspaceKey === workspaceKey) ?? null;
  const intent: "ON" | "OFF" = project?.autopilotEnabled ? "ON" : "OFF";
  const grant = campaign?.grants?.[workspaceKey] ?? null;

  const precedence = evaluateA3AutopilotPrecedence({
    globalStop: campaign?.state === "STOPPED",
    projectEnabled: project?.autopilotEnabled ?? false,
    manualPause: campaign?.state === "PAUSED" || project?.state === "PAUSED",
    saipenAuthorized: !!grant,
  });

  let effectiveStatus: ZaicodeA3ProjectEffectiveStatus = precedence.effectiveStatus;
  if (effectiveStatus === "RUNNING" && project) {
    if (project.state === "WAITING_EXECUTOR") {
      effectiveStatus = "WAITING_EXECUTOR";
    } else if (project.state === "PUBLISHING") {
      effectiveStatus = "PUBLISHING";
    } else if (project.state === "RE_AUDITING") {
      effectiveStatus = "RE_AUDITING";
    } else if (project.state === "QUIESCENT") {
      effectiveStatus = "QUIESCENT";
    } else if (project.state === "CLEAN_VERIFIED") {
      effectiveStatus = "CLEAN_VERIFIED";
    } else if (project.state === "NO_PROGRESS") {
      effectiveStatus = "NO_PROGRESS";
    } else if (project.state === "BLOCKED") {
      effectiveStatus = "BLOCKED";
    } else if (project.state === "WAITING_AUTHORIZATION") {
      effectiveStatus = "WAITING_AUTHORIZATION";
    }
  }

  const authorityId = grant
    ? grant.checkpointDue
      ? "zaicode.auditAutopilot.authorityCheckpoint"
      : "zaicode.auditAutopilot.authorityPlain"
    : intent === "ON"
      ? "zaicode.auditAutopilot.authorityNoneWaiting"
      : "zaicode.auditAutopilot.authorityNone";
  const authorityValues = grant ? { source: grant.authoritySource, scope: grant.scope } : undefined;
  const authority = grant
    ? `${grant.authoritySource} (${grant.scope})${grant.checkpointDue ? " [checkpoint due]" : ""}`
    : intent === "ON"
      ? "None (WAITING_AUTHORIZATION)"
      : "None";

  const currentIterationId = project && project.iteration > 0 ? "zaicode.auditAutopilot.iterationN" : "zaicode.auditAutopilot.currentIterationNone";
  const currentIterationValues = project && project.iteration > 0 ? { n: project.iteration } : undefined;
  const currentIteration = project && project.iteration > 0 ? `iteration ${project.iteration}` : "none";

  const detail = project?.campaignId ? (details.find((d) => d.campaignId === project.campaignId) ?? null) : null;
  let currentStageId: string = "zaicode.auditAutopilot.stageIdle";
  let currentStageValues: Record<string, string | number> | undefined;
  let currentStage = "Idle / Not started";
  if (effectiveStatus === "WAITING_AUTHORIZATION") {
    currentStageId = "zaicode.auditAutopilot.stageWaitingAuth"; currentStage = "Waiting for operator authorization";
  } else if (effectiveStatus === "STOPPED") {
    currentStageId = "zaicode.auditAutopilot.stageStopped"; currentStage = "Stopped";
  } else if (effectiveStatus === "DISABLED") {
    currentStageId = "zaicode.auditAutopilot.stageDisabled"; currentStage = "Disabled (A3 toggle OFF)";
  } else if (effectiveStatus === "PAUSED") {
    currentStageId = "zaicode.auditAutopilot.stagePaused"; currentStage = "Paused";
  } else if (effectiveStatus === "WAITING_EXECUTOR") {
    const layer = project?.executorWait?.layerRel ?? "inbox";
    currentStageId = "zaicode.auditAutopilot.stageWaitingRemediation";
    currentStageValues = { layer };
    currentStage = `Waiting for SAIPEN remediation (${layer})`;
  } else if (effectiveStatus === "PUBLISHING") {
    currentStageId = "zaicode.auditAutopilot.stagePublishing"; currentStage = "Publishing combined Quick3 audit to SAIPEN";
  } else if (effectiveStatus === "RE_AUDITING") {
    currentStageId = "zaicode.auditAutopilot.stageReauditing"; currentStage = "Re-auditing new source revision";
  } else if (effectiveStatus === "QUIESCENT") {
    currentStageId = "zaicode.auditAutopilot.stageQuiescent"; currentStage = "Quiescent (converged clean)";
  } else if (effectiveStatus === "CLEAN_VERIFIED") {
    currentStageId = "zaicode.auditAutopilot.stageCleanVerified"; currentStage = "Clean verified (2 consecutive clean iterations)";
  } else if (effectiveStatus === "NO_PROGRESS") {
    currentStageId = "zaicode.auditAutopilot.stageNoProgress"; currentStage = "No progress (identical findings recurred)";
  } else if (effectiveStatus === "BLOCKED") {
    const reason = project?.stop?.reason ?? "unresolved failure";
    currentStageId = "zaicode.auditAutopilot.stageBlocked";
    currentStageValues = { reason };
    currentStage = `Blocked: ${reason}`;
  } else if (effectiveStatus === "RUNNING") {
    if (detail?.live?.jobId) {
      currentStageId = "zaicode.auditAutopilot.stageRunningJob";
      currentStageValues = { jobId: detail.live.jobId };
      currentStage = `Running Quick3 (${detail.live.jobId})`;
    } else {
      currentStageId = "zaicode.auditAutopilot.stageRunningWave"; currentStage = "Running Quick3 wave";
    }
  }

  let nextActionId: string = "zaicode.auditAutopilot.nextNone";
  let nextAction = "None";
  if (effectiveStatus === "WAITING_AUTHORIZATION") {
    nextActionId = "zaicode.auditAutopilot.nextSupplyGrant"; nextAction = "Supply operator persistent grant in SAIPEN (goal / authorize-goal)";
  } else if (effectiveStatus === "DISABLED") {
    nextActionId = "zaicode.auditAutopilot.nextToggleOn"; nextAction = "Toggle A3 Autopilot ON to start autonomous pipeline";
  } else if (effectiveStatus === "PAUSED") {
    nextActionId = "zaicode.auditAutopilot.nextResume"; nextAction = "Resume campaign";
  } else if (effectiveStatus === "STOPPED") {
    nextActionId = "zaicode.auditAutopilot.nextStopped"; nextAction = "None (campaign stopped)";
  } else if (effectiveStatus === "WAITING_EXECUTOR") {
    nextActionId = "zaicode.auditAutopilot.nextObserve"; nextAction = "Observe SAIPEN remediation worker progress";
  } else if (effectiveStatus === "PUBLISHING") {
    nextActionId = "zaicode.auditAutopilot.nextDeliver"; nextAction = "Deliver standalone Markdown into canonical audit/ inbox";
  } else if (effectiveStatus === "RE_AUDITING") {
    nextActionId = "zaicode.auditAutopilot.nextExecuteFresh"; nextAction = "Execute fresh 3-wave Quick3 against new source revision";
  } else if (effectiveStatus === "QUIESCENT") {
    nextActionId = "zaicode.auditAutopilot.nextResting"; nextAction = "Resting quiet; awaits source revision change";
  } else if (effectiveStatus === "RUNNING") {
    nextActionId = "zaicode.auditAutopilot.nextExecuteWave"; nextAction = "Execute Quick3 wave inspection";
  }

  const lastCheckpoint = campaign?.updatedAt ?? null;

  let blockerId: string | undefined;
  let blockerValues: Record<string, string | number> | undefined;
  let blocker: string | null = null;
  if (effectiveStatus === "WAITING_AUTHORIZATION") {
    blockerId = "zaicode.auditAutopilot.blockerAuthority";
    blocker = "T-424 authority dependency: missing persistent SAIPEN grant";
  } else if (project?.stop?.reason) {
    blockerId = "zaicode.auditAutopilot.blockerCodeReason";
    blockerValues = { code: project.stop.code ?? "", reason: project.stop.reason };
    blocker = project.stop.reason ? `${project.stop.code}: ${project.stop.reason}` : null;
  } else if (effectiveStatus === "BLOCKED") {
    blockerId = "zaicode.auditAutopilot.blockerBlockedByError";
    blocker = "Blocked by error";
  }

  return {
    workspaceKey,
    workspacePath,
    projectName,
    intent,
    effectiveStatus,
    effectiveStatusLabelId: ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL_ID[effectiveStatus as ZaicodeAuditAutopilotState] ?? undefined,
    effectiveStatusLabel: ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL[effectiveStatus as ZaicodeAuditAutopilotState] ?? effectiveStatus,
    authorityId,
    authorityValues,
    authority,
    campaignId: campaign?.autopilotId ?? null,
    currentIterationId,
    currentIterationValues,
    currentIteration,
    currentStageId,
    currentStageValues,
    currentStage,
    nextActionId,
    nextAction,
    lastCheckpoint,
    blockerId,
    blockerValues,
    blocker,
  };
}
