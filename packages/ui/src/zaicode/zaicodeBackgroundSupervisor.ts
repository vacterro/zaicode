/* eslint-disable max-lines -- T-505 single background supervisor coordinates all automatic dispatch categories and status projection. */
import { useEffect } from "react";
import { logger } from "@/logger.js";
import { useZaicodeHomeProjects } from "./home/ZaicodeHomeFleet.js";
import { useZaicodeSessionBriefs, type ZaicodeSessionBrief } from "./zaicodeContinue.js";
import { useZaicodeAutoGoal, zaicodeAutoGoalEnabled } from "./zaicodeAutoGoal.js";
import { useZaicodeRetryLedger, isZaicodeQuotaWall, zaicodeRetryLimit } from "./zaicodeRetryPolicy.js";
import { useZaicodeLiveRuns } from "./zaicodeLiveRuns.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { type ZaicodeSubOutboxSnapshot, getZaicodeSubOutboxSnapshot } from "./useZaicodeSubOutbox.js";
import { resolveWorkspaceKey } from "@zcode/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { zaicodeOutboxCollectGuard, type ZaicodeOutboxCollectGuard } from "./zaicodeSubOutbox.js";
import {
  claimZaicodeRecovery,
  releaseZaicodeRecovery,
  zaicodeRecoveryClaimed,
  currentZaicodeRetrySafety,
  type ZaicodeQueueRetryEpisode,
} from "./zaicodeRetrySafety.js";
import {
  decideZaicodeQueuePromotion,
  dispatchZaicodeReplayRecovery,
  planZaicodeReplayRecovery,
  isZaicodeReplayRecoverySend,
  zaicodeReplayRecoveryAllowsContinuation,
} from "./zaicodeReplayRecovery.js";
import { isZaicodeCutOffForRecovery } from "./zaicodeTurnRetryWatch.js";
import { pickZaicodeBackgroundQueueRetrySessions } from "./zaicodeQueueRetryWatch.js";
import {
  zaicodeGoalContinuationAllowed,
  zaicodeGoalRestoredOpportunity,
  claimZaicodeGoalContinuation,
  zaicodeGoalSawRunning,
  spendZaicodeGoalSawRunning,
  zaicodeGoalHandbackStands,
  zaicodeGoalHandbackKind,
  noteZaicodeGoalHandback,
  failZaicodeGoalContinuation,
  zaicodeGoalIntentId,
} from "./zaicodeGoalSupervisor.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import { zaicodeEffectiveAutoRetryFor, type ZaicodePendingRetry } from "./zaicodeRetryPolicy.js";
import { isZaicodeCleanupInProgress } from "./zaicodeCleanupFence.js";
import {
  isZaicodeAutoRetryLocal,
  isZaicodeAutoRetryStoppedForSession,
  zaicodeAutoRetryAttempts,
} from "./zaicodeAutoRetry.js";
import {
  recordZaicodeQueueResumeAttempt,
  zaicodeQueueResumeAttempts,
} from "./zaicodeQueueAutoResume.js";
import { pickZaicodeFallbackModel } from "./zaicodeModelFallback.js";
import type { ZaicodeContinueCommand, ZaicodeProjectContinueHandle } from "./zaicodeContinue.js";

/**
 * T-505: Single canonical background supervisor for ALL automatic dispatches.
 *
 * This coordinates:
 * - P0: Preserve user Stop, Pause, security and authority
 * - P1: Reconcile unresolved running execution and committed side effects
 * - P2: Resume interrupted current MAIN work when safely eligible (turn retry & crash recovery)
 * - P3: Execute previously accepted user queue items in FIFO (queue retry)
 * - P4/P5: Auto Goal continuation
 * - P6: Collect ready SubSAIPEN OUTBOX packages
 * - P7: Other eligible maintenance or discovery work
 * - P8: QUIESCENT, no pointless token consumption
 */

export type ZaicodeProjectIdleState =
  | "PRIMARY_RUNNING"
  | "PRIMARY_QUEUED"
  | "PRIMARY_RECOVERING"
  | "PRIMARY_READY_TO_CONTINUE"
  | "WAITING_RETRY"
  | "SWITCHING_ROUTE"
  | "WAITING_PROVIDER"
  | "WAITING_QUOTA_RESET"
  | "WAITING_AUTHORIZATION"
  | "WAITING_USER"
  | "BLOCKED_UNSAFE_REPLAY"
  | "BLOCKED_UNKNOWN_OUTCOME"
  | "MANUALLY_PAUSED"
  | "STOPPED"
  | "QUIESCENT_ELIGIBLE"
  | "QUIESCENT_BLOCKED"
  | "DONE"
  | "UNKNOWN";

