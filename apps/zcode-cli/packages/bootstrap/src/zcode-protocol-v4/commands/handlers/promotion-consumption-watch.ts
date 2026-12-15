import type { TraceContext } from "@zcode/contracts";
import type { QueueItem } from "@zcode/shared/zcode-protocol-v4";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

/**
 * A promoted prompt turn that ends without persisting its own input (model
 * creation failure, a pre-prompt fault) leaves the session_input ledger row
 * admitted after the queue row was already removed. The Host then re-seeds the
 * row from the ledger into a projection the runtime no longer knows: the head
 * becomes unreservable (guard.queueItemReserved) and unremovable
 * (queue.dispositionUnknown), and the UI keeps saying it is checking the Host.
 *
 * Watch the started turn once: while the ledger row is still admitted after the
 * turn settled, put the input back into the runtime queue and hold the queue
 * with an error pause so auto-drain does not spin on the same failed promotion.
 */
export function watchPromotedInputConsumption(params: {
  host: V4CommandCoreHost;
  record: V4SessionRecordView;
  queueItem: Pick<QueueItem, "queueItemId">;
  completion: Promise<unknown> | undefined;
  traceContext: TraceContext;
}): void {
  const { host, record, queueItem, completion, traceContext } = params;
  if (!completion || !host.getSessionInputDisposition) return;
  void completion
    .then(async () => {
      const status = await host.getSessionInputDisposition?.(
        record.app.sessionId,
        queueItem.queueItemId,
      );
      if (status !== "admitted") return;
      const adopted = await record.app.runtime.recoverAdmittedPendingInput?.({
        pendingInputId: queueItem.queueItemId,
        traceContext,
      });
      if (!adopted) return;
      await record.app.setQueueAutoDrain(false, {
        traceContext,
        pauseReason: "error",
        pauseOrigin: "system",
        pauseReasonCode: "promotion_failed",
        pauseReasonDetail: "the promoted turn ended before the message was delivered",
      });
      host.logger?.warn?.("v4 promoted input restored after the turn ended unconsumed", {
        event: "zcode_protocol.v4.promotion_input_restored",
        module: "bootstrap.zcode_protocol",
        sessionId: record.app.sessionId,
        queueItemId: queueItem.queueItemId,
      });
      await host.afterLegacyStateMutation?.(record, "queue_promotion_unconsumed");
    })
    .catch((error: unknown) => {
      host.logger?.warn?.("v4 promoted input restore failed", {
        event: "zcode_protocol.v4.promotion_input_restore_failed",
        module: "bootstrap.zcode_protocol",
        sessionId: record.app.sessionId,
        queueItemId: queueItem.queueItemId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}
