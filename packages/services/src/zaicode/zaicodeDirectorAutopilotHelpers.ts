import {
  cloneZaicodeDirectorConfig,
  directorConcurrencyCap,
  directorConcurrencyMode,
  zaicodeAuditAutopilotHoldsWorkspace,
  zaicodeAuditAutopilotRollUp,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorLifecycleRecord,
  type ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import {
  ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT,
  type ZaicodeAuditAutopilotStore,
} from "./zaicodeAuditAutopilotStore.js";
import type {
  ZaicodeAuditAutopilotAuditPort,
  ZaicodeAuditAutopilotStartInput,
} from "./zaicodeAuditAutopilotPorts.js";
import { resolveDirectorModel } from "./zaicodeDirectorModelBinding.js";
import { composeDirectorPrompt } from "./zaicodeDirectorPolicy.js";
import {
  buildCleanConclusion,
  directorConclusionInput,
  directorVerificationCycleKey,
} from "./zaicodeDirectorConclusion.js";
import {
  resolveDirectorVerificationTrust,
  type DirectorTrustContext,
  type DirectorVerificationTrust,
} from "./zaicodeDirectorEvidenceTrust.js";
import { directorStopForCampaign, type DirectorStopReason } from "./zaicodeDirectorRuntime.js";
import {
  ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
  directorCommittedCalls,
  reserveDirectorDispatches,
  resolveDirectorModelCallLimit,
} from "./zaicodeDirectorBudget.js";
import {
  admitDirectorMission,
  clearExpiredMissionCooldown,
  syncDirectorMissionPolicy,
} from "./zaicodeDirectorMission.js";

/**
 * SAIHANDOFF XXVI: only CUSTOM has a numeric limit. SAIHANDOFF XXVII §4: its
 * bound is the supported positive-integer representation, not an application
 * ceiling. UNLIMITED and ADAPTIVE declare themselves by mode instead.
 */
export function validateDirectorConcurrencyBudget(budgets: {
  concurrencyMode?: string;
  maxConcurrency?: number | null;
}): void {
  const mode = directorConcurrencyMode(
    budgets as {
      concurrencyMode?: "unlimited" | "adaptive" | "custom";
      maxConcurrency?: number | null;
    },
  );
  if (mode !== "custom") return;
  const limit = budgets.maxConcurrency;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
    throw new Error(
      "AI Director custom concurrency must be a positive whole number (safe integer)",
    );
  }
}

/** Validate and apply a live Director config update inside the campaign lock. */
export function applyDirectorConfigUpdate(
  campaign: ZaicodeAuditAutopilotCampaign,
  config: ZaicodeDirectorConfig,
  at: string,
): void {
  if (!campaign.directorConfig || !zaicodeAuditAutopilotHoldsWorkspace(campaign.state)) {
    throw new Error("Director settings can only change on an active Director campaign");
  }
  if (!config.enabled || config.mode !== campaign.mode) {
    throw new Error("Director enablement and campaign mode are fixed for the active campaign");
  }
  const expectedLimit = campaign.mode === "BOUNDED" ? campaign.maxIterations : null;
  if (config.budgets.maxIterations !== expectedLimit) {
    throw new Error("The active campaign iteration limit cannot be changed mid-campaign");
  }
  validateDirectorConcurrencyBudget(config.budgets);
  if (config.modelPolicy.fallback.mode === "fallback" && !config.modelPolicy.fallback.modelId) {
    throw new Error("AI Director fallback mode requires a concrete fallback model");
  }
  for (const project of campaign.projects) {
    const configured = config.projects.find((entry) => entry.workspaceKey === project.workspaceKey);
    if (!configured?.watching || configured.workspacePath !== project.workspacePath) {
      throw new Error(`Director project identity changed for ${project.projectName}`);
    }
    const resolution = resolveDirectorModel(config, project.workspaceKey);
    if (!resolution.modelId || resolution.failClosed) {
      throw new Error(`AI Director has no selected, fail-closed model for ${project.projectName}`);
    }
  }
  campaign.directorConfig = cloneZaicodeDirectorConfig(config);
  campaign.missionGeneration = (campaign.missionGeneration ?? 1) + 1;
  if (campaign.missionPolicy) {
    campaign.missionPolicy = syncDirectorMissionPolicy(campaign.missionPolicy, config);
  }
  if (campaign.directorBudget) {
    // SAIHANDOFF XXVI §6: a live config save must move the DURABLE unlimited
    // flag, not only the config object, or the old cap keeps refusing dispatch.
    const explicit = config.budgets.maxModelCalls;
    const hasExplicitLimit =
      typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1;
    const unbounded =
      campaign.mode === "UNTIL_CLEAN" &&
      (config.budgets.unlimitedModelCalls === true || !hasExplicitLimit);
    if (unbounded) campaign.directorBudget.unlimitedModelCalls = true;
    else delete campaign.directorBudget.unlimitedModelCalls;
    const nextLimit = resolveDirectorModelCallLimit(
      campaign.mode,
      campaign.maxIterations,
      explicit,
    );
    campaign.directorBudget.modelCallLimit = Math.max(
      nextLimit,
      directorCommittedCalls(campaign.directorBudget),
    );
  }
  campaign.updatedAt = at;
}

