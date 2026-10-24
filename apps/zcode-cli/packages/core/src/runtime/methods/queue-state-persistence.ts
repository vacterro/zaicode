// queue 授权位（autoDrain）的 durable 事实。
//
// 为什么需要：QueueAutoDrainChanged 只进内存事件日志，冷启动后投影从空开始、
// queue.autoDrain 落回默认 true。于是「用户手动暂停的队列」在重启后会自己跑起来
// ——暂停是一条用户裁决，不是进程内缓存，必须跨重启存活。
//
// 载体选择：session_entry 已经是会话级 durable 键值面（v4/command_fact、
// runtime/model_selection 同构），复用它可以避免为单个布尔位做 schema migration，
// 也天然按 session 隔离。写入用固定 id 做 upsert，所以重复 pause/resume 只留一行。
import type { TraceContext, SessionId } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export const SESSION_ENTRY_QUEUE_STATE = "v4/queue_state";

const QUEUE_STATE_ENTRY_ID = "v4_queue_state";

export interface QueueAutoDrainFact {
  autoDrain: boolean;
  pauseReason?: "stopped" | "manual" | "error" | "system_error";
  pauseOrigin?: "user" | "system";
  pauseReasonCode?: string;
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
): Promise<void> {
  const store = this.sessionStore;
  if (!store?.saveSessionEntry) return;
  const now = Date.now();
  await store.saveSessionEntry({
    id: QUEUE_STATE_ENTRY_ID,
    sessionID: this.sessionId as SessionId,
    type: SESSION_ENTRY_QUEUE_STATE,
    time: { created: now, updated: now },
    data: {
      autoDrain: fact.autoDrain,
      ...(fact.pauseReason ? { pauseReason: fact.pauseReason } : {}),
      ...(fact.pauseOrigin ? { pauseOrigin: fact.pauseOrigin } : {}),
      ...(fact.pauseReasonCode ? { pauseReasonCode: fact.pauseReasonCode } : {}),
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
}

/**
 * 隐式暂停（TurnError / Stop / compact 中断）：授权位变了但没人发命令。
 * 这里吞掉持久化失败并告警——Stop 的语义优先；失败意味着下次启动可能按默认
 * autoDrain 继续，这条降级必须可观测。
 */
export async function persistImplicitQueuePause(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<void> {
  try {
    await persistQueueAutoDrainFact.call(
      this,
      { autoDrain: false, pauseOrigin: "system", pauseReason: "system_error" },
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
