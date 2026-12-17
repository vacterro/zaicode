// 冷恢复：把 session_input 账本里的 admitted 输入还原成可执行队列。
//
// 旧实现（discardPersistedPendingSteerInputs）在 resume 时把每条 admitted 一律
// settle 成 discarded/session_resumed：事件日志只在内存，重启后投影为空，于是
// “清扫”实际等于“删除用户已 ACK 的排队输入”。本模块把这段语义反过来——账本是
// 唯一 durable 的队列事实，恢复时按 admitted_sequence 顺序重放成 TurnSteerQueued
// 事件，让 reducer/projection/gateway 走原本的 live 路径，不引入第二套队列模型。
//
// 三条边界：
// 1. 只恢复 admitted。promoted 已经进 transcript，重放会造成第二次执行；cancelled/
//    discarded/failed 是终态，永不自动复活。
// 2. 执行前先证明没有已提交的 promotion。promoted_message_id 或 transcript 里同
//    sourceCommandId 的 user message 任一存在，都判定“已执行”，只把账本收口成
//    promoted（幂等），绝不重投。
// 3. 恢复不创造权限。这里只还原“曾被接受的输入事实”；命令语义（cc / goal）在消费
//    时仍走 gateway 的 canonical admission，重启不会把存储文本升格成新的 operator
//    authority，也不会绕过 RECONCILE_REAUTH_REQUIRED。

import { SessionEventType, createSessionEvent } from "../deps.js";
import type {
  MessageId,
  SessionEvent,
  TraceContext,
  TurnId,
  TurnInputIntentMetadata,
} from "../deps.js";
import type { SessionInputRecord } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { measureUtf8Bytes, previewInput } from "../helpers/index.js";

/** 恢复结果：调用方据此写 SessionResumed 的 recoveredSteerInputCount 与观测日志。 */
export interface RecoveredPendingInputs {
  /** 真正重放成 queued 的条数（用户可见的待执行队列长度增量）。 */
  recovered: number;
  /** 判定为已执行、只收口账本、不重投的条数。 */
  alreadyPromoted: number;
  /** 属于已死后台进程的通知条数（单独分类，不伪装成仍在工作）。 */
  backgroundNotifications: number;
  /** 因账本不可读等错误而无法恢复的条数；绝不静默丢弃。 */
  failed: number;
}

/** 账本 kind：后台 wake 的进程随 CLI 退出而死亡，恢复分类必须与用户输入区分。 */
const BACKGROUND_NOTIFICATION_KIND = "backgroundNotification";

/**
 * 恢复顺序：用户在队列里拖拽过，durable 事实是 intent/order 里的 queuePosition，
 * 不是 admission 序号——按 admitted_sequence 重放会把用户的手动重排悄悄还原成
 * 入队顺序（TEST-05）。重排时 Core 会给投影内每一项都写 queuePosition，之后新入队
 * 的项没有位置（应排在最后），因此缺失位置 = Infinity 再按 admission 序打破平局。
 */
function recoveryOrderOf(record: SessionInputRecord): number {
  for (const candidate of [record.payload.conversationInputIntent, record.payload.intent]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const order = (candidate as Record<string, unknown>).order;
    const position =
      order && typeof order === "object" && !Array.isArray(order)
        ? (order as Record<string, unknown>).queuePosition
        : (candidate as Record<string, unknown>).queuePosition;
    if (typeof position === "number" && Number.isInteger(position) && position >= 0) {
      return position;
    }
  }
  return Number.POSITIVE_INFINITY;
}

function sortByRecoveryOrder(records: readonly SessionInputRecord[]): SessionInputRecord[] {
  return [...records].sort((left, right) => {
    const leftPosition = recoveryOrderOf(left);
    const rightPosition = recoveryOrderOf(right);
    if (leftPosition !== rightPosition) return leftPosition < rightPosition ? -1 : 1;
    return left.admittedSequence - right.admittedSequence;
  });
}

/**
 * 判断账本条目是否已经被消费过。
 *
 * promotion 是「账本置 promoted + user message/parts」的同一事务，所以
 * promoted_message_id 是唯一权威。transcript 侧再查 sourceCommandId 是为了覆盖
 * 旧版本写入的历史行（那时 promotion 只写 message 不写账本），以及 ACK 丢失后
 * 已被另一路径提升的记录。任一命中都表示“不要再执行一次”。
 */