/** Reserve Director model-call dispatches and persist before work starts, or hard-stop. */
export function reserveDirectorCallsOrStop(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  input: {
    reservationKey: string;
    auditCampaignId: string;
    calls: number;
    isNewIteration: boolean;
    at: string;
  },
  commit: (campaign: ZaicodeAuditAutopilotCampaign, at: string) => void,
): { ok: true } | { ok: false; stopAction: string } {
  if (!campaign.directorBudget) return { ok: true };
  const reserved = reserveDirectorDispatches(campaign.directorBudget, {
    ...input,
    workspaceKey: project.workspaceKey,
    costCeiling: campaign.directorConfig?.budgets.costCeiling ?? null,
    unlimitedModelCalls: campaign.directorBudget.unlimitedModelCalls === true,
  });
  if (!reserved.reserved) {
    return {
      ok: false,
      stopAction: applyDirectorHardStop(campaign, project, reserved.reason, input.at),
    };
  }
  campaign.updatedAt = input.at;
  commit(campaign, input.at);
  return { ok: true };
}

/** Validate frozen Director config at campaign start (fail-closed). */
export function validateDirectorStartConfig(input: ZaicodeAuditAutopilotStartInput): void {
  const config = input.directorConfig;
  if (!config?.enabled) return;
  validateDirectorConcurrencyBudget(config.budgets);
  for (const project of input.projects) {
    const configured = config.projects.find(
      (entry) => entry.workspaceKey === project.workspaceKey && entry.watching,
    );
    if (!configured) {
      throw new Error(
        `AI Director project ${project.projectName} is not enabled in the frozen campaign config`,
      );
    }
    const resolution = resolveDirectorModel(config, project.workspaceKey);
    if (!resolution.modelId || resolution.failClosed) {
      throw new Error(`AI Director has no selected, fail-closed model for ${project.projectName}`);
    }
  }
}

