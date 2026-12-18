// sessions-index topic 的 CLI 侧归约：把一个 workspace 名下各会话的
// ConversationSnapshot 派生为 SessionSummary，并维护 conflated 最新态 + 产出 upsert/remove delta。
// 纯归约、无 IO；publisher（sessions-index-publisher）负责 seq 记账与帧构造，
// 事件订阅与 flush 调度归 gateway（v4-gateway）。
import {
  deriveSessionWorkflowActivity,
  deriveSessionTestActivity,
  SESSION_TODO_SUMMARY_MAX_CHARS,
  SESSION_TODO_SUMMARY_MAX_ITEMS,
  type ConversationSnapshot,
  type SessionSummary,
  type SessionsIndexDelta,
  type SessionsIndexSnapshot,
} from "@zcode/shared/zcode-protocol-v4";
import { executionWorkLeaseRunning, type ExecutionLivenessSnapshot } from "@zcode/shared";

/** 派生一条 summary 需要的、快照之外的会话级元信息（来自 session-store record / 事件时刻）。 */
export interface SessionSummaryDeriveExtra {
  workspaceId: string;
  createdAt: number;
  lastActivityAt: number;
  parentSessionId?: string;
  executionLiveness?: ExecutionLivenessSnapshot;
}

const MAX_PREVIEW_CHARS = 120;
const MAX_FAILURE_WORDS = 600;

/**
 * The refusal in the provider's words. An open pane also reads the error's own message, a hidden
 * session has only this summary: without the same words the two named different causes, and the
 * window promised a repair the background host did not know about.
 */
function failureWords(
  error: NonNullable<ConversationSnapshot["control"]["lastError"]>,
): { providerErrorMessage?: string } {
  const attributed = error.attribution?.providerErrorMessage?.trim() || undefined;
  const refusal = error.attribution?.reason === "invalid_request" ? error.message.trim() : "";
  const words = refusal.includes(attributed ?? "") ? refusal || attributed : attributed;
  return words ? { providerErrorMessage: words.slice(0, MAX_FAILURE_WORDS) } : {};
}

