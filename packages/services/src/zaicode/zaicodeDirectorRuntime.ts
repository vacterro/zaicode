/**
 * Director runtime decisions (T-598 / SRC-441; hardened for SAIHANDOFF-11 D1-D5).
 *
 * Pure machine-fact evaluators called by `ZaicodeAuditAutopilotService` inside
 * its single campaign lock. Never dispatches, writes, or fabricates positive
 * verification evidence.
 */

import { directorConcurrencyCap, type ZaicodeDirectorConcurrencyMode } from "@zcode/shared";
import type {
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditAutopilotProject,
  ZaicodeDirectorLifecycleKind,
  ZaicodeDirectorLifecycleRecord,
  ZaicodeDirectorTriggers,
} from "@zcode/shared";
import {
  ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
  directorCommittedCalls,
  resolveDirectorModelCallLimit,
} from "./zaicodeDirectorBudget.js";

export {
  buildCleanConclusion,
  cleanVerification,
  evaluateDirectorCompletion,
  type CleanPass,
  type DirectorCompletionEvidence,
  type DirectorCompletionVerdict,
  type DirectorWorkType,
} from "./zaicodeDirectorConclusion.js";

/** Stable exactly-once key bound to event origin, workspace, campaign, source and scope identity. */
export function lifecycleRecordKey(event: {
  kind: ZaicodeDirectorLifecycleKind;
  workspaceKey: string;
  sourceIdentity: string | null;
  eventId: string;
  campaignId?: string | null;
  goalGeneration?: string | null;
  ticketId?: string | null;
}): string {
  const parts = [
    event.kind,
    event.workspaceKey,
    ...(event.campaignId ? [`camp:${event.campaignId}`] : []),
    ...(event.kind === "EXECUTOR_HAND_BACK" ? [] : [event.sourceIdentity ?? "unknown-source"]),
    event.eventId,
    ...(event.goalGeneration ? [`goal:${event.goalGeneration}`] : []),
    ...(event.ticketId ? [`ticket:${event.ticketId}`] : []),
  ];
  return parts.join("|");
}

export function triggerAllows(
  triggers: ZaicodeDirectorTriggers | undefined,
  kind: ZaicodeDirectorLifecycleKind,
): boolean {
  const policy = triggers ?? {
    onGoalVerifiedComplete: true,
    onTicketCompleted: true,
    onExecutorHandback: true,
    manualReaudit: true,
  };
  switch (kind) {
    case "GOAL_VERIFIED_COMPLETE":
      return policy.onGoalVerifiedComplete;
    case "GOAL_CLAIMED_COMPLETE":
      return policy.onGoalClaimedComplete ?? policy.onGoalVerifiedComplete;
    case "TICKET_TERMINAL":
      return policy.onTicketCompleted;
    case "JOB_TERMINAL":
      return policy.onJobTerminal ?? policy.onExecutorHandback;
    case "EXECUTOR_HAND_BACK":
    case "REMEDIATION_COMPLETED":
      return policy.onExecutorHandback;
    case "NEW_VERIFIED_SOURCE":
    case "NEW_VERIFIED_BUILD":
    case "OPERATOR_REQUESTED_REVIEW":
      return policy.manualReaudit;
  }
}

export interface LifecycleAdmissionEvent {
  eventId: string;
  at: string;
  kind: ZaicodeDirectorLifecycleKind;
  workspaceKey: string;
  sourceIdentity: string | null;
  evidence: readonly string[];
  campaignId?: string | null;
  goalGeneration?: string | null;
  ticketId?: string | null;
  outcome?: string | null;
  sourceOrigin?: "job_queue" | "saipen_ticket" | "goal_ledger" | "remediation" | "operator" | "build";
  /** Authentic executor session/handback context captured from the Host event (SAIHANDOFF §§6, 9). */
  executorSessionId?: string | null;
  executorReplyId?: string | null;
  executorReplySummary?: string | null;
  executorReplyFinal?: boolean;
  executorGoalBound?: boolean;
  goalSummary?: string | null;
}

export interface LifecycleAdmission {
  admitted: boolean;
  reason: string;
  record: ZaicodeDirectorLifecycleRecord | null;
  scheduleReview: boolean;
}