/** Build the model policy and fingerprinted Director prompt for one Quick3 generation. */
export function buildDirectorAuditGenerationInput(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  sourceIdentity: string,
  at: string,
  extraEvidencePackages: readonly string[] = [],
): Parameters<ZaicodeAuditAutopilotAuditPort["generate"]>[1] {
  const config: ZaicodeDirectorConfig | null = campaign.directorConfig?.enabled
    ? campaign.directorConfig
    : null;
  if (!config) return undefined;
  const directorProject = config.projects.find(
    (entry) => entry.workspaceKey === project.workspaceKey,
  );
  const directorModel = resolveDirectorModel(config, project.workspaceKey);
  if (!directorProject?.watching || !directorModel.modelId || directorModel.failClosed) {
    throw new Error(
      `AI Director refused to dispatch ${project.projectName}: no watched project model is available`,
    );
  }
  const composed = composeDirectorPrompt({
    // SAIFREN pool gate: the resolved Director model decides the persona head.
    modelReference: directorModel.modelId,
    policy: config.policy,
    acceptanceCriteria: directorProject.acceptanceCriteria
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
    currentVerifiedState: [
      `A3 project state: ${project.state}`,
      `Iteration: ${project.iteration}`,
      `Consecutive clean iterations: ${project.consecutiveClean}`,
      `Previously recorded source identity: ${project.sourceIdentity ?? "none"}`,
      `Open finding ids: ${
        project.findings
          .filter((f) => !f.resolved)
          .map((f) => f.id)
          .join(", ") || "none"
      }`,
    ].join("\n"),
    evidencePackages: [
      `Current source identity: ${sourceIdentity}`,
      `Autopilot campaign: ${campaign.autopilotId}`,
      `Project workspace key: ${project.workspaceKey}`,
      // T-686 §9: a Director re-audit that is intentionally supervising
      // differently must say so, or the model cannot tell it apart from the
      // ordinary iteration that already failed.
      ...(project.strategyDirective ? [`Escalation strategy: ${project.strategyDirective}`] : []),
      ...extraEvidencePackages,
    ],
    composedAt: at,
  });
  return {
    modelPolicy: directorModel.policy,
    directorPrompt: { text: composed.text, binding: composed.binding },
  };
}

/** Check whether Director guards allow opening another Quick3 audit for `project`. */
export function evaluateDirectorDispatchGate(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  requiredCalls: number,
  globalOpenIterations = 0,
  adaptiveCapacity: number | null = null,
): DirectorStopReason | null {
  const config = campaign.directorConfig;
  if (!config?.enabled) return null;
  try {
    validateDirectorConcurrencyBudget(config.budgets);
  } catch {
    return "WAITING_FOR_AUDIT_SLOT";
  }
  return directorStopForCampaign(
    campaign,
    project,
    requiredCalls,
    globalOpenIterations,
    adaptiveCapacity,
  );
}

/**
 * Count open Director audit iterations across every durable campaign.
 *
 * A lease is the admission authority; this count is the cheap pre-check that
 * keeps a campaign from asking for a slot it already knows is unavailable.
 */
export function countGlobalOpenAuditIterations(
  store: ZaicodeAuditAutopilotStore,
  campaign: ZaicodeAuditAutopilotCampaign,
): number {
  const auditing = (entry: ZaicodeAuditAutopilotProject) =>
    (entry.campaignId !== null || entry.directorDirectReview != null) && entry.state === "RUNNING";
  let total = campaign.projects.filter(auditing).length;
  for (const other of store.list()) {
    if (other.autopilotId === campaign.autopilotId || other.directorConfig?.enabled !== true)
      continue;
    if (other.state !== "RUNNING" && other.state !== "WAITING_EXECUTOR") continue;
    total += other.projects.filter(auditing).length;
  }
  return total;
}

/**
 * Whether the Host admits one Director DIRECT REVIEW job: the live campaign
 * still holds this review as the project's intent. A read-only review needs no
 * SAIPEN repair grant (T-784): the mission policy and the Director budget
 * authorize its model call, and a corrective handoff it leads to is gated by
 * the grant at delivery. Requiring a recorded grant here refused the first
 * review of every fresh campaign (the grant is recorded at the first repair
 * check, which comes later), so a plain A3 audit ran in its place.
 */
export function directorDirectReviewAdmitted(
  campaign: ZaicodeAuditAutopilotCampaign | null,
  workspaceKey: string,
  reviewId: string,
): boolean {
  const project = campaign?.projects.find((entry) => entry.workspaceKey === workspaceKey);
  return Boolean(
    campaign &&
      campaign.state !== "STOPPED" &&
      campaign.state !== "PAUSED" &&
      !campaign.missionPolicy?.revokedAt &&
      project?.state === "RUNNING" &&
      project.autopilotEnabled !== false &&
      project.directorDirectReview?.reviewId === reviewId,
  );
}