function promotedMessageOf(
  record: SessionInputRecord,
  messagesBySourceCommandId: ReadonlyMap<string, MessageId>,
): MessageId | null {
  if (record.status === "promoted") return record.promotedMessageID ?? null;
  if (record.promotedMessageID) return record.promotedMessageID;
  const sourceCommandId = sourceCommandIdOf(record);
  if (!sourceCommandId) return null;
  const compacted =
    record.kind === "compact"
      ? messagesBySourceCommandId.get(COMPACT_PROOF_PREFIX + sourceCommandId)
      : undefined;
  return messagesBySourceCommandId.get(sourceCommandId) ?? compacted ?? null;
}

/**
 * A manual `/compact` writes no user message: the timeline part of its compaction,
 * anchored to the same sourceCommandId, is its only transcript proof. It counts for a
 * compact row only, and only once the compaction ended by itself: one cut by a crash
 * or a Stop (started, retrying, interrupted) is no proof, so its input runs once more
 * after the restart.
 */
const COMPACT_PROOF_PREFIX = "compact:";
/** Endings a compaction reaches by itself; an unknown status proves nothing. */
const FINISHED_COMPACTION = new Set(["completed", "skipped", "failed"]);

function finishedCompactionCommandOf(part: unknown): string | undefined {
  const timeline = part as {
    type?: unknown;
    timelineType?: unknown;
    sourceCommandId?: unknown;
    status?: unknown;
  };
  if (timeline.type !== "timeline" || timeline.timelineType !== "context_compaction") {
    return undefined;
  }
  if (!FINISHED_COMPACTION.has(String(timeline.status))) return undefined;
  return typeof timeline.sourceCommandId === "string" && timeline.sourceCommandId.length > 0
    ? timeline.sourceCommandId
    : undefined;
}

export function intentOf(record: SessionInputRecord): TurnInputIntentMetadata | undefined {
  const payload = record.payload;
  let resolved: TurnInputIntentMetadata | undefined;
  for (const candidate of [payload.intent, payload.conversationInputIntent]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const value = candidate as Record<string, unknown>;
    if (typeof value.sourceCommandId !== "string" || value.sourceCommandId.length === 0) {
      continue;
    }
    // 只接受完整形（含 admission 序号/投递语义）的 metadata；残缺对象会让
    // 消费端在 drain 时重新猜 delivery，正是冷热分叉的来源，宁可不用。
    if (typeof value.admissionSeq !== "number" || typeof value.admittedAt !== "number") continue;
    resolved = candidate as TurnInputIntentMetadata;
    break;
  }
  if (!resolved) return undefined;
  if (!resolved.provenance) {
    const convIntent = payload.conversationInputIntent as Record<string, unknown> | undefined;
    const intentCandidate = payload.intent as Record<string, unknown> | undefined;
    const fallbackProv =
      (convIntent?.provenance as TurnInputIntentMetadata["provenance"] | undefined) ??
      (intentCandidate?.provenance as TurnInputIntentMetadata["provenance"] | undefined) ??
      ((payload as Record<string, unknown>).provenance as TurnInputIntentMetadata["provenance"] | undefined);
    if (fallbackProv) {
      return {
        ...resolved,
        provenance: fallbackProv,
      };
    }
    // Wave 1: 两条 bridge 都漏写 provenance 的历史行没有任何授权事实。
    // 旧回退按 commandId 前缀猜 `real_user`，等于给一条来源不明的陈旧输入
    // 发放人类权限——正是本 wave 要消除的升级路径。这里 fail-closed 成 unknown：
    // 真正的操作者重发一次，live admission 会把它分类为 real_user。
    const sourceCommandId = resolved.sourceCommandId;
    return {
      ...resolved,
      provenance: {
        sourceCommandId,
        ...(resolved.queueItemId ? { queueItemId: resolved.queueItemId } : {}),
        ...(resolved.clientId ? { clientId: resolved.clientId } : {}),
        origin: "unknown" as const,
        source: "unknown" as const,
        humanAuthored: false,
      },
    };
  }
  return resolved;
}

export async function promotedMessageForLedgerRow(
  runtime: AgentRuntimeInternal,
  record: SessionInputRecord,
): Promise<MessageId | null> {
  return promotedMessageOf(record, await indexPersistedUserMessages(runtime));
}