/** 从 ConversationSnapshot + 会话元信息派生 SessionSummary（纯函数，golden 可测）。 */
function deriveSessionSummary(
  snapshot: ConversationSnapshot,
  extra: SessionSummaryDeriveExtra,
): SessionSummary {
  // 最后一条 assistantText row 的文本作预览（≤120 字符）。
  let lastAssistantPreview: string | undefined;
  const rows = snapshot.rows.window;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (
      !lastAssistantPreview &&
      row &&
      row.kind === "assistantText" &&
      row.text.trim().length > 0
    ) {
      lastAssistantPreview = row.text.slice(0, MAX_PREVIEW_CHARS);
    }
    if (lastAssistantPreview) break;
  }
  const proof = extra.executionLiveness;
  const expectedForeground = snapshot.control.phase === "running" || snapshot.control.phase === "prewarming";
  const foregroundOrphaned = Boolean(proof && expectedForeground && !proof.foregroundExecutionId);
  const executionLiveness = proof ? {
    ...proof, orphaned: proof.orphaned || foregroundOrphaned,
  } : undefined;
  const controlTurn = snapshot.control.foregroundTurn;
  // A live runtime that died before the turn recorded an outcome leaves an orphaned
  // foreground: it is a crash cut, never a recorded stop.
  const turn = foregroundOrphaned && controlTurn && !controlTurn.outcome
    ? { ...controlTurn, outcome: "interrupted" as const, unfinished: true }
    : controlTurn;
  const hasBackgroundWork = snapshot.backgroundWorks.some((work) => work.status === "running" &&
    (!proof || proof.background.some((lease) => lease.workId === work.workId && executionWorkLeaseRunning(lease, proof.observedAt))));
  const testActivity = deriveSessionTestActivity(snapshot);
  // 侧栏 Todo 镜像：与会话内 Todo 条同源（snapshot.plan），不另立事实。
  const todos = (snapshot.plan?.items ?? []).slice(0, SESSION_TODO_SUMMARY_MAX_ITEMS).map((item) => ({
    status: item.status,
    content: item.content.slice(0, SESSION_TODO_SUMMARY_MAX_CHARS),
  }));
  // 侧栏工作流运行行的数据：
  // 同一 snapshot 的 workflowRuns + backgroundWorks 派生，侧栏不必订阅 run 进度。
  const workflowActivity = deriveSessionWorkflowActivity({
    workflowRuns: snapshot.workflowRuns,
    backgroundWorks: snapshot.backgroundWorks,
  });
  // workspaceHookReview 由 Hooks Settings 呈现，不降级成 permission/userInput 侧栏徽标。
  const pending = snapshot.pendingInteractions.find(
    (interaction) => interaction.kind === "permission" || interaction.kind === "userInput",
  );
  const permissionCount = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "permission",
  ).length;
  const userInputCount = snapshot.pendingInteractions.filter(
    (interaction) => interaction.kind === "userInput",
  ).length;
  // 兼容恢复迁移或归约测试构造的裁剪快照：不能因新增轻量 toolName 投影，
  // 在旧 pending interaction 暂缺 payload 时阻断整个任务列表。
  const pendingPayload = pending?.payload;
  const pendingToolName =
    pendingPayload && "toolName" in pendingPayload ? pendingPayload.toolName : undefined;
  const pendingInteraction =
    pending &&
    pendingPayload &&
    (pendingPayload.kind === "permission" || pendingPayload.kind === "userInput")
      ? {
          interactionId: pending.interactionId,
          kind: pendingPayload.kind,
          ...(pendingToolName ? { toolName: pendingToolName } : {}),
          ...(pending.autoResolution ? { autoResolution: pending.autoResolution } : {}),
        }
      : undefined;
  return {
    sessionId: snapshot.sessionId,
    workspaceId: extra.workspaceId,
    ...(extra.parentSessionId ? { parentSessionId: extra.parentSessionId } : {}),
    title: snapshot.meta.title,
    titleSource: snapshot.meta.titleSource,
    phase: foregroundOrphaned ? "completedInterrupted" : snapshot.control.phase,
    ...(turn ? { foregroundTurn: turn } : {}),
    // 忠实透传 control.sessionEnded（语义：成功轮收口后即 true，不代表已删除）。
    sessionEnded: snapshot.control.sessionEnded,
    hasBackgroundWork,
    ...(executionLiveness ? { executionLiveness } : {}),
    ...(snapshot.control.activeWorks?.find((work) => work.foregroundExecutionId) ? {
      foregroundExecutionId: snapshot.control.activeWorks.find((work) => work.foregroundExecutionId)!.foregroundExecutionId,
      foregroundStartedAt: snapshot.control.activeWorks.find((work) => work.foregroundExecutionId)!.startedAt,
    } : {}),
    ...(testActivity ? { testActivity } : {}),
    ...(workflowActivity === undefined ? {} : { workflowActivity }),
    ...(pendingInteraction ? { pendingInteraction } : {}),
    ...(permissionCount > 0 || userInputCount > 0
      ? {
          pendingInteractionSummary: {
            permissionCount,
            userInputCount,
          },
        }
      : {}),
    // ZAICODE T-493: error-paused 队列的后台恢复需要在 pane 未挂载时也能发现目标，
    // 所以队列暂停事实随 summary 下发。只在 autoDrain=false 时出现：正常排空的队列不是
    // 恢复事实，若也下发，每次入队/出队都会产帧且不携带任何可裁决信息。
    // 裁剪快照（迁移/归约测试构造）可能没有 queue，缺失即"无队列暂停事实"，不是错误。
    ...(snapshot.queue?.autoDrain === false
      ? {
          queuePause: {
            autoDrain: snapshot.queue.autoDrain,
            itemCount: snapshot.queue.items.length,
            ...(snapshot.queue.items[0]?.queueItemId
              ? { headItemId: snapshot.queue.items[0].queueItemId }
              : {}),
            ...(snapshot.queue.pauseReason ? { pauseReason: snapshot.queue.pauseReason } : {}),
            ...(snapshot.queue.pauseOrigin ? { pauseOrigin: snapshot.queue.pauseOrigin } : {}),
            ...(snapshot.queue.pauseReasonCode
              ? { pauseReasonCode: snapshot.queue.pauseReasonCode }
              : {}),
          },
        }
      : {}),
    // ZAICODE T-493 (handoff 2): 最近失败的可分类证据随 summary 下发，让后台恢复在
    // pane 未挂载时也能判定 request-shaped 拒绝；只带 provider 自己的错误码/文案。
    ...(snapshot.control.lastError
      ? {
          lastFailure: {
            code: snapshot.control.lastError.code,
            at: snapshot.control.lastError.at,
            ...(snapshot.control.lastError.attribution?.reason
              ? { reason: snapshot.control.lastError.attribution.reason }
              : {}),
            ...(snapshot.control.lastError.attribution?.providerErrorCode
              ? { providerErrorCode: snapshot.control.lastError.attribution.providerErrorCode }
              : {}),
            ...failureWords(snapshot.control.lastError),
            ...(snapshot.control.lastError.attribution?.providerId
              ? { providerId: snapshot.control.lastError.attribution.providerId }
              : {}),
            ...(snapshot.control.lastError.attribution?.modelId
              ? { modelId: snapshot.control.lastError.attribution.modelId }
              : {}),
            ...(snapshot.control.lastError.attribution?.connectionId
              ? { connectionId: snapshot.control.lastError.attribution.connectionId }
              : {}),
            ...(snapshot.control.lastError.attribution?.accountId
              ? { accountId: snapshot.control.lastError.attribution.accountId }
              : {}),
            ...(snapshot.control.lastError.attribution?.routerUrl
              ? { routerUrl: snapshot.control.lastError.attribution.routerUrl }
              : {}),
            ...(snapshot.control.lastError.attribution?.routerInstanceId
              ? { routerInstanceId: snapshot.control.lastError.attribution.routerInstanceId }
              : {}),
            ...(snapshot.control.lastError.attribution?.statusCode !== undefined
              ? { statusCode: snapshot.control.lastError.attribution.statusCode }
              : {}),
            ...(snapshot.control.lastError.attribution?.errorPhase
              ? { errorPhase: snapshot.control.lastError.attribution.errorPhase }
              : {}),
            ...(snapshot.control.lastError.attribution?.exceptionKind
              ? { exceptionKind: snapshot.control.lastError.attribution.exceptionKind }
              : {}),
            ...(snapshot.control.lastError.attribution?.retryable !== undefined
              ? { retryable: snapshot.control.lastError.attribution.retryable }
              : {}),
            // T-500: without this the headless owner cannot tell a post-commit stream
            // failure from a pre-commit one, and replays the whole turn.
            ...(snapshot.control.lastError.attribution?.streamOutputCommitted !== undefined
              ? { streamOutputCommitted: snapshot.control.lastError.attribution.streamOutputCommitted }
              : {}),
            // T-501: the finer fact plus the two facts that choose the recovery branch.
            // Without them the headless owner can only ever refuse a resend, never
            // resume from the anchor or reconcile the committed tool result.
            ...(snapshot.control.lastError.attribution?.commitProvenance !== undefined
              ? { commitProvenance: snapshot.control.lastError.attribution.commitProvenance }
              : {}),
            ...(snapshot.control.lastError.attribution?.durableRecoveryAnchorId
              ? {
                  durableRecoveryAnchorId:
                    snapshot.control.lastError.attribution.durableRecoveryAnchorId,
                }
              : {}),
            ...(snapshot.control.lastError.attribution?.awaitingToolResultReconciliation !== undefined
              ? {
                  awaitingToolResultReconciliation:
                    snapshot.control.lastError.attribution.awaitingToolResultReconciliation,
                }
              : {}),
            ...(snapshot.control.lastError.attribution?.reconciliationState !== undefined
              ? {
                  reconciliationState:
                    snapshot.control.lastError.attribution.reconciliationState,
                }
              : {}),
          },
        }
      : {}),
    ...(snapshot.goal ? { goalStatus: snapshot.goal.status } : {}),
    ...(todos.length > 0 ? { todos } : {}),
    lastActivityAt: extra.lastActivityAt,
    ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
    createdAt: extra.createdAt,
  };
}