/**
 * Decide one Director dispatch and, when allowed, reserve a global slot.
 *
 * `action` means the caller must surface the wait/stop; `leaseId` means the
 * caller owns a reserved slot and must pass it to audit generation.
 */
export function decideDirectorDispatch(
  store: ZaicodeAuditAutopilotStore,
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  at: string,
  requiredCalls = ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
  adaptiveCapacity: number | null = null,
): { action: string } | { leaseId: string | null } {
  // Enforce Host-owned multiday mission policy before any paid dispatch (R013).
  if (campaign.directorConfig?.enabled && campaign.missionPolicy) {
    campaign.missionPolicy = clearExpiredMissionCooldown(campaign.missionPolicy, at);
    const mission = admitDirectorMission({
      policy: campaign.missionPolicy,
      budget: campaign.directorBudget ?? {
        modelCallsUsed: 0,
        modelCallLimit: ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
        costKnown: false,
        cost: null,
      },
      nowIso: at,
      requiredCalls,
    });
    if (!mission.allowed) {
      if (mission.reason === "PROVIDER_COOLDOWN") {
        project.directorStopReason = "WAITING_RESOURCE";
        return {
          action: `${project.projectName}: waiting (PROVIDER_COOLDOWN until ${mission.nextEligibleAt ?? "unknown"})`,
        };
      }
      if (mission.reason === "REVOKED") {
        project.directorStopReason = "OPERATOR_STOPPED";
        return { action: `${project.projectName}: dispatch blocked (MISSION_REVOKED)` };
      }
      const mappedReason: DirectorStopReason =
        mission.reason === "COST_CEILING"
          ? "COST_CEILING"
          : mission.reason === "CALL_CEILING"
            ? "MODEL_CALL_LIMIT"
            : "ITERATION_LIMIT";
      return { action: applyDirectorHardStop(campaign, project, mappedReason, at) };
    }
  }
  const gate = evaluateDirectorDispatchGate(
    campaign,
    project,
    requiredCalls,
    countGlobalOpenAuditIterations(store, campaign),
    adaptiveCapacity,
  );
  if (gate === "WAITING_FOR_AUDIT_SLOT" || gate === "WAITING_FOR_EXECUTOR") {
    project.directorStopReason = gate;
    return { action: `${project.projectName}: waiting (${gate})` };
  }
  if (
    gate === "MODEL_CALL_LIMIT" ||
    gate === "COST_CEILING" ||
    gate === "ITERATION_LIMIT" ||
    gate === "NO_PROGRESS"
  ) {
    return { action: applyDirectorHardStop(campaign, project, gate, at) };
  }
  if (gate !== null) {
    project.directorStopReason = gate;
    return { action: `${project.projectName}: dispatch blocked (${gate})` };
  }
  project.directorStopReason = null;
  if (campaign.directorConfig?.enabled !== true) return { leaseId: null };
  // Counting was the check; this mkdir is the act. It is atomic across
  // campaigns and Host instances, so two projects cannot both take the last slot.
  // SAIHANDOFF XXVII §5: the sampled ADAPTIVE capacity is the same fact at the
  // gate and at the lease boundary; passing only the static budget here let a
  // resource-aware campaign admit against the wrong number.
  const acquired = store.acquireAuditSlot({
    autopilotId: campaign.autopilotId,
    workspaceKey: project.workspaceKey,
    capacity: directorConcurrencyCap(campaign.directorConfig.budgets, adaptiveCapacity),
    at,
  });
  if (!acquired.acquired) {
    project.directorStopReason = "WAITING_FOR_AUDIT_SLOT";
    return { action: `${project.projectName}: waiting (WAITING_FOR_AUDIT_SLOT)` };
  }
  return { leaseId: acquired.lease.leaseId };
}

/**
 * Persist one Director lifecycle event to the immutable NDJSON log while keeping
 * `campaign.directorEvents` bounded for fast campaign.json writes and RPC loads (P1).
 */