/**
 * Only genuine campaign-wide operator controls stop event admission across all
 * projects. Aggregate labels such as `WAITING_AUTHORIZATION` or `BLOCKED` can
 * come from an unrelated sibling project and must NEVER suppress a healthy
 * sibling's completion events (SAIHANDOFF §7).
 */
const NON_ADMITTABLE_STATES = new Set(["STOPPED", "PAUSED"]);
const NON_REOPENABLE_PROJECT_STATES = new Set([
  "STOPPED",
  "PAUSED",
  "WAITING_AUTHORIZATION",
  "BLOCKED",
  "NO_PROGRESS",
]);

/**
 * One authoritative admission per durable fact. Re-delivery of the same
 * terminal event returns the existing record and never opens a second review.
 */
export function admitLifecycleEvent(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  event: LifecycleAdmissionEvent,
  options?: { alreadyAdmittedKey?: (key: string) => boolean },
): LifecycleAdmission {
  const key = lifecycleRecordKey(event);
  const existing = campaign.directorEvents?.find((record) => record.key === key) ?? null;
  if (existing || options?.alreadyAdmittedKey?.(key)) {
    return {
      admitted: false,
      reason: "this completion event was already admitted",
      record: existing,
      scheduleReview: false,
    };
  }
  const config = campaign.directorConfig;
  if (!config?.enabled) {
    return { admitted: false, reason: "campaign is not a Director campaign", record: null, scheduleReview: false };
  }
  if (NON_ADMITTABLE_STATES.has(campaign.state) || campaign.missionPolicy?.revokedAt) {
    return {
      admitted: false,
      reason: campaign.missionPolicy?.revokedAt ? "campaign mission authority is revoked" : `campaign is ${campaign.state}`,
      record: null,
      scheduleReview: false,
    };
  }
  const recoverableBlocked =
    project.state === "BLOCKED" &&
    project.stop?.code === "AUDIT_INCOMPLETE" &&
    event.kind === "OPERATOR_REQUESTED_REVIEW";
  if (project.autopilotEnabled === false || (NON_REOPENABLE_PROJECT_STATES.has(project.state) && !recoverableBlocked)) {
    return { admitted: false, reason: `project is ${project.state}`, record: null, scheduleReview: false };
  }
  if (!triggerAllows(config.triggers, event.kind)) {
    return { admitted: false, reason: "this completion trigger is disabled", record: null, scheduleReview: false };
  }
  const watched = config.projects.find((entry) => entry.workspaceKey === event.workspaceKey);
  if (!watched?.watching) {
    return { admitted: false, reason: "project is not watched by this Director campaign", record: null, scheduleReview: false };
  }
  const failedOutcome =
    typeof event.outcome === "string" &&
    event.outcome.length > 0 &&
    event.outcome !== "succeeded" &&
    event.outcome !== "completed";
  // SAIHANDOFF-12 §6: a converged project must not keep presenting an old
  // certification as if it described the current source. A failed executor turn
  // is not completion evidence and never rebinds or claims a handback, but
  // when the source it observed no longer matches the revision the mission
  // actually certified, the stale verdict is inapplicable to the current
  // source and the review reopens so the campaign re-earns its conclusion.
  const certifiedSource = project.iterations
    .slice(project.convergenceBaseIndex ?? 0)
    .findLast((iteration) => iteration.outcome === "clean" && Boolean(iteration.combinedSha256))
    ?.completedSourceIdentity ?? null;
  const observedSource = event.sourceIdentity ?? null;
  const sourceMoved = Boolean(observedSource && certifiedSource &&
    observedSource !== certifiedSource && observedSource !== "unknown" &&
    !observedSource.startsWith("partial:"));
  const reopenable =
    (project.state === "CLEAN_VERIFIED" || project.state === "QUIESCENT") &&
    project.campaignId === null &&
    (!failedOutcome || sourceMoved);
  return {
    admitted: true,
    reason: project.campaignId !== null
      ? "completion fact recorded against the open review"
      : reopenable
        ? failedOutcome
          ? "the certified revision no longer describes the current source; review reopened"
          : "one Director review admitted and scheduled"
        : failedOutcome
          ? "non-success outcome recorded without opening a new review"
          : "one Director review admitted",
    scheduleReview: reopenable,
    record: {
      id: event.eventId,
      at: event.at,
      kind: event.kind,
      key,
      project: project.projectName,
      workspaceKey: project.workspaceKey,
      state: failedOutcome ? "WAITING_FOR_EXECUTOR" : "READY_FOR_REVIEW",
      stage: null,
      sourceHead: event.sourceIdentity ?? "",
      modelIdentity: null,
      policyFingerprint: null,
      evidence: [...event.evidence],
      ...(event.sourceOrigin ? { sourceOrigin: event.sourceOrigin } : {}),
      ...(event.goalGeneration !== undefined ? { goalGeneration: event.goalGeneration } : {}),
      ...(event.ticketId !== undefined ? { ticketId: event.ticketId } : {}),
    },
  };
}