/** 两条 summary 是否等价（conflation：等价则不产 delta）。 */
function summariesEqual(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.workspaceId === b.workspaceId &&
    a.parentSessionId === b.parentSessionId &&
    a.title === b.title &&
    a.titleSource === b.titleSource &&
    a.phase === b.phase &&
    a.sessionEnded === b.sessionEnded &&
    a.hasBackgroundWork === b.hasBackgroundWork &&
    JSON.stringify(a.executionLiveness ?? null) === JSON.stringify(b.executionLiveness ?? null) &&
    a.foregroundExecutionId === b.foregroundExecutionId &&
    a.foregroundTurn?.turnId === b.foregroundTurn?.turnId &&
    a.foregroundTurn?.inputId === b.foregroundTurn?.inputId &&
    a.foregroundTurn?.executionId === b.foregroundTurn?.executionId &&
    a.foregroundTurn?.outcome === b.foregroundTurn?.outcome &&
    a.foregroundStartedAt === b.foregroundStartedAt &&
    JSON.stringify(a.testActivity ?? null) === JSON.stringify(b.testActivity ?? null) &&
    // phase 翻转 / 结算 / 在跑子代理数变化永不被 conflation 吃掉；反之只改 node 的事件在这里判等
    // （真实系统里它仍会因 lastActivityAt 推进而产帧——那是活动事实，语义不变）。
    JSON.stringify(a.workflowActivity ?? null) === JSON.stringify(b.workflowActivity ?? null) &&
    JSON.stringify(a.pendingInteraction ?? null) === JSON.stringify(b.pendingInteraction ?? null) &&
    JSON.stringify(a.queuePause ?? null) === JSON.stringify(b.queuePause ?? null) &&
    JSON.stringify(a.lastFailure ?? null) === JSON.stringify(b.lastFailure ?? null) &&
    a.pendingInteractionSummary?.permissionCount === b.pendingInteractionSummary?.permissionCount &&
    a.pendingInteractionSummary?.userInputCount === b.pendingInteractionSummary?.userInputCount &&
    a.goalStatus === b.goalStatus &&
    JSON.stringify(a.todos ?? null) === JSON.stringify(b.todos ?? null) &&
    a.lastActivityAt === b.lastActivityAt &&
    a.lastAssistantPreview === b.lastAssistantPreview &&
    a.createdAt === b.createdAt
  );
}