export function appendBoundedDirectorEvent(
  store: ZaicodeAuditAutopilotStore,
  campaign: ZaicodeAuditAutopilotCampaign,
  record: ZaicodeDirectorLifecycleRecord,
  options: { journal?: boolean } = {},
): void {
  if (options.journal !== false) store.appendDirectorEvent?.(campaign.autopilotId, record);
  campaign.directorEvents ??= [];
  if (!campaign.directorEvents.some((entry) => entry.key === record.key)) {
    campaign.directorEvents.push(record);
    campaign.directorEventsTotal = Math.max(
      (campaign.directorEventsTotal ?? campaign.directorEvents.length - 1) + 1,
      campaign.directorEvents.length,
    );
    if (campaign.directorEvents.length > ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT) {
      campaign.directorEvents = campaign.directorEvents.slice(-ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT);
    }
  }
}

/** Transition a converged/quiescent project back to RUNNING when a new completion fact is admitted (D2). */
export function reopenProjectForDirectorReview(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  at: string,
): void {
  // A parked project is reopened by new work or by the operator: its source
  // gets its corrective handoffs again instead of parking on the first one.
  if (project.stop) project.directReviewDeliveryFailures = 0;
  project.state = "RUNNING";
  project.consecutiveClean = 0;
  // Reset per-task no-change recovery budget when independent new work begins (SAIHANDOFF §16).
  project.noChangeRecoveries = 0;
  project.incompleteDirectReviews = 0;
  project.incompleteDirectReviewSource = null;
  project.stop = null;
  project.directorConclusionStatus = null;
  project.directorStopReason = null;
  project.watchedSourceIdentity = null;
  project.lastSourceWatchAt = null;
  campaign.directorStopReason = null;
  campaign.stop = null;
  // §11: a new review cycle fences the previous cycle's convergence evidence.
  // The reopened review must earn its own clean passes; a watching proposal
  // cannot rest on the verdict the new completion fact superseded.
  project.convergenceBaseIndex = project.iterations.length;
  project.reviewCycle = (project.reviewCycle ?? 0) + 1;
  zaicodeAuditAutopilotRollUp(campaign, at);
}

/** Convert hard Director budget/no-progress exhaustion into a durable terminal state (D5). */
export function applyDirectorHardStop(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  reason: DirectorStopReason,
  at: string,
): string {
  const detail =
    reason === "MODEL_CALL_LIMIT"
      ? `Director model-call budget exhausted (${campaign.directorBudget?.modelCallsUsed ?? 0}/${campaign.directorBudget?.modelCallLimit ?? 0})`
      : reason === "COST_CEILING"
        ? `Director cost ceiling reached (${campaign.directorBudget?.costActual ?? campaign.directorBudget?.cost ?? 0}/${campaign.directorConfig?.budgets.costCeiling ?? 0})`
        : reason === "NO_PROGRESS"
          ? "Director stopped: identical verified findings persisted across consecutive post-remediation audits"
          : `Director stop condition reached (${reason})`;
  project.state = reason === "NO_PROGRESS" ? "NO_PROGRESS" : "STOPPED";
  project.stop = {
    by: reason === "NO_PROGRESS" ? "no_progress" : "limit",
    code: reason === "NO_PROGRESS" ? "NO_PROGRESS" : "ITERATION_LIMIT",
    reason: `${reason}: ${detail}`,
    at,
  };
  if (reason === "NO_PROGRESS") {
    // The no-progress verdict is a fact about the audited bytes, not about
    // every future edit. Keep the generation it covered so the dormant watch
    // can tell an external change from the same tree being re-audited.
    project.watchedSourceIdentity =
      project.sourceIdentity ??
      project.iterations.at(-1)?.completedSourceIdentity ??
      project.iterations.at(-1)?.sourceIdentity ??
      null;
    project.lastSourceWatchAt = null;
  }
  project.directorStopReason = reason;
  campaign.directorStopReason = reason;
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return `${project.projectName}: stopped (${reason})`;
}