export type DirectorStopReason =
  | "NONE"
  | "WAITING_FOR_EXECUTOR"
  | "WAITING_FOR_AUDIT_SLOT"
  | "WAITING_AUTHORIZATION"
  | "OPERATOR_STOPPED"
  | "HARD_WAIT"
  | "MODEL_CALL_LIMIT"
  | "ITERATION_LIMIT"
  | "COST_CEILING"
  | "NO_PROGRESS"
  | "SOURCE_DRIFT";

export interface DirectorStopInput {
  operatorStopped: boolean;
  hardWait: boolean;
  waitingAuthorization?: boolean;
  executorWorking?: boolean;
  remediationCompleted?: boolean;
  modelCallsUsed: number;
  modelCallLimit: number;
  unlimitedModelCalls?: boolean;
  nextDispatchCost?: number;
  costKnown: boolean;
  cost: number | null;
  costCeiling: number | null;
  iteration: number;
  maxIterations: number | null;
  openIterations: number;
  maxConcurrency: number;
  /** UNLIMITED / ADAPTIVE / CUSTOM; absent means legacy (migrated below). */
  concurrencyMode?: ZaicodeDirectorConcurrencyMode;
  /** Live resource-derived capacity for ADAPTIVE; null means no pressure cap. */
  adaptiveCapacity?: number | null;
  /** Open audit iterations across every Director campaign; the cap is global. */
  globalOpenIterations?: number;
  lastFindingIds: readonly string[];
  currentFindingIds: readonly string[];
  /**
   * T-686 §9: the shared ladder already chose a materially different strategy
   * for the next iteration (`project.strategyDirective` is set). Identical
   * findings then mean "supervise differently", not "stop": a NO_PROGRESS stop
   * here would discard a rung that has not run yet. Exhaustion is owned by the
   * shared transition, which parks the project itself when no rung remains.
   */
  escalationActive?: boolean;
}

/** Host-side guards; the model cannot override any of these facts. */
export function evaluateDirectorStop(input: DirectorStopInput): DirectorStopReason {
  if (input.operatorStopped) return "OPERATOR_STOPPED";
  if (input.hardWait) return "HARD_WAIT";
  if (input.waitingAuthorization) return "WAITING_AUTHORIZATION";
  const needed = input.nextDispatchCost ?? 1;
  if (
    !input.unlimitedModelCalls &&
    (input.modelCallsUsed >= input.modelCallLimit || input.modelCallsUsed + needed > input.modelCallLimit)
  ) {
    return "MODEL_CALL_LIMIT";
  }
  if (input.costCeiling !== null && input.costKnown && input.cost !== null && input.cost >= input.costCeiling) {
    return "COST_CEILING";
  }
  if (input.maxIterations !== null && input.iteration >= input.maxIterations) return "ITERATION_LIMIT";
  const last = new Set(input.lastFindingIds);
  if (
    !input.escalationActive &&
    !input.executorWorking &&
    input.remediationCompleted !== false &&
    input.currentFindingIds.length > 0 &&
    input.currentFindingIds.length === input.lastFindingIds.length &&
    input.currentFindingIds.every((id) => last.has(id))
  ) {
    return "NO_PROGRESS";
  }
  // SAIHANDOFF XXVI: unlimited is the default, so there is no fixed ceiling to
  // wait behind. Only an explicit CUSTOM limit (or live ADAPTIVE pressure) can
  // make this a real, explainable admission wait.
  const effectiveCap = directorConcurrencyCap(
    { concurrencyMode: input.concurrencyMode, maxConcurrency: input.maxConcurrency },
    input.adaptiveCapacity ?? null,
  );
  if (effectiveCap !== null && Math.max(input.openIterations, input.globalOpenIterations ?? 0) >= effectiveCap) {
    return "WAITING_FOR_AUDIT_SLOT";
  }
  if (input.executorWorking) return "WAITING_FOR_EXECUTOR";
  return "NONE";
}

