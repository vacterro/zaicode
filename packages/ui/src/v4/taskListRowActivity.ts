import type { ZCodeTaskMeta } from "@zcode/shared";
import { executionLivenessFresh, executionLivenessRunning } from "@zcode/shared";
import type {
  PendingInteractionSummary,
  SessionFailureSummary,
  SessionQueuePauseSummary,
  SessionSummary,
  SessionTodoSummaryItem,
  SessionWorkflowActivity,
} from "@zcode/shared/zcode-protocol-v4";

// UI-only sidecar：不进入 shared task meta/schema，也不写回 tasks-index。
// 字段名使用明确的内部前缀，避免调用方把它误当成持久化 task 属性。
const TASK_LIST_ROW_ACTIVITY_FIELD = "__zcodeSessionActivity" as const;

export interface TaskListRowActivity {
  phase: SessionSummary["phase"];
  lastActivityAt: number;
  hasBackgroundWork: boolean;
  interruptionOutcome?: "stopped" | "interrupted";
  interruptionUnfinished?: boolean;
  executionLiveness?: SessionSummary["executionLiveness"];
  /** Local arrival time of this specific owner observation, never a UI-generated heartbeat. */
  livenessReceivedAt?: number;
  sessionEnded?: boolean;
  foregroundExecutionId?: string;
  foregroundStartedAt?: number;
  testActivity?: SessionSummary["testActivity"];
  pendingInteractions?: PendingInteractionSummary;
  /** 侧栏工作流运行行的数据；无 run 时缺席。 */
  workflowActivity?: SessionWorkflowActivity;
  /** ZAICODE 侧栏 Todo 镜像（来自 sessions-index，实时）。 */
  todos?: SessionTodoSummaryItem[];
  /**
   * T-493: the queue pause facts the sessions-index carries. A hidden session whose
   * queue newly paused on an error has no incident episode yet, so this is the only
   * authoritative discovery source for the headless recovery owner.
   */
  queuePause?: SessionQueuePauseSummary;
  /**
   * T-493 (handoff 2): the last failure's classifiable evidence. A session whose
   * final request was rejected must be triaged by the background owner, which has
   * no pane and therefore no `lastError` of its own.
   */
  lastFailure?: SessionFailureSummary;
  /**
   * SRC-081: the session has said something (its summary carries an assistant preview).
   * false = an empty chat: nothing to read, however the row got there. Absent = not reported.
   */
  hasAssistantOutput?: boolean;
}

export type TaskListMetaWithActivity = ZCodeTaskMeta & {
  [TASK_LIST_ROW_ACTIVITY_FIELD]: TaskListRowActivity;
};

export function attachTaskListRowActivity<T extends ZCodeTaskMeta>(
  task: T,
  activity: TaskListRowActivity,
): T & TaskListMetaWithActivity {
  return {
    ...task,
    [TASK_LIST_ROW_ACTIVITY_FIELD]: activity,
  };
}

export function getTaskListRowActivity(task: ZCodeTaskMeta): TaskListRowActivity | null {
  const activity = (task as Partial<TaskListMetaWithActivity>)[TASK_LIST_ROW_ACTIVITY_FIELD];
  return activity ?? null;
}

/** 只采信 sessions-index 的实时 phase；tasks-index 残留 status=running 不能置顶历史任务。 */
function isTaskListRowRunning(task: ZCodeTaskMeta): boolean {
  const activity = getTaskListRowActivity(task);
  return (
    activity?.sessionEnded !== true &&
    (activity?.phase === "prewarming" || activity?.phase === "running")
  );
}

/**
 * 列表运行层的成员判定：回合在跑（prewarming/running）**或**挂着后台工作（hasBackgroundWork）。
 *
 * 动态工作流 run 是后台工作——启动轮收口后父会话 phase 已回到 completedSuccess，
 * 但每条 run 进度事件仍会推进 lastActivityAt。运行层若只看 phase，两个各跑一个 run 的会话
 * 都落在按 updatedAt 排序的非运行层，随进度事件互相换位。后台 bash / 分离子代理同理。
 * 转圈图标仍只认 phase（isTaskListRowRunning），这里只决定排序层。
 */
export function isTaskListRowActive(task: ZCodeTaskMeta, now = Date.now()): boolean {
  const activity = getTaskListRowActivity(task);
  const active = isTaskListRowRunning(task) || activity?.hasBackgroundWork === true;
  const proof = activity?.executionLiveness;
  // 所有运行态消费者读同一租约；不能让 continue/cleanup 仍把失效 owner 当运行中。
  return (
    active &&
    (!proof ||
      (executionLivenessRunning(proof) &&
        executionLivenessFresh(proof, activity.livenessReceivedAt, now)))
  );
}

export function getTaskListAttention(
  task: ZCodeTaskMeta,
): { kind: "permission" | "userInput"; count: number } | null {
  const summary = getTaskListRowActivity(task)?.pendingInteractions;
  if (!summary) {
    return null;
  }
  const count = summary.permissionCount + summary.userInputCount;
  if (count === 0) {
    return null;
  }
  return {
    kind: summary.userInputCount > 0 ? "userInput" : "permission",
    count,
  };
}

export function mergeTaskListMembershipFields(
  activityTask: ZCodeTaskMeta,
  membershipTask: ZCodeTaskMeta,
): ZCodeTaskMeta {
  const activity = getTaskListRowActivity(activityTask);
  if (!activity) {
    return membershipTask;
  }
  const membershipOwnsUnreadAt = Object.prototype.hasOwnProperty.call(membershipTask, "unreadAt");
  // rename/pin/archive/unread 的 tasks-index 响应会携带自己的 updatedAt/status，
  // 但侧栏 activity 与 Updated 排序只属于 sessions-index。mutation 只能覆盖 membership/meta
  // 字段，不能把整行替换后让任务无真实活动却跳序或丢掉实时 phase。
  return attachTaskListRowActivity(
    {
      ...activityTask,
      ...membershipTask,
      createdAt: activityTask.createdAt,
      updatedAt: activity.lastActivityAt,
      status: activityTask.status,
      unreadAt: membershipOwnsUnreadAt ? membershipTask.unreadAt : activityTask.unreadAt,
    },
    activity,
  );
}