/**
 * Evaluate and persist an honest Director conclusion after two distinct clean passes.
 * If required objective verification evidence is absent (D3), refuses CLEAN_VERIFIED
 * and parks the project with the exact unverified reason.
 */
export function applyDirectorCleanConclusion(
  store: ZaicodeAuditAutopilotStore,
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  at: string,
  verification?: ZaicodeDirectorVerificationReceipt | null,
  trust?: DirectorVerificationTrust | null,
  observedSource?: string | null,
  certifyRunningProject = false,
): ZaicodeDirectorLifecycleRecord | null {
  if (verification) project.verificationReceipt = verification;
  const record = buildCleanConclusion(campaign, project, at, verification, trust, observedSource);
  if (!record) {
    project.directorConclusionStatus = null;
    if (project.state === "CLEAN_VERIFIED" || project.state === "QUIESCENT") {
      project.state = "RUNNING";
      project.stop = null;
      project.consecutiveClean = 0;
      project.watchedSourceIdentity = null;
      project.lastSourceWatchAt = null;
      // The published lifecycle must follow the reopened state as well: a
      // project whose certification no longer holds is inspecting again, not
      // watching a verified revision.
      project.directorLifecycle = {
        stage: "INSPECTING_SOURCE",
        detail: "The recorded verification no longer certifies the current source; re-examining it",
        updatedAt: at,
        nextAction: "Investigate the current source and record objective findings",
      };
      zaicodeAuditAutopilotRollUp(campaign, at);
    }
    return null;
  }
  appendBoundedDirectorEvent(store, campaign, record);
  const status =
    record.conclusionStatus ??
    (record.state === "CLEAN_VERIFIED" ? "CLEAN_VERIFIED" : "VERIFICATION_PENDING");
  project.directorConclusionStatus = status;
  // SAIHANDOFF-6 §3 (T-686): record what the certification covered so the
  // Host can tell a genuinely new reason to re-verify from a redundant one.
  // Criteria or handback changes after this point are new evidence and are
  // never swallowed by the clean-audit storm guard.
  const certifiedCriteria = (
    campaign.directorConfig?.projects.find((entry) => entry.workspaceKey === project.workspaceKey)
      ?.acceptanceCriteria ?? ""
  )
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  if (status === "CLEAN_VERIFIED") {
    project.conclusionInputKey = directorConclusionInput(project);
    project.conclusionCriteria = certifiedCriteria;
    project.conclusionHandbackId = project.lastExecutorHandbackId ?? null;
    // The certification is bound to one source generation. Record it so the
    // dormant watch can reopen supervision when the workspace moves later.
    project.watchedSourceIdentity = record.sourceHead;
    project.lastSourceWatchAt = null;
    if (certifyRunningProject && project.state === "RUNNING") {
      project.state = "CLEAN_VERIFIED";
      project.stop = { by: "converged", code: "CONVERGED", reason: record.evidence[0]!, at };
      zaicodeAuditAutopilotRollUp(campaign, at);
    }
    // SAIHANDOFF-14 §15 (T-686): a REMEDIATION_UNVERIFIED park means only that
    // the trusted receipt had not landed when this conclusion was first
    // evaluated. The same evaluation that parked the project owns lifting it:
    // now that it certifies CLEAN_VERIFIED for the current source, restore the
    // converged state the park interrupted instead of waiting for an operator.
    if (project.state === "BLOCKED" && project.stop?.code === "REMEDIATION_UNVERIFIED") {
      project.state = "CLEAN_VERIFIED";
      project.stop = null;
      project.directorStopReason = null;
      if (!campaign.projects.some((entry) => entry !== project && entry.directorStopReason)) {
        campaign.directorStopReason = null;
      }
      zaicodeAuditAutopilotRollUp(campaign, at);
    }
    // SAIHANDOFF XXIX §4 step 11: the canonical conclusion is the verified
    // watching state. Without this, the project state converged while its
    // published lifecycle stayed at REQUESTING_DIRECTOR_DECISION forever --
    // the operator sees a Director that "keeps deciding" after it already
    // finished, and no converged project is watched by the tick loop any more.
    if (project.state === "CLEAN_VERIFIED") {
      project.directorLifecycle = {
        stage: "VERIFIED_WATCHING",
        detail: `Canonical conclusion CLEAN_VERIFIED on source ${observedSource ?? verification?.sourceIdentity ?? record.evidence[0]}; watching for new evidence`,
        updatedAt: at,
        nextAction: "Reopen investigation only on a genuine new source or completion event",
      };
    }
  } else {
    project.conclusionCriteria = null;
    project.conclusionHandbackId = null;
  }
  if (
    status !== "CLEAN_VERIFIED" &&
    (project.state === "CLEAN_VERIFIED" || (certifyRunningProject && project.state === "RUNNING"))
  ) {
    project.state = "BLOCKED";
    project.stop = {
      by: "blocked",
      code: "REMEDIATION_UNVERIFIED",
      reason: `${status}: ${record.evidence[1] ?? record.evidence[0] ?? "verification evidence missing"}`,
      at,
    };
    project.directorStopReason = status;
    campaign.directorStopReason = status;
    zaicodeAuditAutopilotRollUp(campaign, at);
  }
  return record;
}

