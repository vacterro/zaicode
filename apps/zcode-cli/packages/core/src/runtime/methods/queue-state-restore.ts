// 冷恢复：把 durable queue 授权位还原成投影事实。
//
// QueueAutoDrainChanged 只在内存事件里；重启后投影从空开始，queue.autoDrain 会落回
// 默认 true。于是「用户手动暂停的队列」会自己跑起来。这里在 resume 时读回
// session_entry 事实，并且在 true（恢复）时补发同样的事件，让投影与 runtime 一致。
//
// 恢复不创造权限：autoDrain 只是「允许自动提升队首」的调度闸门，不是 operator
// 授权；被恢复的输入仍要在消费时走 canonical admission（cc/goal 的授权检查不变）。
import { SessionEventType, createSessionEvent } from "../deps.js";
import type { SessionId, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { ZAICODE_QUEUE_UNANSWERED_LIMIT } from "@zcode/shared/zaicode-queue-failure";
import { SESSION_ENTRY_QUEUE_STATE, type QueueAutoDrainFact } from "./queue-state-persistence.js";

function readQueueAutoDrainFact(data: unknown): QueueAutoDrainFact | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const value = data as Record<string, unknown>;
  if (typeof value.autoDrain !== "boolean") return null;
  const pauseReason =
    value.pauseReason === "stopped" ||
    value.pauseReason === "manual" ||
    value.pauseReason === "error" ||
    value.pauseReason === "system_error"
      ? value.pauseReason
      : undefined;
  const pauseOrigin =
    value.pauseOrigin === "user" || value.pauseOrigin === "system" ? value.pauseOrigin : undefined;
  return {
    autoDrain: value.autoDrain,
    ...(pauseReason ? { pauseReason } : {}),
    ...(pauseOrigin ? { pauseOrigin } : {}),
    ...(typeof value.pauseReasonCode === "string"
      ? { pauseReasonCode: value.pauseReasonCode }
      : {}),
    ...(typeof value.pauseReasonDetail === "string"
      ? { pauseReasonDetail: value.pauseReasonDetail }
      : {}),
  };
}

/**
 * resume 时调用一次。返回是否恢复了暂停（供 SessionResumed 观测字段）。
 *
 * 语义：
 * - 没有 durable 事实 = 从未被显式改过 → 保持默认 true，不改行为。
 * - 事实是 false → runtime 与投影都必须是暂停；补发事件让冷投影拿到同一状态。
 * - 事实是 true → 保持可自动 drain。
 */
export async function restorePersistedQueueAutoDrain(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
): Promise<boolean> {
  const store = this.sessionStore;
  if (!store?.sessionEntries) return false;
  let fact: QueueAutoDrainFact | null = null;
  try {
    const entries = await store.sessionEntries({
      sessionID: this.sessionId as SessionId,
      type: SESSION_ENTRY_QUEUE_STATE,
    });
    for (const entry of entries) {
      // 固定 id upsert，正常只有一行；取最后一条以兼容未来可能的历史行。
      fact = readQueueAutoDrainFact(entry.data) ?? fact;
    }
  } catch (error) {
    // 读不到不等于“没暂停过”。按暂停处理：让用户显式恢复，而不是静默自动执行。
    this.logger?.warn("Failed to read queue auto-drain fact on resume", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "queue_auto_drain.resume_read_failed",
      module: "core.runtime",
      sessionId: this.sessionId,
      status: "failed",
    });
    this.queueAutoDrain = false;
    this.queueExternalDrainActive = false;
    await appendQueueAutoDrainEvent.call(
      this,
      { autoDrain: false, pauseReason: "system_error" },
      traceContext,
    );
    return true;
  }
  if (!fact) return false;
  this.queueAutoDrain = fact.autoDrain;
  if (!fact.autoDrain) {
    // The count lives in memory; without it a restart would spend two more messages per window (T-826).
    if (fact.pauseReasonCode === "turns_unanswered")
      this.unansweredTurns = ZAICODE_QUEUE_UNANSWERED_LIMIT;
    // 暂停事实只存在于 durable store，冷投影需要一条事件才看得见。
    this.queueExternalDrainActive = false;
    await appendQueueAutoDrainEvent.call(this, fact, traceContext);
    return true;
  }
  // 恢复态是默认值，无需事件；外部 drain 窗口留空（后续有排队项时自然走 promote）。
  return false;
}

async function appendQueueAutoDrainEvent(
  this: AgentRuntimeInternal,
  fact: QueueAutoDrainFact,
  traceContext: TraceContext,
): Promise<void> {
  await this.appendEvent(
    createSessionEvent(
      SessionEventType.QueueAutoDrainChanged,
      this.sessionId,
      {
        autoDrain: fact.autoDrain,
        ...(fact.pauseReason ? { pauseReason: fact.pauseReason } : {}),
        ...(fact.pauseOrigin ? { pauseOrigin: fact.pauseOrigin } : {}),
        ...(fact.pauseReasonCode
          ? { pauseReasonCode: fact.pauseReasonCode, reasonCode: fact.pauseReasonCode }
          : {}),
        ...(fact.pauseReasonDetail ? { pauseReasonDetail: fact.pauseReasonDetail } : {}),
      },
      { traceId: traceContext.traceId },
    ),
    traceContext,
  );
}