export interface ZaicodeProjectIdleClassification {
  projectKey: string;
  state: ZaicodeProjectIdleState;
  reason: string;
  /** The MAIN session if one exists. */
  mainSessionId: string | null;
  /** Whether there is any executable primary work. */
  hasExecutablePrimaryWork: boolean;
  /** Whether a recovery is already in progress. */
  recoveryInProgress: boolean;
  /** Whether an auto goal is eligible for continuation. */
  autoGoalEligible: boolean;
  /** Whether a queue is ready to resume. */
  queueReady: boolean;
  /** Whether SubSAIPEN packages are ready for collection. */
  collectReady: boolean;
}

export type ZaicodeSessionRecoveryStatus =
  | "RUNNING"
  | "RECOVERING"
  | "WAITING_RETRY"
  | "SWITCHING_ROUTE"
  | "WAITING_PROVIDER"
  | "WAITING_QUOTA_RESET"
  | "WAITING_AUTHORIZATION"
  | "WAITING_USER"
  | "BLOCKED_UNSAFE_REPLAY"
  | "BLOCKED_UNKNOWN_OUTCOME"
  | "STOPPED_BY_USER"
  | "DONE";

function isAuthorizationRefusal(code: string | undefined, reason: string | undefined): boolean {
  const text = `${code ?? ""} ${reason ?? ""}`;
  return /policy|refus|forbidden|unauthor|401|403/i.test(text) && !/auth_?missing/i.test(text);
}

/**
 * Classify a project's true idle state based on authoritative host facts.
 * This is the single source of truth for whether automatic work may proceed.
 */
