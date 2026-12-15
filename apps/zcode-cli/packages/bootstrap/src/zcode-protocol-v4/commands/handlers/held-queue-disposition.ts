import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

// T-857: the held-queue decision (keep / clear-and-send, the operator-hold
// check and the confirmation binding), moved out of session-flow.ts unchanged
// apart from the fail-closed binding.

/** held（inputRouting.mode=choice）下 sendText/sendGoalCommand 缺 disposition → 拒绝。 */
class V4HeldQueueDispositionRequiredError extends Error {
  readonly reasonCode = "heldQueueDispositionRequired";
  constructor() {
    super("held queue requires heldQueueDisposition (clearQueueAndSend | keepQueueAndSend)");
    this.name = "V4HeldQueueDispositionRequiredError";
  }
}

/** 确认框打开后队列被另一端增删：旧确认不能继续清空/保留并发送。 */
class V4HeldQueueConfirmationStaleError extends Error {
  readonly reasonCode = "guard.heldQueueConfirmationStale";
  constructor() {
    super("paused queue changed after send confirmation opened");
    this.name = "V4HeldQueueConfirmationStaleError";
  }
}

/**
 * §9 (SAIHANDOFF MODE-2): the held queue is a deliberate operator pause
 * (durable fact pauseOrigin=user / stopped / manual). An unattended sender
 * (agent_runtime/import) must not start a turn on it — its keepQueueAndSend
 * would keep the queued items but still auto-start work the operator parked.
 * The sender parks truthfully instead; error-held queues (pauseOrigin=system)
 * keep today's deliver-and-repair behavior.
 */
class V4HeldQueueOperatorHoldRefusedError extends Error {
  readonly reasonCode = "heldQueueOperatorHoldRefused";
  constructor(sessionId: string) {
    super(`held queue is an operator pause; unattended sender refused: ${sessionId}`);
    this.name = "V4HeldQueueOperatorHoldRefusedError";
  }
}

/** §9: only a declared machine provenance is unattended; legacy senders and real_user stay attended. */
function isUnattendedQueueSender(provenance: { origin?: unknown } | undefined): boolean {
  const origin = provenance?.origin;
  return origin === "agent_runtime" || origin === "import";
}

export async function applyHeldQueueDisposition(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  disposition: "clearQueueAndSend" | "keepQueueAndSend" | undefined,
  expectedQueueItemIds?: readonly string[],
  provenance?: { origin?: unknown },
): Promise<void> {
  const routing = host.getInputRoutingMode?.(record.app.sessionId) ?? null;
  if (routing !== "choice") return;
  if (!disposition) {
    throw new V4HeldQueueDispositionRequiredError();
  }
  // §9 cause-aware admission: keepQueueAndSend from an unattended producer on an
  // operator-held queue is a masked auto-start. The durable fact decides the
  // cause; missing/unreadable facts fail closed as operator holds, while a
  // system/error hold (or a durable autoDrain=true) keeps the unattended path
  // that §8 relies on to repair error-paused sessions.
  if (disposition === "keepQueueAndSend" && isUnattendedQueueSender(provenance)) {
    const fact = (await host.getQueueAutoDrainFact?.(record.app.sessionId)) ?? null;
    const operatorHold =
      fact === null ||
      (!fact.autoDrain &&
        (fact.pauseOrigin === "user" ||
          fact.pauseReason === "stopped" ||
          fact.pauseReason === "manual" ||
          // A pause fact with no cause markers at all is a legacy/partial row:
          // fail closed as an operator hold. Technical holds always name their
          // cause (error/system_error), so they never land here.
          (fact.pauseOrigin === undefined && fact.pauseReason === undefined)));
    if (operatorHold) {
      throw new V4HeldQueueOperatorHoldRefusedError(record.app.sessionId);
    }
  }
  // T-857: a destructive clear needs the operator's queue binding and both
  // lookups, else stale (the composer asks again). A missing lookup is never "present".
  if (expectedQueueItemIds || disposition === "clearQueueAndSend") {
    const sessionId = record.app.sessionId;
    const lookupsAvailable =
      typeof host.getQueueLength === "function" && typeof host.getQueueItem === "function";
    const sameItems =
      expectedQueueItemIds !== undefined &&
      lookupsAvailable &&
      new Set(expectedQueueItemIds).size === expectedQueueItemIds.length &&
      host.getQueueLength!(sessionId) === expectedQueueItemIds.length &&
      expectedQueueItemIds.every((queueItemId) => host.getQueueItem!(sessionId, queueItemId) != null);
    if (!sameItems) {
      throw new V4HeldQueueConfirmationStaleError();
    }
  }
  if (disposition === "clearQueueAndSend") {
    await record.app.clearQueueItems();
  }
}
