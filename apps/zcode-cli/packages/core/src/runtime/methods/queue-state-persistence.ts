// queue 授权位（autoDrain）的 durable 事实。
//
// 为什么需要：QueueAutoDrainChanged 只进内存事件日志，冷启动后投影从空开始、
// queue.autoDrain 落回默认 true。于是「用户手动暂停的队列」在重启后会自己跑起来
// ——暂停是一条用户裁决，不是进程内缓存，必须跨重启存活。
//
// 载体选择：session_entry 已经是会话级 durable 键值面（v4/command_fact、
// runtime/model_selection 同构），复用它可以避免为单个布尔位做 schema migration。
// 注意 session_entry.id 是**全局**主键：id 必须带 sessionId，否则第二个会话写入时
// upsert 会把第一行整条搬走（session_id 也被改），全库只剩一个会话的暂停事实，
// 冷启动枚举多个 error-paused 会话就永远只看得到最后一个。读取按 session_id+type，
// 所以这里换 id 不会漏掉旧行。
import {
  ZAICODE_QUEUE_UNANSWERED_LIMIT,
  zaicodeTurnFailurePause,
} from "@zcode/shared/zaicode-queue-failure";
import { projectExecutionErrorPayload } from "../../errors/error-payload.js";
import { turnCommitFacts } from "../helpers/turn-commit-facts.js";
import type { CoreError } from "@zcode/contracts";
import type { SessionEvent, TraceContext, SessionId } from "../deps.js";
import { SESSION_ENTRY_QUEUE_STATE, SessionEventType } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

// 常量住在 contracts，与存储 adapter 读取时用的键是同一个字面量。
export { SESSION_ENTRY_QUEUE_STATE };

const QUEUE_STATE_ENTRY_ID_PREFIX = "v4_queue_state";

export async function settleRemovedSessionInput(
  runtime: AgentRuntimeInternal,
  pendingInputId: string,
  reason: "user_removed" | "promoted",
): Promise<void> {
  if (reason !== "user_removed") return;
  // 先写入 cancelled 终态，确保重启能区分主动取消和输入丢失。
  await runtime.sessionStore?.settleSessionInput?.({
    id: pendingInputId,
    sessionID: runtime.sessionId,
    status: "cancelled",
    reason: "user_removed",
  });
}

export interface QueueAutoDrainFact {
  autoDrain: boolean;
  pauseReason?: "stopped" | "manual" | "error" | "system_error";
  pauseOrigin?: "user" | "system";
  pauseReasonCode?: string;
  /** T-826: the refusing side's own sentence (one bounded line), shown beside the pause. */
  pauseReasonDetail?: string;
}

/**
 * T-649 §8: the recovery sweep must not be able to overwrite a newer operator
 * Stop. The fence is the durable pause episode the recovery planned from; a
 * store that supports compare-and-set writes only while that episode is still
 * current. A stale decision is a no-op, never a later write.
 */
export interface QueueAutoDrainFence {
  pauseOrigin?: string;
  pauseReason?: string;
  pauseReasonCode?: string | null;
  headItemId?: string;
  pausedAt?: number;
}

export class QueueAutoDrainFenceConflictError extends Error {
  readonly code = "queue_auto_drain_fence_conflict";
  constructor(sessionId: string) {
    super(`queue auto-drain was fenced out for ${sessionId}: a newer operator decision won`);
    this.name = "QueueAutoDrainFenceConflictError";
  }
}

/**
 * 把授权位写进 durable entry。
 *
 * 失败语义：显式命令（setAutoDrain）要求 fail-closed——调用方 await 到异常后
 * ACK 失败，绝不向用户宣称一个重启后不成立的暂停；隐式暂停（stop/turn error）
 * 必须让 Stop 先成功，调用方自行 catch 并留痕。
 */
export async function persistQueueAutoDrainFact(
  this: AgentRuntimeInternal,
  fact: QueueAutoDrainFact,
  traceContext: TraceContext,
  fence?: QueueAutoDrainFence,
): Promise<boolean> {
  const store = this.sessionStore;
  if (!store?.saveSessionEntry) return true;
  if (fence && store.compareAndSetSessionQueueAutoDrain) {
    const written = await store.compareAndSetSessionQueueAutoDrain({
      sessionID: this.sessionId as SessionId,
      expected: fence,
    });
    if (!written) return false;
    this.logger?.debug("Persisted queue auto-drain fact through the episode fence", {
      event: "queue_auto_drain.persisted_fenced",
      module: "core.runtime",
      autoDrain: fact.autoDrain,
      sessionId: this.sessionId,
      status: "completed",
      traceId: traceContext.traceId,
    });
    return true;
  }
  const now = Date.now();
  await store.saveSessionEntry({
    id: `${QUEUE_STATE_ENTRY_ID_PREFIX}:${this.sessionId}`,
    sessionID: this.sessionId as SessionId,
    type: SESSION_ENTRY_QUEUE_STATE,
    time: { created: now, updated: now },
    data: {
      autoDrain: fact.autoDrain,
      ...(fact.pauseReason ? { pauseReason: fact.pauseReason } : {}),
      ...(fact.pauseOrigin ? { pauseOrigin: fact.pauseOrigin } : {}),
      ...(fact.pauseReasonCode ? { pauseReasonCode: fact.pauseReasonCode } : {}),
      ...(fact.pauseReasonDetail ? { pauseReasonDetail: fact.pauseReasonDetail } : {}),
    },
  });
  this.logger?.debug("Persisted queue auto-drain fact", {
    event: "queue_auto_drain.persisted",
    module: "core.runtime",
    autoDrain: fact.autoDrain,
    sessionId: this.sessionId,
    status: "completed",
    traceId: traceContext.traceId,
  });
  return true;
}

