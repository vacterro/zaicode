// sessions-index topic：列表活性数据源；conflated 最新态，永不溢出。
import { z } from "zod";
import { RECONCILIATION_STATE, TURN_COMMIT_PROVENANCE } from "../replay-safety.js";
import { timestampSchema } from "./core.js";
import { sessionWorkflowActivitySchema } from "./sessions-index-workflow-activity.js";
import { executionLivenessSchema } from "../execution-liveness.js";
import {
  foregroundTurnSchema,
  goalStateSchema,
  interactionAutoResolutionSchema,
  sessionMetaStateSchema,
  sessionPhaseSchema,
} from "./snapshot.js";

export const sessionPendingInteractionSummarySchema = z.object({
  interactionId: z.string(),
  kind: z.enum(["permission", "userInput"]),
  // 只下发轻量工具身份，侧栏据此区分 AskUserQuestion 与其他阻塞确认；不携带问题或答案。
  toolName: z.string().optional(),
  autoResolution: interactionAutoResolutionSchema.optional(),
});
export type SessionPendingInteractionSummary = z.infer<
  typeof sessionPendingInteractionSummarySchema
>;

export const pendingInteractionSummarySchema = z.object({
  permissionCount: z.number().int().nonnegative(),
  userInputCount: z.number().int().nonnegative(),
});
export type PendingInteractionSummary = z.infer<typeof pendingInteractionSummarySchema>;

/**
 * ZAICODE T-493: 队列暂停事实的轻量镜像，供后台恢复在 pane 未挂载时发现 error-paused
 * 队列。只装裁决要的字段；不下发消息文本、附件或完整队列。optional 兼容旧 frame / 旧 CLI。
 */
export const sessionQueuePauseSummarySchema = z.object({
  autoDrain: z.boolean(),
  itemCount: z.number().int().nonnegative(),
  headItemId: z.string().optional(),
  pauseReason: z.string().optional(),
  pauseOrigin: z.string().optional(),
  pauseReasonCode: z.string().optional(),
});
export type SessionQueuePauseSummary = z.infer<typeof sessionQueuePauseSummarySchema>;

/**
 * ZAICODE T-493 (handoff 2): the failure facts a session's last error carries, so a
 * background owner can classify a request-shaped rejection WITHOUT a pane ever being
 * mounted. The classifiable evidence only -- no prompt text, no request body, no
 * provider payload beyond its own error code and message.
 */
export const sessionFailureSummarySchema = z
  .object({
    /** ModelErrorCode / fault code the projection recorded. */
    code: z.string().max(160),
    /** ModelFailureReason value, e.g. "invalid_request". */
    reason: z.string().max(160).optional(),
    providerErrorCode: z.string().max(160).optional(),
    providerErrorMessage: z.string().max(600).optional(),
    /** Provider classifier verdict, when one ran. */
    providerFailureClass: z.string().max(80).optional(),
    providerId: z.string().max(160).optional(),
    modelId: z.string().max(160).optional(),
    connectionId: z.string().max(160).optional(),
    accountId: z.string().max(160).optional(),
    routerUrl: z.string().max(300).optional(),
    routerInstanceId: z.string().max(160).optional(),
    statusCode: z.number().int().min(100).max(599).optional(),
    errorPhase: z.string().max(80).optional(),
    exceptionKind: z.string().max(80).optional(),
    retryable: z.boolean().optional(),
    /**
     * T-500: visible output was already committed when the request failed. The
     * headless retry owner reads it to refuse a whole-turn replay of committed work.
     */
    streamOutputCommitted: z.boolean().optional(),
    /**
     * T-501: what the failed turn committed, in `TurnCommitProvenance` vocabulary, plus
     * the two facts that pick the recovery branch instead of a plain refusal. Without
     * these the headless owner can only ever say "unsafe to resend", never "resume from
     * this anchor" or "reconcile this committed tool result".
     */
    commitProvenance: z.enum(TURN_COMMIT_PROVENANCE).optional(),
    durableRecoveryAnchorId: z.string().min(1).max(200).optional(),
    awaitingToolResultReconciliation: z.boolean().optional(),
    /** T-505 / SRC-358: Authoritative multi-state reconciliation status. */
    reconciliationState: z.enum(RECONCILIATION_STATE).optional(),
    /** When the failure was recorded (the error's own `at`). */
    at: timestampSchema,
  })
  .strict();
export type SessionFailureSummary = z.infer<typeof sessionFailureSummarySchema>;

