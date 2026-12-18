import type { ReconciliationState, TurnCommitProvenance, ZCodeTaskGoalStatus, ZCodeTaskMeta } from "@zcode/shared";
export type { ReconciliationState } from "@zcode/shared";
import { getTaskListAttention, getTaskListRowActivity, isTaskListRowActive } from "@/v4/taskListRowActivity.js";
import { zaicodeTurnWasCutOff, zaicodeWasCutOff } from "./zaicodeSessionState.js";

/**
 * T-493: the queue facts one session's summary carries. A hidden session whose
 * queue just paused on an error has no incident episode yet, so the headless
 * recovery owner reads the pause here (the host-owned projection), never the pane.
 */
export interface ZaicodeQueuePauseBrief {
  autoDrain: boolean;
  itemCount: number;
  headItemId?: string;
  pauseReason?: string;
  pauseOrigin?: string;
  pauseReasonCode?: string;
}


/** T-493 (handoff 2): the classifiable evidence of the last failure, pane-free. */
export interface ZaicodeSessionFailureBrief {
  code: string;
  reason?: string;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  providerFailureClass?: string;
  providerId?: string;
  modelId?: string;
  connectionId?: string;
  accountId?: string;
  routerUrl?: string;
  routerInstanceId?: string;
  statusCode?: number;
  errorPhase?: string;
  exceptionKind?: string;
  retryable?: boolean;
  /** T-500: visible output was already committed when the request failed. */
  streamOutputCommitted?: boolean;
  /**
   * T-501: what the failed turn actually committed, in the vocabulary the replay
   * decision reads, plus the two facts that select the resume/reconcile branch.
   */
  commitProvenance?: TurnCommitProvenance;
  durableRecoveryAnchorId?: string;
  awaitingToolResultReconciliation?: boolean;
  reconciliationState?: ReconciliationState;
  at: number;
}

/** What the sidebar knows about one session: enough to decide, never the transcript. */
export interface ZaicodeSessionBrief {
  sessionId: string;
  title: string;
  projectKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  running: boolean;
  foregroundExecutionId?: string;
  foregroundStartedAt?: number;
  /** A question or permission waits for the operator. */
  waiting: boolean;
  /** The last turn ended on an error (limit, network, provider). */
  failed: boolean;
  /** The live session projection observed a successful foreground turn. */
  observedCompletion?: boolean;
  /** Cut off mid-turn: crash, restart or Stop (SRC-044) -- never counted as DONE. */
  interrupted: boolean;
  /** Automatic continuation is held after Stop, after a recorded host interruption with a terminal row, and while a legacy or cold interruption is unconfirmed. */
  manuallyStopped: boolean;
  interruptionUnconfirmed?: boolean;
  /**
   * Evidence for automatic crash recovery: the authority recorded a cutoff,
   * tasks-index still says "running" with nothing live, or a goal remains active.
   */
  crashCut: boolean;
  /** Last activity (tasks-index `updatedAt`). */
  updatedAt: number;
  /** The session's model (tasks-index), to tell stopgap work from the real thing. */
  model: string | null;
  /** When it finished while the operator looked elsewhere; null = seen. */
  unreadAt: number | null;
  goalStatus: ZCodeTaskGoalStatus | null;
  goalTargetId?: string;
  goalObjective: string | null;
  /** T-493: the session's queue pause facts when it has a queue; absent otherwise. */
  queue?: ZaicodeQueuePauseBrief;
  /** T-493 (handoff 2): the last failure's evidence when it ended on an error. */
  failure?: ZaicodeSessionFailureBrief;
}