/** A safe default for UNTIL_CLEAN: bounded, not infinite paid dispatch. */
export function defaultModelCallLimit(mode: "UNTIL_CLEAN" | "BOUNDED", maxIterations: number | null): number {
  return resolveDirectorModelCallLimit(mode, maxIterations);
}

/** Extract consecutive post-remediation finding sets from real A3 project history (D5). */
export function extractConsecutiveFindingIds(project: ZaicodeAuditAutopilotProject): {
  lastFindingIds: string[];
  currentFindingIds: string[];
  remediationCompleted: boolean;
} {
  const closed = project.iterations.filter((iteration) => iteration.outcome !== "open");
  if (closed.length < 2) {
    return { lastFindingIds: [], currentFindingIds: [], remediationCompleted: false };
  }
  const previous = closed.at(-2)!;
  const latest = closed.at(-1)!;
  const remediationCompleted =
    previous.remediationApplied ||
    previous.outcomeCode === "REMEDIATION_DELEGATED" ||
    previous.outcomeCode === "DEFECTS_REPAIRED";
  return {
    lastFindingIds: [...previous.findingIds].sort(),
    currentFindingIds: [...latest.findingIds].sort(),
    remediationCompleted,
  };
}

/** Compute the Director-specific stop/wait reason from the campaign's own durable facts (D5). */
export function directorStopForCampaign(
  campaign: ZaicodeAuditAutopilotCampaign,
  project?: ZaicodeAuditAutopilotProject,
  nextDispatchCost = ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
  globalOpenIterations = 0,
  adaptiveCapacity: number | null = null,
): DirectorStopReason | null {
  const config = campaign.directorConfig;
  const budget = campaign.directorBudget;
  if (!config?.enabled || !budget) return null;
  const target = project ?? campaign.projects.find((entry) => entry.state === "RUNNING") ?? campaign.projects[0];
  const findings = target
    ? extractConsecutiveFindingIds(target)
    : { lastFindingIds: [], currentFindingIds: [], remediationCompleted: false };
  const reason = evaluateDirectorStop({
    operatorStopped: campaign.state === "STOPPED" && campaign.stop?.by === "operator",
    hardWait: campaign.state === "STOPPED" && campaign.stop?.by === "blocked",
    waitingAuthorization:
      campaign.state === "WAITING_AUTHORIZATION" || target?.state === "WAITING_AUTHORIZATION",
    executorWorking: target?.state === "WAITING_EXECUTOR",
    remediationCompleted: findings.remediationCompleted,
    modelCallsUsed: directorCommittedCalls(budget),
    modelCallLimit: budget.modelCallLimit,
    unlimitedModelCalls: budget.unlimitedModelCalls === true,
    nextDispatchCost,
    costKnown: budget.costKnown,
    cost: budget.costActual ?? budget.cost,
    costCeiling: config.budgets.costCeiling,
    iteration: target ? target.iteration : Math.max(...campaign.projects.map((entry) => entry.iteration), 0),
    maxIterations: campaign.maxIterations,
    openIterations: campaign.projects.filter((entry) => entry.campaignId !== null).length,
    maxConcurrency: config.budgets.maxConcurrency,
    concurrencyMode: config.budgets.concurrencyMode,
    adaptiveCapacity,
    globalOpenIterations,
    lastFindingIds: findings.lastFindingIds,
    currentFindingIds: findings.currentFindingIds,
    escalationActive: Boolean(target?.strategyDirective),
  });
  return reason === "NONE" ? null : reason;
}