export interface ImplicitQueuePauseOptions {
  /**
   * The operator's own Stop already wrote `operator_stopped` before aborting.
   * The turn catch must not replace that authority with a system_error fact.
   */
  operatorStopped?: boolean;
  /** Stable terminal reason for the banner and recovery classification. */
  reasonCode?: string;
  /** The cause's own sentence; the banner shows it next to the reason. */
  detail?: string;
}

/**
 * 隐式暂停（TurnError / Stop / compact 中断）：授权位变了但没人发命令。
 * 这里吞掉持久化失败并告警——Stop 的语义优先；失败意味着下次启动可能按默认
 * autoDrain 继续，这条降级必须可观测。
 */
export async function persistImplicitQueuePause(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  options: ImplicitQueuePauseOptions = {},
): Promise<void> {
  // The operator's stop wrote its own fact before the abort; overwriting it
  // here would turn a deliberate Stop into a generic runtime failure and let
  // the retry policy treat it as transient.
  if (options.operatorStopped === true) return;
  try {
    await persistQueueAutoDrainFact.call(
      this,
      {
        autoDrain: false,
        pauseOrigin: "system",
        pauseReason: "system_error",
        ...(options.reasonCode ? { pauseReasonCode: options.reasonCode } : {}),
        ...(options.detail ? { pauseReasonDetail: options.detail } : {}),
      },
      traceContext,
    );
  } catch (error) {
    this.logger?.warn("Failed to persist implicit queue pause", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "queue_auto_drain.persist_failed",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "failed",
    });
  }
}

/**
 * A failed turn ends itself, not the accepted inputs behind it: they stay, held until the operator or the
 * bounded recovery continues them. Both ways a turn can fail come here - inside its run and before its model
 * exists. The second one used to leave only the live banner, so after a restart the same held queue carried
 * no durable reason and the host recovery never looked at it (T-826).
 */
export async function holdQueueAfterFailedTurn(
  this: AgentRuntimeInternal,
  coreError: CoreError,
  fallbackMessage: string,
  traceContext: TraceContext,
  turnEvents: readonly SessionEvent[] = [],
): Promise<void> {
  const answered =
    turnEvents.some((event) => event.type === SessionEventType.ModelComplete) ||
    turnCommitFacts(turnEvents).commitProvenance !== undefined;
  this.unansweredTurns = answered ? 0 : this.unansweredTurns + 1;
  if ((await this.rebuildProjection()).pendingSteerInputs.length === 0) return;
  this.queueAutoDrain = false;
  this.queueExternalDrainActive = false;
  // SAIHANDOFF MODE-2-3 D4: the typed cause travels with the pause; "the response failed" alone made
  // recovery re-derive a classification from the banner.
  const pause = describeFailedTurnPause.call(this, coreError, fallbackMessage);
  await persistImplicitQueuePause.call(this, traceContext, pause);
}

/** The named cause and the count of unanswered turns, for every writer of a pause after a failed turn (T-40). */
export function describeFailedTurnPause(
  this: Pick<AgentRuntimeInternal, "unansweredTurns">,
  error: unknown,
  fallbackMessage: string,
): { reasonCode: string; detail?: string } {
  const type = (error as { type?: unknown } | null | undefined)?.type;
  return zaicodeTurnFailurePause(
    {
      ...projectExecutionErrorPayload(error, fallbackMessage),
      ...(typeof type === "string" ? { type } : {}),
    },
    this.unansweredTurns,
  );
}

/** The model answered: the messages held back because it did not (T-826) go on, and only those. */
export async function releaseQueueAfterAnsweredTurn(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  const held = this.unansweredTurns >= ZAICODE_QUEUE_UNANSWERED_LIMIT && !this.queueAutoDrain;
  this.unansweredTurns = 0;
  if (!held) return;
  try {
    // The fence keeps an operator's own pause written meanwhile: then this is a no-op.
    await this.setQueueAutoDrain({
      autoDrain: true,
      traceContext,
      expected: { pauseReasonCode: "turns_unanswered" },
    });
  } catch (error) {
    this.logger?.warn("The queue stays held after an answered turn", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "queue_auto_drain.release_refused",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "failed",
    });
  }
}