export function sourceCommandIdOf(record: SessionInputRecord): string | undefined {
  const intent = intentOf(record);
  if (intent) return intent.sourceCommandId;
  const payload = record.payload;
  for (const candidate of [payload.intent, payload.conversationInputIntent]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const value = (candidate as Record<string, unknown>).sourceCommandId;
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/**
 * 已有 transcript user message 的 sourceCommandId 索引（冷恢复防重投的第二道证据）；
 * 手动 compact 的完成证明以 COMPACT_PROOF_PREFIX 键入同一索引。
 */
async function indexPersistedUserMessages(
  runtime: AgentRuntimeInternal,
): Promise<Map<string, MessageId>> {
  const index = new Map<string, MessageId>();
  if (!runtime.sessionStore) return index;
  try {
    const messages = await runtime.sessionStore.messages({ sessionID: runtime.sessionId });
    for (const message of messages) {
      for (const part of message.parts ?? []) {
        const compacted = finishedCompactionCommandOf(part);
        const key = compacted ? COMPACT_PROOF_PREFIX + compacted : undefined;
        if (key && !index.has(key)) index.set(key, message.info.id);
      }
      if (message.info.role !== "user") continue;
      const sourceCommandId = message.info.anchor?.sourceCommandId;
      if (typeof sourceCommandId !== "string" || sourceCommandId.length === 0) continue;
      if (!index.has(sourceCommandId)) index.set(sourceCommandId, message.info.id);
    }
  } catch {
    // 读失败不是“没有消息”：交给 promotion 事务的状态守卫兜底（账本仍 admitted 才
    // 允许提升，第二次提升被 promoteSessionInput 的幂等守卫拒绝），不让恢复直接失败。
  }
  return index;
}

/**
 * 冷恢复入口：把 durable admitted 输入重放回 runtime。
 *
 * 顺序语义：账本 admitted_sequence 就是 admission 顺序，遍历即按原序重放；
 * TurnSteerQueued 的 reducer 按 pendingInputId 原地合并，同 id 不会重复入队，
 * 因此重复 resume（两个窗口 / 二次重启）是幂等的。
 */
export async function recoverPersistedPendingSteerInputs(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<RecoveredPendingInputs> {
  const result: RecoveredPendingInputs = {
    recovered: 0,
    alreadyPromoted: 0,
    backgroundNotifications: 0,
    failed: 0,
  };
  if (!this.sessionStore?.listSessionInputs) return result;

  let admitted: SessionInputRecord[];
  try {
    admitted = await this.sessionStore.listSessionInputs({
      sessionID: this.sessionId,
      status: "admitted",
    });
  } catch (error) {
    // 读不到账本时必须让恢复显式降级，而不是假装“队列为空”。
    result.failed += 1;
    this.logger?.warn("Failed to read admitted session inputs on resume", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "session_input.resume_recovery_read_failed",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "failed",
    });
    return result;
  }
  if (admitted.length === 0) return result;
  // 账本按 admitted_sequence 返回；用户重排过的队列必须按 durable queuePosition 重放。
  const recoveryOrder = sortByRecoveryOrder(admitted);

  const promotedMessages = await indexPersistedUserMessages(this);
  const livePendingIds = new Set(
    (await this.rebuildProjection()).pendingSteerInputs.map((item) => item.pendingInputId),
  );

  for (const record of recoveryOrder) {
    // 后台 wake 的 worker 已随进程退出死亡：单独计数并留痕，不能把一条死进程的
    // 通知显示成“仍在工作”，也不能把它当用户 handoff 重新执行模型轮。
    if (record.kind === BACKGROUND_NOTIFICATION_KIND) {
      result.backgroundNotifications += 1;
      continue;
    }
    const promoted = promotedMessageOf(record, promotedMessages);
    if (promoted) {
      // 已执行：只把账本收口成 promoted。settleSessionInput 只动 admitted 行，
      // 并发下若另一进程已提升，这里的调用自然是 no-op。
      try {
        await this.sessionStore.markSessionInputPromoted?.({
          id: record.id,
          sessionID: this.sessionId,
          promotedMessageID: promoted,
        });
      } catch (error) {
        this.logger?.warn("Failed to settle already-promoted input on resume", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "session_input.resume_settle_failed",
          module: "core.runtime",
          sessionInputId: record.id,
          status: "failed",
        });
      }
      result.alreadyPromoted += 1;
      continue;
    }
    if (livePendingIds.has(record.id)) {
      // 本进程已经持有该项（重复 resume / 并发 hydration）：不重复重放。
      continue;
    }
    if (!(await replayAdmittedInput.call(this, record, traceContext, result))) {
      result.failed += 1;
    }
  }

  this.logger?.info("Recovered persisted pending inputs", {
    alreadyPromoted: result.alreadyPromoted,
    backgroundNotifications: result.backgroundNotifications,
    event: "session_input.resume_recovered",
    failed: result.failed,
    module: "core.runtime",
    recovered: result.recovered,
    sessionId: this.sessionId,
    status: "completed",
  });
  return result;
}

async function replayAdmittedInput(
  this: AgentRuntimeInternal,
  record: SessionInputRecord,
  traceContext: TraceContext,
  result: RecoveredPendingInputs,
): Promise<boolean> {
  const text = typeof record.payload.text === "string" ? record.payload.text : "";
  const intent = intentOf(record);
  const attachments = intent?.attachmentRefs ?? [];
  // 与 live admission 同一空输入判据：纯附件条目合法，text+attachments 都空才是坏行。
  if (text.trim().length === 0 && attachments.length === 0) {
    // 计数由调用方统一加（返回值 false），这里只留可观测日志，避免重复计 failed。
    this.logger?.warn("Skipped empty admitted session input on resume", {
      event: "session_input.resume_replay_empty",
      module: "core.runtime",
      sessionInputId: record.id,
      status: "failed",
    });
    return false;
  }
  const targetTurnId = ("deferred" as TurnId);
  const event: SessionEvent = createSessionEvent(
    SessionEventType.TurnSteerQueued,
    this.sessionId,
    {
      pendingInputId: record.id,
      ...(intent?.sourceCommandId ? { inputId: intent.sourceCommandId } : {}),
      input: text,
      inputPreview: previewInput(text),
      inputSize: measureUtf8Bytes(text),
      ...(intent?.kind ? { commandKind: intent.kind } : {}),
      // 恢复项一律按 queue 语义重建：它是“等待下一轮”的事实。原 delivery=guide
      // 只对早已结束的那一轮有意义，重放成 guide 会让它挂到不存在的 turn 上。
      delivery: "queue" as const,
      ...(intent ? { intent: { ...intent, admittedDelivery: "queue" as const } } : {}),
      targetTurnId,
      queueLength: result.recovered + 1,
    },
    { traceId: traceContext.traceId, turnId: targetTurnId },
  );
  await this.appendEvent(event, traceContext);
  result.recovered += 1;
  return true;
}


/**
 * Adopt ONE admitted ledger row into this runtime's pending inputs.
 *
 * The v4 Host can hold a projected queue row seeded from the durable ledger after
 * the runtime already discarded its pending input (a promotion whose started turn
 * failed before persisting the user prompt). Reservation and removal walk the
 * runtime projection, so an admitted row must exist there again before it can be
 * promoted or cancelled. Re-use the cold-resume replay path, not a second queue.
 */
export async function adoptAdmittedPendingInput(
  runtime: AgentRuntimeInternal,
  pendingInputId: string,
  traceContext: TraceContext,
): Promise<boolean> {
  if (!runtime.sessionStore?.getSessionInputById) return false;
  let record: SessionInputRecord | null;
  try {
    record = await runtime.sessionStore.getSessionInputById(pendingInputId);
  } catch {
    return false;
  }
  if (
    !record ||
    String(record.sessionID) !== String(runtime.sessionId) ||
    record.status !== "admitted"
  ) {
    return false;
  }
  const sourceCommandId = intentOf(record)?.sourceCommandId;
  if (sourceCommandId && runtime.activeTurn?.inputId === sourceCommandId) {
    // The admitted row is the active turn's own input, still in its pre-persist window.
    return false;
  }
  const promoted = await promotedMessageForLedgerRow(runtime, record);
  if (promoted) {
    // The transcript already carries this sourceCommandId: settle the row,
    // never run the same accepted input a second time.
    await runtime.sessionStore.markSessionInputPromoted?.({
      id: record.id,
      sessionID: runtime.sessionId,
      promotedMessageID: promoted,
    }).catch(() => undefined);
    return false;
  }
  const live = (await runtime.rebuildProjection()).pendingSteerInputs.some(
    (item) => item.pendingInputId === pendingInputId,
  );
  if (live) return true;
  const result: RecoveredPendingInputs = {
    recovered: 0,
    alreadyPromoted: 0,
    backgroundNotifications: 0,
    failed: 0,
  };
  return await replayAdmittedInput.call(runtime, record, traceContext, result);
}

export async function recoverAdmittedPendingInput(
  this: AgentRuntimeInternal,
  options: { pendingInputId: string; traceContext?: TraceContext },
): Promise<boolean> {
  return await adoptAdmittedPendingInput(
    this,
    options.pendingInputId,
    options.traceContext ?? this.rootTraceContext,
  );
}