/**
 * 一个 workspace 的 sessions-index 归约态：Map<sessionId, SessionSummary> +
 * upsert/remove delta 生成（conflation key = sessionId）。
 */
export class SessionsIndexProjection {
  private readonly summaries = new Map<string, SessionSummary>();

  constructor(
    readonly workspaceId: string,
    readonly logEpoch: string,
  ) {}

  /** 用某会话的最新 snapshot 更新其 summary；变化则返回 upsert delta，否则空。 */
  upsertFromConversation(
    snapshot: ConversationSnapshot,
    extra: Omit<SessionSummaryDeriveExtra, "workspaceId">,
  ): SessionsIndexDelta[] {
    const summary = deriveSessionSummary(snapshot, {
      workspaceId: this.workspaceId,
      ...extra,
    });
    const prev = this.summaries.get(summary.sessionId);
    // 降级防御（stored→live 切换窗口）：冷恢复的 live 投影在 hydration 补齐
    // meta 之前 title 为空、record 时间可能被 resume 重置——store 种子里的
    // 稳定字段不得被降级值覆盖（否则侧栏表现为"原会话消失、冒出新任务"）。
    if (prev) {
      // sessions-index 读侧要区分“存储/协议物理标题”和“用户显式重命名”。
      // 冷恢复 live 投影在 hydration 补齐前可能只有 default/generated 标题；旧 seed 若已是
      // custom，不得被这类自动标题降级，否则侧边栏会把用户手动标题闪回生成标题。
      if (prev.titleSource === "custom" && summary.titleSource !== "custom") {
        summary.title = prev.title;
        summary.titleSource = prev.titleSource;
      } else if (!summary.title && prev.title) {
        summary.title = prev.title;
        // 旧 store seed 的 titleSource 可缺省；冷投影的
        // default 只是暂态值。保住标题时也要保住“字段缺省”，否则
        // summariesEqual 会产生一帧无产品变化的 upsert。
        if (prev.titleSource === undefined) {
          delete summary.titleSource;
        } else {
          summary.titleSource = prev.titleSource;
        }
      }
      if (prev.createdAt > 0 && summary.createdAt > prev.createdAt) {
        summary.createdAt = prev.createdAt;
      }
      if (!summary.lastAssistantPreview && prev.lastAssistantPreview) {
        summary.lastAssistantPreview = prev.lastAssistantPreview;
      }
      // 冷恢复的 live 投影在 hydration 完成前 phase 是初始 draft。
      // 会话一旦有过真实内容就不可能退回 draft；若用它覆盖非 draft 基线，
      // 打开一个历史任务就会广播一帧「completedSuccess→draft」纯降级 delta，
      // UI 列表行状态被清空、对应 workspace 列表整体重查（表现为"点开任务列表重新加载"）。
      // phase/sessionEnded/goalStatus 同窗口同源，一并保基线。
      if (summary.phase === "draft" && prev.phase !== "draft") {
        summary.phase = prev.phase;
        summary.sessionEnded = prev.sessionEnded;
        if (prev.foregroundTurn) summary.foregroundTurn = prev.foregroundTurn;
        if (summary.goalStatus === undefined && prev.goalStatus !== undefined) {
          summary.goalStatus = prev.goalStatus;
        }
      }
    }
    if (prev && summariesEqual(prev, summary)) return [];
    this.summaries.set(summary.sessionId, summary);
    return [{ op: "session.upserted", session: summary }];
  }