export function zaicodeSessionBriefOf(
  task: ZCodeTaskMeta,
  projectKey: string,
  location: { workspacePath: string; workspaceIdentity?: string },
): ZaicodeSessionBrief {
  const activity = getTaskListRowActivity(task);
  const goal = task.target ?? null;
  const running = isTaskListRowActive(task);
  const waiting = getTaskListAttention(task) !== null || Boolean(task.pendingInteraction);
  // Same authority order as the row's leading dot: live phase first, persisted status without one.
  const failed = activity ? activity.phase === "error" : task.status === "error";
  const interruptionOutcome =
    activity?.phase === "completedInterrupted" ? activity.interruptionOutcome : undefined;
  // Older session summaries and a cold index row cannot prove who interrupted the turn.
  // Keep the existing Stop guard until the summary or an orphaned lease provides that evidence.
  const interruptionUnconfirmed =
    interruptionOutcome === undefined &&
    ((!activity && task.status === "interrupted") ||
      (activity?.phase === "completedInterrupted" &&
        task.status !== "running" &&
        !activity.executionLiveness?.orphaned));
  // A recorded host interruption with an outcome (a graceful exit or a
  // runtime-side stop) is like a Stop: it waits for the operator, never auto-resumes.
  // Only a turn whose process died before any outcome was recorded carries the
  // unfinished marker and is the crash-cut signature.
  const interruptionUnfinished =
    activity?.phase === "completedInterrupted" && activity.interruptionUnfinished === true;
  const recordedInterruptionHeld =
    interruptionOutcome === "interrupted" && !interruptionUnfinished;
  const manuallyStopped =
    interruptionOutcome === "stopped" || recordedInterruptionHeld || interruptionUnconfirmed;
  return {
    sessionId: task.taskId,
    title: task.title || task.taskId,
    projectKey,
    workspacePath: location.workspacePath,
    ...(location.workspaceIdentity ? { workspaceIdentity: location.workspaceIdentity } : {}),
    running,
    foregroundExecutionId: activity?.foregroundExecutionId,
    foregroundStartedAt: activity?.foregroundStartedAt,
    waiting,
    failed,
    observedCompletion: activity?.phase === "completedSuccess",
    interrupted: !running && !waiting && !failed && zaicodeWasCutOff(task),
    manuallyStopped,
    ...(interruptionUnconfirmed ? { interruptionUnconfirmed: true } : {}),
    crashCut:
      !manuallyStopped &&
      !running &&
      !waiting &&
      (interruptionUnfinished ||
        interruptionOutcome === "interrupted" ||
        task.status === "running" ||
        goal?.status === "active" ||
        Boolean(activity?.executionLiveness && zaicodeTurnWasCutOff(task))),
    updatedAt: typeof task.updatedAt === "number" ? task.updatedAt : 0,
    model: task.model?.trim() || null,
    unreadAt: typeof task.unreadAt === "number" ? task.unreadAt : null,
    ...(goal?.targetID ? { goalTargetId: goal.targetID } : {}),
    goalStatus: goal?.status ?? null,
    goalObjective: goal?.objective?.trim() || null,
    ...(activity?.queuePause
      ? {
          queue: {
            autoDrain: activity.queuePause.autoDrain,
            itemCount: activity.queuePause.itemCount,
            ...(activity.queuePause.headItemId ? { headItemId: activity.queuePause.headItemId } : {}),
            ...(activity.queuePause.pauseReason ? { pauseReason: activity.queuePause.pauseReason } : {}),
            ...(activity.queuePause.pauseOrigin ? { pauseOrigin: activity.queuePause.pauseOrigin } : {}),
            ...(activity.queuePause.pauseReasonCode
              ? { pauseReasonCode: activity.queuePause.pauseReasonCode }
              : {}),
          },
        }
      : {}),
    ...(activity?.lastFailure
      ? {
          failure: {
            code: activity.lastFailure.code,
            at: activity.lastFailure.at,
            ...(activity.lastFailure.reason ? { reason: activity.lastFailure.reason } : {}),
            ...(activity.lastFailure.providerErrorCode
              ? { providerErrorCode: activity.lastFailure.providerErrorCode }
              : {}),
            ...(activity.lastFailure.providerErrorMessage
              ? { providerErrorMessage: activity.lastFailure.providerErrorMessage }
              : {}),
            ...(activity.lastFailure.providerFailureClass
              ? { providerFailureClass: activity.lastFailure.providerFailureClass }
              : {}),
            ...(activity.lastFailure.providerId ? { providerId: activity.lastFailure.providerId } : {}),
            ...(activity.lastFailure.modelId ? { modelId: activity.lastFailure.modelId } : {}),
            ...(activity.lastFailure.connectionId ? { connectionId: activity.lastFailure.connectionId } : {}),
            ...(activity.lastFailure.accountId ? { accountId: activity.lastFailure.accountId } : {}),
            ...(activity.lastFailure.routerUrl ? { routerUrl: activity.lastFailure.routerUrl } : {}),
            ...(activity.lastFailure.routerInstanceId ? { routerInstanceId: activity.lastFailure.routerInstanceId } : {}),
            ...(activity.lastFailure.statusCode !== undefined
              ? { statusCode: activity.lastFailure.statusCode }
              : {}),
            ...(activity.lastFailure.errorPhase ? { errorPhase: activity.lastFailure.errorPhase } : {}),
            ...(activity.lastFailure.exceptionKind
              ? { exceptionKind: activity.lastFailure.exceptionKind }
              : {}),
            ...(activity.lastFailure.retryable !== undefined
              ? { retryable: activity.lastFailure.retryable }
              : {}),
            ...(activity.lastFailure.streamOutputCommitted !== undefined
              ? { streamOutputCommitted: activity.lastFailure.streamOutputCommitted }
              : {}),
            ...(activity.lastFailure.commitProvenance !== undefined
              ? { commitProvenance: activity.lastFailure.commitProvenance }
              : {}),
            ...(activity.lastFailure.durableRecoveryAnchorId
              ? { durableRecoveryAnchorId: activity.lastFailure.durableRecoveryAnchorId }
              : {}),
            ...(activity.lastFailure.awaitingToolResultReconciliation !== undefined
              ? {
                  awaitingToolResultReconciliation:
                    activity.lastFailure.awaitingToolResultReconciliation,
                }
              : {}),
            ...(activity.lastFailure.reconciliationState !== undefined
              ? { reconciliationState: activity.lastFailure.reconciliationState }
              : {}),
          },
        }
      : {}),
  };
}