export function classifyZaicodeProjectIdle(
  projectKey: string,
  sessions: readonly ZaicodeSessionBrief[],
  projectDisabled: boolean,
  autoGoalOn: boolean,
  haltAll: boolean,
  outbox: ZaicodeSubOutboxSnapshot | null,
): ZaicodeProjectIdleClassification {
  const ownSessions = sessions.filter((s) => s.projectKey === projectKey);
  if (ownSessions.length === 0) {
    return {
      projectKey,
      state: "UNKNOWN",
      reason: "no sessions for this project",
      mainSessionId: null,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // Find MAIN session (the one with goalObjective or the newest)
  const mainSession = ownSessions.find((s) => s.goalObjective) ?? ownSessions[0];
  if (!mainSession) {
    return {
      projectKey,
      state: "UNKNOWN",
      reason: "no main session found",
      mainSessionId: null,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P0: Operator authority
  if (projectDisabled) {
    return {
      projectKey,
      state: "MANUALLY_PAUSED",
      reason: "project switched off",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }
  if (haltAll) {
    return {
      projectKey,
      state: "STOPPED",
      reason: "global stop-all active",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }
  if (mainSession.manuallyStopped || isZaicodeAutoRetryStoppedForSession(mainSession.sessionId)) {
    return {
      projectKey,
      state: "STOPPED",
      reason: "MAIN session stopped by user",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P1: Running execution
  const runningSession = ownSessions.find((s) => s.running);
  if (runningSession) {
    return {
      projectKey,
      state: "PRIMARY_RUNNING",
      reason: "session actively executing",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P1: Waiting on user / auth
  if (mainSession.waiting) {
    const isAuth = Boolean(
      mainSession.failure &&
      isAuthorizationRefusal(mainSession.failure.code, mainSession.failure.reason),
    );
    return {
      projectKey,
      state: isAuth ? "WAITING_AUTHORIZATION" : "WAITING_USER",
      reason: isAuth ? "MAIN session waiting for authorization" : "MAIN session waiting for operator answer",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P2: Recoverable failed/cutoff MAIN work
  const recoverableSession = ownSessions.find(
    (s) => s.failed || isZaicodeCutOffForRecovery(s),
  );
  if (recoverableSession) {
    if (recoverableSession.failed) {
      const plan = planZaicodeReplayRecovery(recoverableSession);
      if (plan?.action === "block") {
        const state: ZaicodeProjectIdleState =
          plan.decision === "BLOCK_UNSAFE_WHOLE_TURN_REPLAY"
            ? "BLOCKED_UNSAFE_REPLAY"
            : plan.decision === "BLOCK_UNKNOWN_OUTCOME"
              ? "BLOCKED_UNKNOWN_OUTCOME"
              : plan.decision === "BLOCK_AUTHORIZATION"
                ? "WAITING_AUTHORIZATION"
                : plan.decision === "BLOCK_OPERATOR_STOP"
                  ? "STOPPED"
                  : "QUIESCENT_BLOCKED";
        return {
          projectKey,
          state,
          reason: `MAIN session recovery blocked: ${plan.decision} (${plan.why})`,
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: false,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
      if (plan?.action === "wait") {
        const isQuota = isZaicodeQuotaWall(recoverableSession.sessionId);
        return {
          projectKey,
          state: isQuota ? "WAITING_QUOTA_RESET" : "WAITING_PROVIDER",
          reason: `MAIN session waiting: ${plan.decision} (${plan.why})`,
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: false,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
      if (!zaicodeReplayRecoveryAllowsContinuation(recoverableSession)) {
        return {
          projectKey,
          state: "BLOCKED_UNSAFE_REPLAY",
          reason: "MAIN session replay safety forbids continuation",
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: false,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
    }

    const recoveryInProgress = zaicodeRecoveryClaimed(recoverableSession.sessionId, recoverableSession.updatedAt);
    return {
      projectKey,
      state: recoveryInProgress ? "PRIMARY_RECOVERING" : "PRIMARY_READY_TO_CONTINUE",
      reason: recoverableSession.failed ? "MAIN session failed, recovery eligible" : "MAIN session cut off, recovery eligible",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P3: Queue ready to resume
  const queueSession = ownSessions.find(
    (s) => s.queue && s.queue.itemCount > 0 && !s.queue.autoDrain && !s.running && !s.waiting,
  );
  if (queueSession) {
    return {
      projectKey,
      state: "PRIMARY_QUEUED",
      reason: "error-paused queue ready to resume",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: true,
      collectReady: false,
    };
  }

  // P4/P5: Auto Goal continuation
  const autoGoalSession = ownSessions.find(
    (s) => s.goalObjective && s.goalStatus === "active" && !s.running && !s.waiting,
  );
  if (autoGoalSession && autoGoalOn) {
    const intentId = autoGoalSession.sessionId + "::" + autoGoalSession.goalObjective;
    const sawRunning = zaicodeGoalSawRunning(intentId);
    const restored = zaicodeGoalRestoredOpportunity(intentId);
    if (sawRunning || restored) {
      return {
        projectKey,
        state: "PRIMARY_READY_TO_CONTINUE",
        reason: "Auto Goal turn ended, continuation eligible",
        mainSessionId: mainSession.sessionId,
        hasExecutablePrimaryWork: false,
        recoveryInProgress: false,
        autoGoalEligible: true,
        queueReady: false,
        collectReady: false,
      };
    }
  }

  // P6: SubSAIPEN collect eligible
  const collectReady = Boolean(outbox && outbox.counts.ready > 0);
  if (collectReady) {
    return {
      projectKey,
      state: "QUIESCENT_ELIGIBLE",
      reason: "SubSAIPEN packages ready for collection",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: true,
    };
  }

  // No work
  return {
    projectKey,
    state: "DONE",
    reason: "no pending or running work",
    mainSessionId: mainSession.sessionId,
    hasExecutablePrimaryWork: false,
    recoveryInProgress: false,
    autoGoalEligible: false,
    queueReady: false,
    collectReady: false,
  };
}

export interface DispatchBackgroundRecoveryOptions {
  brief: ZaicodeSessionBrief;
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  allBriefs: readonly ZaicodeSessionBrief[];
  inFlight: Set<string>;
  handle?: Pick<ZaicodeProjectContinueHandle, "send"> | null;
  liveRuns?: Record<string, unknown>;
  onStatusUpdate?: (sessionId: string, status: string, details?: Record<string, unknown>) => void;
}

/**
 * P2: Dispatches background recovery for a failed or cutoff turn.
 * GUARANTEE: Zero plain sends on WAIT or BLOCK plans.
 */
export async function dispatchBackgroundRecovery(options: DispatchBackgroundRecoveryOptions): Promise<{
  action: "dispatched" | "held" | "blocked" | "waiting" | "no-handle";
  decision?: string;
  reason?: string;
}> {
  const { brief, projectKey, project, allBriefs, inFlight, liveRuns = {} } = options;
  const handle = options.handle ?? zaicodeContinueHandleFor({
    key: projectKey,
    path: project.path,
    ...(project.identity ? { identity: project.identity } : {}),
  });
  if (!handle) return { action: "no-handle", reason: "no handle for project" };

  // Check if this is a replay-recovery case (failed turn)
  const plan = planZaicodeReplayRecovery(brief);
  if (plan) {
    if (plan.action === "wait") {
      logger.info("[zaicode] background recovery waiting for provider/execution", {
        sessionId: brief.sessionId,
        decision: plan.decision,
        why: plan.why,
      });
      options.onStatusUpdate?.(brief.sessionId, "WAITING_PROVIDER", { decision: plan.decision, reason: plan.why });
      return { action: "waiting", decision: plan.decision, reason: plan.why };
    }
    if (plan.action === "block") {
      logger.info("[zaicode] background recovery blocked by replay safety", {
        sessionId: brief.sessionId,
        decision: plan.decision,
        why: plan.why,
      });
      options.onStatusUpdate?.(brief.sessionId, "BLOCKED", { decision: plan.decision, reason: plan.why });
      return { action: "blocked", decision: plan.decision, reason: plan.why };
    }

    if (isZaicodeReplayRecoverySend(plan)) {
      if (project.hasSaipen && !brief.goalObjective) {
        options.onStatusUpdate?.(brief.sessionId, "WAITING_AUTHORIZATION", {
          decision: "BLOCK_AUTHORIZATION",
          reason: "SAIPEN continuation requires operator authorization",
        });
        return {
          action: "held",
          decision: "BLOCK_AUTHORIZATION",
          reason: "SAIPEN project requires operator authorization",
        };
      }
      const command: ZaicodeContinueCommand = brief.goalObjective
        ? { kind: "goal", objective: brief.goalObjective }
        : { kind: "text", text: "continue" };

      const canDispatch = (): boolean => {
        const latest = allBriefs.find((s) => s.sessionId === brief.sessionId);
        return Boolean(latest && !liveRuns[brief.sessionId] && latest.updatedAt === brief.updatedAt && !latest.running);
      };

      inFlight.add(brief.sessionId);
      try {
        const outcome = await dispatchZaicodeReplayRecovery({
          brief,
          command,
          handle,
          canDispatch,
          inputProvenance: {
            origin: "agent_runtime",
            source: "background_automation",
            producerId: "zaicode-background-supervisor",
            ...(brief.goalObjective ? {
              originalUserIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
              goalIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
            } : {}),
          },
        });
        return outcome.status === "dispatched"
          ? { action: "dispatched", decision: outcome.decision }
          : { action: "held", decision: outcome.decision };
      } finally {
        inFlight.delete(brief.sessionId);
      }
    }
    return { action: "held", decision: plan.decision, reason: plan.why };
  }

  // Cutoff recovery (crashCut / interrupted)
  if (!isZaicodeCutOffForRecovery(brief)) {
    return { action: "held", reason: "session not eligible for cutoff recovery" };
  }
  if (!zaicodeReplayRecoveryAllowsContinuation(brief)) {
    return { action: "blocked", reason: "replay safety disallows plain continuation" };
  }

  if (!claimZaicodeRecovery(brief.sessionId, brief.updatedAt)) {
    return { action: "held", reason: "recovery already claimed for this episode" };
  }

  if (project.hasSaipen && !brief.goalObjective) {
    return { action: "held", reason: "SAIPEN project requires operator authorization" };
  }

  const command: ZaicodeContinueCommand = brief.goalObjective
    ? { kind: "goal", objective: brief.goalObjective }
    : { kind: "text", text: "continue" };

  const canDispatch = (): boolean => {
    const latest = allBriefs.find((s) => s.sessionId === brief.sessionId);
    return Boolean(latest && !liveRuns[brief.sessionId] && latest.updatedAt === brief.updatedAt && !latest.running);
  };

  inFlight.add(brief.sessionId);
  try {
    await handle.send(brief.sessionId, command, {
      idleOnly: true,
      commandId: `auto-recover-${brief.sessionId}-${brief.updatedAt}`,
      canDispatch,
      inputProvenance: {
        origin: "agent_runtime",
        source: "background_automation",
        producerId: "zaicode-background-supervisor",
        ...(brief.goalObjective ? {
          originalUserIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
          goalIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
        } : {}),
      },
    });
    return { action: "dispatched", decision: "CUTOFF_RECOVERY" };
  } catch (err) {
    releaseZaicodeRecovery(brief.sessionId);
    throw err;
  } finally {
    inFlight.delete(brief.sessionId);
  }
}

export interface DispatchCollectOptions {
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  outbox: ZaicodeSubOutboxSnapshot;
  mainSessionId: string | null;
  handle?: Pick<ZaicodeProjectContinueHandle, "send"> | null;
  guard?: ZaicodeOutboxCollectGuard;
}

/**
 * P6: SubSAIPEN collect.
 * GUARANTEE: Never reports success without host ACK; preserves generations on refusal.
 */
export async function dispatchCollect(options: DispatchCollectOptions): Promise<string[]> {
  const { projectKey, project, outbox, mainSessionId } = options;
  if (!mainSessionId) {
    logger.warn("[zaicode] background collect: no main session for project", { projectKey });
    return [];
  }
  const handle = options.handle ?? zaicodeContinueHandleFor({
    key: projectKey,
    path: project.path,
    ...(project.identity ? { identity: project.identity } : {}),
  });
  if (!handle) {
    logger.warn("[zaicode] background collect: no continue handle for project", { projectKey });
    return [];
  }
  const workspaceKey = resolveWorkspaceKey({ workspacePath: project.path, workspaceIdentity: project.identity });
  const guard = options.guard ?? zaicodeOutboxCollectGuard;

  const send = async (command: string): Promise<boolean> => {
    try {
      await handle.send(mainSessionId, { kind: "text", text: command }, {
        idleOnly: true,
        commandId: `collect-${workspaceKey}-${Date.now()}`,
        inputProvenance: {
          origin: "agent_runtime",
          source: "subsaipen_collect",
          producerId: "zaicode-background-supervisor",
        },
      });
      return true;
    } catch (error) {
      logger.warn("[zaicode] background collect send rejected or failed", { projectKey, command, error });
      return false;
    }
  };

  return guard.collect(workspaceKey, outbox.packages, send);
}

export interface DispatchQueueRetryOptions {
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  allBriefs: readonly ZaicodeSessionBrief[];
  ownSessions: readonly ZaicodeSessionBrief[];
  inFlight: Set<string>;
  episodes?: Record<string, ZaicodeQueueRetryEpisode>;
  liveRuns?: Record<string, unknown>;
  halted?: boolean;
  maxAttempts?: number;
  handle?: Pick<ZaicodeProjectContinueHandle, "resumeQueue"> | null;
}

/**
 * P3: Error-paused queue resume.
 * GUARANTEE: Uses authoritative persisted episodes and replay safety promotion gates.
 */
export async function dispatchQueueRetry(options: DispatchQueueRetryOptions): Promise<boolean> {
  const { projectKey, project, allBriefs, inFlight, liveRuns = {}, halted = false } = options;
  const safety = currentZaicodeRetrySafety();
  const episodes = options.episodes ?? safety.queueEpisodes ?? {};
  const prefs = useZaicodeUiPrefs.getState();
  const maxAttempts = options.maxAttempts ?? zaicodeRetryLimit(prefs.autoRetryMaxAttempts);

  const candidates = pickZaicodeBackgroundQueueRetrySessions(
    episodes,
    allBriefs,
    {
      isLocal: isZaicodeAutoRetryLocal,
      isStopped: (sessionId) => halted || isZaicodeAutoRetryStoppedForSession(sessionId),
      isProjectDisabled: () => project.disabled,
      maxAttempts,
      mayAutoSend: (pk, sid) => !liveRuns[sid] && zaicodeEffectiveAutoRetryFor(pk, sid).enabled,
      isQuotaWall: isZaicodeQuotaWall,
    },
  );

  for (const candidate of candidates) {
    if (candidate.projectKey !== projectKey) continue;
    if (inFlight.has(candidate.sessionId)) continue;

    const brief = allBriefs.find((s) => s.sessionId === candidate.sessionId);
    const promotion = decideZaicodeQueuePromotion({
      running: Boolean(brief?.running),
      waiting: Boolean(brief?.waiting),
      manuallyStopped: Boolean(brief?.manuallyStopped),
      failure: brief?.failure,
      recoveryPending: brief ? zaicodeRecoveryClaimed(brief.sessionId, brief.updatedAt) : false,
    });
    if (!promotion.admit) {
      logger.info("[zaicode] background queue retry blocked by replay safety", {
        sessionId: candidate.sessionId,
        reason: promotion.reason,
      });
      continue;
    }

    const handle = options.handle ?? zaicodeContinueHandleFor({
      key: projectKey,
      path: project.path,
      ...(candidate.workspaceIdentity ? { identity: candidate.workspaceIdentity } : {}),
    });
    if (!handle?.resumeQueue) continue;

    inFlight.add(candidate.sessionId);
    const currentAttempts = zaicodeQueueResumeAttempts(candidate.sessionId, candidate.queueHeadId);
    const nextAttempts = recordZaicodeQueueResumeAttempt(candidate.sessionId, {
      projectKey: candidate.projectKey,
      workspaceIdentity: candidate.workspaceIdentity,
      queueHeadId: candidate.queueHeadId,
      attempts: currentAttempts + 1,
      pauseReasonCode: candidate.pauseReasonCode,
      lastOutcome: "pending",
    });

    try {
      await handle.resumeQueue(candidate.sessionId);
      recordZaicodeQueueResumeAttempt(candidate.sessionId, {
        projectKey: candidate.projectKey,
        workspaceIdentity: candidate.workspaceIdentity,
        queueHeadId: candidate.queueHeadId,
        attempts: nextAttempts,
        pauseReasonCode: candidate.pauseReasonCode,
        lastOutcome: "accepted",
      });
      return true;
    } catch (error) {
      logger.warn("[zaicode] background queue resume rejected", { sessionId: candidate.sessionId, error });
      recordZaicodeQueueResumeAttempt(candidate.sessionId, {
        projectKey: candidate.projectKey,
        workspaceIdentity: candidate.workspaceIdentity,
        queueHeadId: candidate.queueHeadId,
        attempts: Math.max(0, currentAttempts),
        pauseReasonCode: candidate.pauseReasonCode,
        lastOutcome: "rejected",
      });
    } finally {
      inFlight.delete(candidate.sessionId);
    }
  }
  return false;
}

export interface DispatchAutoGoalOptions {
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  ownSessions: readonly ZaicodeSessionBrief[];
  inFlight: Set<string>;
  autoGoalOn?: boolean;
  halted?: boolean;
  liveRuns?: Record<string, unknown>;
  handle?: Pick<ZaicodeProjectContinueHandle, "send"> | null;
}

/**
 * P4/P5: Auto Goal continuation.
 * GUARANTEE: Uses persisted handback and intent facts; declares runtime provenance.
 */
export async function dispatchAutoGoalContinuation(options: DispatchAutoGoalOptions): Promise<boolean> {
  const { projectKey, project, ownSessions, inFlight, liveRuns = {} } = options;
  const autoGoalSession = ownSessions.find(
    (s) => s.goalObjective && s.goalStatus === "active" && !s.running && !s.waiting,
  );
  if (!autoGoalSession || !autoGoalSession.goalObjective) return false;

  const autoGoalState = useZaicodeAutoGoal.getState();
  const autoGoalOn = options.autoGoalOn ?? zaicodeAutoGoalEnabled(autoGoalState, projectKey);
  const halted = options.halted ?? useZaicodeRetryLedger.getState().halted;

  const intentId = autoGoalSession.sessionId + "::" + autoGoalSession.goalObjective;
  const handbackState = {
    objective: autoGoalSession.goalObjective,
    revision: String(autoGoalSession.updatedAt),
  };
  const facts = {
    autoGoalOn,
    halted,
    projectDisabled: project.disabled,
    running: autoGoalSession.running,
    waiting: autoGoalSession.waiting,
    failed: autoGoalSession.failed,
    goalOpen: autoGoalSession.goalStatus === "active",
    handbackStands: zaicodeGoalHandbackStands(intentId, handbackState),
    sawRunning: zaicodeGoalSawRunning(intentId),
    restored: zaicodeGoalRestoredOpportunity(intentId),
    pending: false,
  };

  const allowed = zaicodeGoalContinuationAllowed(facts);
  if (!allowed.allowed) {
    const handback = zaicodeGoalHandbackKind({
      goalStatus: autoGoalSession.goalStatus,
      outcome: undefined,
    });
    const goalStoppedTheSend = autoGoalOn && !halted && !project.disabled &&
      !autoGoalSession.running && !autoGoalSession.waiting && !autoGoalSession.failed;
    if (handback && goalStoppedTheSend) {
      noteZaicodeGoalHandback(intentId, { kind: handback, ...handbackState });
    }
    return false;
  }

  const handle = options.handle ?? zaicodeContinueHandleFor({
    key: projectKey,
    path: project.path,
    ...(project.identity ? { identity: project.identity } : {}),
  });
  if (!handle) return false;

  const claim = claimZaicodeGoalContinuation(intentId);
  if (!claim.claimed) return false;

  spendZaicodeGoalSawRunning(intentId);

  const command: ZaicodeContinueCommand = project.hasSaipen
    ? { kind: "text", text: "cc" }
    : { kind: "goal", objective: autoGoalSession.goalObjective };

  const canDispatch = (): boolean => {
    const latest = useZaicodeSessionBriefs.getState().sessions.find((s) => s.sessionId === autoGoalSession.sessionId);
    return Boolean(
      latest &&
      !liveRuns[autoGoalSession.sessionId] &&
      latest.goalObjective === autoGoalSession.goalObjective &&
      latest.goalStatus === "active" &&
      !latest.running &&
      !latest.waiting,
    );
  };

  inFlight.add(autoGoalSession.sessionId);
  try {
    await handle.send(autoGoalSession.sessionId, command, {
      idleOnly: true,
      commandId: `auto-goal:${intentId}:${autoGoalSession.updatedAt}`,
      inputProvenance: {
        origin: "agent_runtime",
        source: "goal_autocontinuation",
        originalUserIntentId: intentId,
        goalIntentId: intentId,
        producerId: "zaicode-background-supervisor",
      },
      canDispatch,
    });
    return true;
  } catch (error) {
    failZaicodeGoalContinuation(intentId);
    throw error;
  } finally {
    inFlight.delete(autoGoalSession.sessionId);
  }
}

/**
 * Section 11: Consistent status projection for each session.
 * Eliminates "dead air" during provider outages, waiting, and cooldown periods.
 */
export function getZaicodeRecoveryStatus(
  brief: ZaicodeSessionBrief,
  options?: {
    retryLedger?: Record<string, ZaicodePendingRetry>;
    now?: number;
    routerUrl?: string;
  },
): {
  status: ZaicodeSessionRecoveryStatus;
  reason?: string;
  attempt?: number;
  lastFailedRoute?: string;
  selectedRoute?: string;
  nextAttemptTime?: number;
  nextProbeTime?: number;
  retryOwner?: string;
  workIdentity?: string;
} {
  const now = options?.now ?? Date.now();
  const ledgerEntry = options?.retryLedger?.[brief.sessionId] ?? useZaicodeRetryLedger.getState().pending[brief.sessionId];

  if (brief.running) {
    return { status: "RUNNING", workIdentity: brief.goalObjective ?? undefined };
  }
  if (zaicodeRecoveryClaimed(brief.sessionId, brief.updatedAt)) {
    return { status: "RECOVERING", workIdentity: brief.goalObjective ?? undefined };
  }
  if (brief.manuallyStopped || isZaicodeAutoRetryStoppedForSession(brief.sessionId)) {
    return { status: "STOPPED_BY_USER", reason: "Stopped by operator", workIdentity: brief.goalObjective ?? undefined };
  }
  if (brief.waiting) {
    const isAuth = Boolean(
      brief.failure &&
      isAuthorizationRefusal(brief.failure.code, brief.failure.reason),
    );
    return {
      status: isAuth ? "WAITING_AUTHORIZATION" : "WAITING_USER",
      reason: isAuth ? "Policy or authorization refusal" : "Waiting for user input",
      workIdentity: brief.goalObjective ?? undefined,
    };
  }

  if (brief.failed) {
    const plan = planZaicodeReplayRecovery(brief);
    if (plan?.action === "block") {
      const status: ZaicodeSessionRecoveryStatus =
        plan.decision === "BLOCK_UNSAFE_WHOLE_TURN_REPLAY"
          ? "BLOCKED_UNSAFE_REPLAY"
          : plan.decision === "BLOCK_UNKNOWN_OUTCOME"
            ? "BLOCKED_UNKNOWN_OUTCOME"
            : plan.decision === "BLOCK_AUTHORIZATION"
              ? "WAITING_AUTHORIZATION"
              : "BLOCKED_UNSAFE_REPLAY";
      return {
        status,
        reason: plan.why,
        lastFailedRoute: brief.model ?? undefined,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }
    if (plan?.action === "wait") {
      const isQuota = isZaicodeQuotaWall(brief.sessionId);
      return {
        status: isQuota ? "WAITING_QUOTA_RESET" : "WAITING_PROVIDER",
        reason: plan.why,
        lastFailedRoute: brief.model ?? undefined,
        nextProbeTime: ledgerEntry?.nextAt ?? now + 120_000,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }

    // Recoverable failure
    const attempts = zaicodeAutoRetryAttempts(brief.sessionId);
    const prefs = useZaicodeUiPrefs.getState();
    const limit = zaicodeRetryLimit(prefs.autoRetryMaxAttempts);

    // If route attempts are exhausted, check for fallback model
    if (attempts >= limit && brief.goalStatus === "active") {
      const fallback = pickZaicodeFallbackModel(null, brief.model ?? undefined, now);
      if (fallback) {
        return {
          status: "SWITCHING_ROUTE",
          reason: `Route ${brief.model ?? "current"} exhausted attempt budget (${attempts}/${limit}); switching route`,
          lastFailedRoute: brief.model ?? undefined,
          selectedRoute: `${fallback.providerId}/${fallback.modelId}`,
          workIdentity: brief.goalObjective ?? undefined,
        };
      }
      return {
        status: "WAITING_PROVIDER",
        reason: `Route attempt budget exhausted (${attempts}/${limit}); waiting for provider recovery`,
        lastFailedRoute: brief.model ?? undefined,
        nextProbeTime: now + 120_000,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }

    if (ledgerEntry) {
      return {
        status: "WAITING_RETRY",
        reason: ledgerEntry.reason ?? "Scheduled retry",
        attempt: ledgerEntry.attempt,
        lastFailedRoute: brief.model ?? undefined,
        nextAttemptTime: ledgerEntry.nextAt,
        retryOwner: ledgerEntry.source,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }
  }

  if (brief.crashCut || brief.interrupted) {
    if (ledgerEntry) {
      return {
        status: "WAITING_RETRY",
        reason: "Cutoff recovery scheduled",
        attempt: ledgerEntry.attempt,
        nextAttemptTime: ledgerEntry.nextAt,
        retryOwner: ledgerEntry.source,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }
  }

  return { status: "DONE", workIdentity: brief.goalObjective ?? undefined };
}

// Durable supervisor in-flight state across React remounts
const globalSupervisorInFlight = new Set<string>();
let globalSupervisorSweeping = false;

/**
 * Background supervisor mount. One per window.
 * Coordinates all automatic dispatches through a single priority-ordered sweep.
 */
export function useZaicodeBackgroundSupervisor(): void {
  const fileService = useOptionalBaseWorkspaceServices()?.fileService;

  useEffect(() => {
    if (!fileService) return;

    const sweep = async () => {
      if (globalSupervisorSweeping) return;
      if (isZaicodeCleanupInProgress()) return;

      const retryLedger = useZaicodeRetryLedger.getState();
      if (retryLedger.halted) return;

      globalSupervisorSweeping = true;
      try {
        const briefs = useZaicodeSessionBriefs.getState().sessions;
        const homeRows = useZaicodeHomeProjects.getState().rows;
        const autoGoalState = useZaicodeAutoGoal.getState();
        const liveRuns = useZaicodeLiveRuns.getState().runs;

        const projectKeysFiltered = Object.keys(homeRows).filter((k) => !homeRows[k]?.disabled);

        for (const projectKey of projectKeysFiltered) {
          const project = homeRows[projectKey];
          if (!project || project.disabled) continue;

          const autoGoalOn = zaicodeAutoGoalEnabled(autoGoalState, projectKey);
          const ownSessions = briefs.filter((s) => s.projectKey === projectKey);
          const outbox = getZaicodeSubOutboxSnapshot(project.path, project.identity);

          const classification = classifyZaicodeProjectIdle(
            projectKey,
            briefs,
            project.disabled,
            autoGoalOn,
            retryLedger.halted,
            outbox,
          );

          // P0/P1: Primary work running or waiting
          if (classification.hasExecutablePrimaryWork && classification.state !== "PRIMARY_READY_TO_CONTINUE") {
            continue;
          }

          // P2: Recover MAIN work (failed/cutoff, not auto goal)
          if (classification.state === "PRIMARY_READY_TO_CONTINUE" && !classification.autoGoalEligible) {
            const recoverableSession = ownSessions.find(
              (s) => s.failed || isZaicodeCutOffForRecovery(s),
            );
            if (recoverableSession && !globalSupervisorInFlight.has(recoverableSession.sessionId)) {
              await dispatchBackgroundRecovery({
                brief: recoverableSession,
                projectKey,
                project,
                allBriefs: briefs,
                inFlight: globalSupervisorInFlight,
                liveRuns,
              });
            }
            continue;
          }

          // P3: Queue retry
          if (classification.queueReady) {
            await dispatchQueueRetry({
              projectKey,
              project,
              allBriefs: briefs,
              ownSessions,
              inFlight: globalSupervisorInFlight,
              liveRuns,
              halted: retryLedger.halted,
            });
            continue;
          }

          // P4/P5: Auto Goal continuation
          if (classification.autoGoalEligible) {
            await dispatchAutoGoalContinuation({
              projectKey,
              project,
              ownSessions,
              inFlight: globalSupervisorInFlight,
              autoGoalOn,
              halted: retryLedger.halted,
              liveRuns,
            });
            continue;
          }

          // P6: SubSAIPEN collect
          if (classification.collectReady && outbox) {
            await dispatchCollect({
              projectKey,
              project,
              outbox,
              mainSessionId: classification.mainSessionId,
            });
            continue;
          }
        }
      } finally {
        globalSupervisorSweeping = false;
      }
    };

    const interval = setInterval(sweep, 15000);
    sweep();

    return () => {
      clearInterval(interval);
    };
  }, [fileService]);
}