  /** 直接放入一条 summary（冷启动/无 live projection 的 store 会话）。 */
  seed(summary: SessionSummary): void {
    this.summaries.set(summary.sessionId, summary);
  }

  /**
   * 兼容迁移后的 store 重读只补齐缺失摘要；已有 live/seed 状态不能被冷存储默认态覆盖。
   * 返回 delta 供 publisher 推进 seq，并通知已经在线的列表订阅者。
   */
  insertSeedIfMissing(summary: SessionSummary): SessionsIndexDelta[] {
    if (this.summaries.has(summary.sessionId)) return [];
    this.summaries.set(summary.sessionId, summary);
    return [{ op: "session.upserted", session: summary }];
  }

  /** 移除某会话；命中则返回 remove delta。 */
  remove(sessionId: string): SessionsIndexDelta[] {
    if (!this.summaries.has(sessionId)) return [];
    this.summaries.delete(sessionId);
    return [{ op: "session.removed", sessionId }];
  }

  has(sessionId: string): boolean {
    return this.summaries.has(sessionId);
  }

  /** 当前全量快照（sessions 无序，排序是客户端逻辑）。 */
  getSnapshot(): SessionsIndexSnapshot {
    return {
      protocolVersion: 1,
      workspaceId: this.workspaceId,
      logEpoch: this.logEpoch,
      sessions: [...this.summaries.values()],
    };
  }
}