/** Resolve latest verification receipt for `project` and apply the honest conclusion. */
export async function resolveAndApplyDirectorConclusion(
  store: ZaicodeAuditAutopilotStore,
  readVerificationEvidence:
    | ((
        workspacePath: string,
        sourceIdentity: string,
      ) => Promise<ZaicodeDirectorVerificationReceipt | null>)
    | undefined,
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  at: string,
  trust?: {
    resolve?: (
      claim: ZaicodeDirectorVerificationReceipt | null,
      context: DirectorTrustContext,
    ) => Promise<DirectorVerificationTrust>;
    receiptsRoot?: string | null;
    observedSource?: string | null;
    certifyRunningProject?: boolean;
  },
): Promise<ZaicodeDirectorLifecycleRecord | null> {
  const { receipt, evidenceTrust } = await readDirectorConclusionEvidence(
    readVerificationEvidence,
    campaign,
    project,
    trust,
  );
  return applyDirectorCleanConclusion(
    store,
    campaign,
    project,
    at,
    receipt,
    evidenceTrust,
    trust?.observedSource,
    trust?.certifyRunningProject,
  );
}

export async function readDirectorConclusionEvidence(
  readVerificationEvidence: Parameters<typeof resolveAndApplyDirectorConclusion>[1],
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  trust: Parameters<typeof resolveAndApplyDirectorConclusion>[5],
) {
  const savedSource =
    project.sourceIdentity ??
    project.iterations.at(-1)?.completedSourceIdentity ??
    project.iterations.at(-1)?.sourceIdentity ??
    "";
  const sourceId = trust?.observedSource === undefined ? savedSource : (trust.observedSource ?? "");
  const receipt =
    readVerificationEvidence && sourceId
      ? await readVerificationEvidence(project.workspacePath, sourceId).catch(() => null)
      : (project.verificationReceipt ?? null);
  const projectConfig = campaign.directorConfig?.projects.find(
    (entry) => entry.workspaceKey === project.workspaceKey,
  );
  const requiredCriteria = (projectConfig?.acceptanceCriteria ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const resolver = trust?.resolve ?? resolveDirectorVerificationTrust;
  const cycleKey = directorVerificationCycleKey(campaign, project);
  const usesDirectProof = project.directReviewPasses?.some(
    (pass) => pass.cycleKey === cycleKey && pass.sourceIdentity === sourceId,
  );
  const evidenceTrust = await resolver(receipt, {
    workspacePath: project.workspacePath,
    sourceIdentity: sourceId,
    receiptsRoot: trust?.receiptsRoot ?? null,
    requiredCriteria,
    ...(usesDirectProof ? { verificationCycleKey: cycleKey } : {}),
  }).catch(() => null);
  return { receipt, evidenceTrust };
}