/** 侧栏 Todo 镜像：TodoWrite 条目的状态 + 截断文本，数量有界。 */
export const SESSION_TODO_SUMMARY_MAX_ITEMS = 40;
export const SESSION_TODO_SUMMARY_MAX_CHARS = 120;
export const sessionTodoSummaryItemSchema = z.object({
  status: z.enum(["pending", "inProgress", "completed"]),
  content: z.string(),
});
export type SessionTodoSummaryItem = z.infer<typeof sessionTodoSummaryItemSchema>;

export const sessionSummarySchema = z.object({
  sessionId: z.string(),
  workspaceId: z.string(),
  // fork 树。
  parentSessionId: z.string().optional(),
  title: z.string(),
  // custom = 用户显式重命名；default/generated 都不是产品语义上的手动标题。
  // optional 是为了兼容旧 sessions-index frame / 旧持久化摘要。
  titleSource: sessionMetaStateSchema.shape.titleSource.optional(),
  phase: sessionPhaseSchema,
  foregroundTurn: foregroundTurnSchema.optional(),
  sessionEnded: z.boolean(),
  // 列表小圆点用（此处保留布尔，避免为侧栏订阅整个 backgroundWorks）。
  hasBackgroundWork: z.boolean(),
  /** Current runtime ownership, separate from transcript progress and legacy stored claims. */
  executionLiveness: executionLivenessSchema.optional(),
  foregroundExecutionId: z.string().min(1).optional(),
  foregroundStartedAt: timestampSchema.optional(),
  /** Derived from live execution, never session titles or completed tool output. */
  testActivity: z
    .object({
      count: z.number().int().positive(),
      commands: z.array(z.string().max(160)).max(3),
    })
    .optional(),
  // 侧栏工作流运行行：有界的 run 摘要，
  // 只装画迷你轨道要的字段；会话没有任何 run 时缺席。optional 兼容旧 frame / 旧 CLI。
  workflowActivity: sessionWorkflowActivitySchema.optional(),
  // ZAICODE T-493: 队列暂停事实（error-paused 队列的后台恢复发现源）。队列空且
  // autoDrain 时缺席。optional 兼容旧 frame / 旧 CLI。
  queuePause: sessionQueuePauseSummarySchema.optional(),
  // ZAICODE T-493 (handoff 2): 最近一次失败的可分类证据，供后台恢复在 pane 未挂载时
  // 判定 request-shaped 拒绝并决定安全恢复动作。可选字段，兼容旧 frame / 旧 CLI。
  lastFailure: sessionFailureSummarySchema.optional(),
  pendingInteraction: sessionPendingInteractionSummarySchema.optional(),
  // 侧栏只需要 kind/count，不下发问题、命令或答案等敏感 payload。
  // optional 兼容旧 sessions-index frame / stored summary。
  pendingInteractionSummary: pendingInteractionSummarySchema.optional(),
  goalStatus: goalStateSchema.shape.status.optional(),
  // 侧栏 Todo 镜像（ZAICODE）；无 TodoWrite 时缺席。optional 兼容旧 frame / 旧 CLI。
  todos: z.array(sessionTodoSummaryItemSchema).max(SESSION_TODO_SUMMARY_MAX_ITEMS).optional(),
  // 未读推导：客户端本地记 lastSeenActivityAt 比较（不用 seq，epoch 会重置）。
  lastActivityAt: timestampSchema,
  // ≤120 字符。
  lastAssistantPreview: z.string().optional(),
  createdAt: timestampSchema,
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const sessionsIndexSnapshotSchema = z.object({
  protocolVersion: z.literal(1),
  workspaceId: z.string(),
  // host 级列表日志代际（与各 session 的 logEpoch 无关）。
  logEpoch: z.string(),
  // 无序；排序是客户端展示逻辑。
  sessions: z.array(sessionSummarySchema),
});
export type SessionsIndexSnapshot = z.infer<typeof sessionsIndexSnapshotSchema>;

export const sessionsIndexDeltaSchema = z.discriminatedUnion("op", [
  // conflation key = sessionId。
  z.object({ op: z.literal("session.upserted"), session: sessionSummarySchema }),
  z.object({ op: z.literal("session.removed"), sessionId: z.string() }),
]);
export type SessionsIndexDelta = z.infer<typeof sessionsIndexDeltaSchema>;

/** sessions-index topic key 构造（与 parseSessionsIndexTopic 对偶）。 */
export function sessionsIndexTopic(workspaceId: string): string {
  return `sessions-index/${workspaceId}`;
}

/** sessions-index topic key 解析（"sessions-index/<workspaceId>"）。 */
export function parseSessionsIndexTopic(topic: string): string | null {
  if (!topic.startsWith("sessions-index/")) return null;
  const workspaceId = topic.slice("sessions-index/".length);
  return workspaceId.length > 0 ? workspaceId : null;
}
