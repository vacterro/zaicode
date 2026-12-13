/**
 * T-750 / MODE2-40 §2: authoritative message disposition for mid-turn queue
 * lifecycle actions (Cancel, Edit, Suuna, and queue promotion).
 *
 * The old UI treated `noop + queue.itemMissing` as "the model consumed this
 * message". Queue absence proves nothing of the sort: the item may have been
 * cancelled already, promoted, discarded, failed, or simply be a stale
 * renderer projection. The Host now answers with the durable ledger
 * disposition; this module maps that answer to operator-facing behavior.
 *
 * Expected lifecycle races are SILENT (log + compact deduplicated inline
 * status only). Only a real refusal (authority/guard) is worth a toast.
 */
import { zaicodeActiveText } from "@/i18n/activeText.js";

export type QueueMessageLifecycleState =
  | "pending"
  | "deferred"
  | "editing"
  | "dispatching"
  | "consumed"
  | "cancelled"
  | "failed"
  | "unknown";

export type QueueCancelDisposition =
  | "cancelled"
  | "already-cancelled"
  | "consumed"
  | "dispatching"
  | "discarded"
  | "failed"
  | "unknown"
  | "refused";

/**
 * Derive the current live lifecycle state of a projected queue item.
 * Distinguishes pending, deferred, editing, and dispatching before settlement.
 */
export function resolveQueueItemLifecycleState(
  item: {
    queueItemId: string;
    dispatch: { state: string };
    delivery: { admitted: string; fallbackReasonCode?: string };
    steer: { state: string; reasonCode?: string };
  },
  options?: {
    editingQueueItemId?: string | null;
    pendingEditQueueItemId?: string | null;
  },
): Extract<QueueMessageLifecycleState, "pending" | "deferred" | "editing" | "dispatching"> {
  if (
    item.dispatch.state === "reserved" ||
    item.dispatch.state === "promoting" ||
    item.steer.state === "submitting"
  ) {
    return "dispatching";
  }
  if (
    options?.editingQueueItemId === item.queueItemId ||
    options?.pendingEditQueueItemId === item.queueItemId
  ) {
    return "editing";
  }
  if (
    item.delivery.admitted === "queue" ||
    Boolean(item.delivery.fallbackReasonCode) ||
    Boolean(item.steer.reasonCode)
  ) {
    return "deferred";
  }
  return "pending";
}

/** Map a settled cancel/lifecycle disposition to its canonical 8-state value. */
export function lifecycleStateFromDisposition(
  disposition: QueueCancelDisposition,
): Extract<
  QueueMessageLifecycleState,
  "dispatching" | "consumed" | "cancelled" | "failed" | "unknown"
> {
  switch (disposition) {
    case "cancelled":
    case "already-cancelled":
      return "cancelled";
    case "consumed":
      return "consumed";
    case "dispatching":
      return "dispatching";
    case "failed":
    case "discarded":
      return "failed";
    default:
      return "unknown";
  }
}

export function classifyQueueCancelAck(ack: {
  status: string;
  reasonCode?: string | null;
}): QueueCancelDisposition {
  if (ack.status === "accepted") return "cancelled";
  if (ack.status === "noop" || ack.status === "duplicate") {
    switch (ack.reasonCode) {
      case "queue.alreadyCancelled":
        return "already-cancelled";
      case "queue.alreadyConsumed":
        return "consumed";
      case "queue.dispatchInProgress":
        return "dispatching";
      case "queue.alreadyDiscarded":
        return "discarded";
      case "queue.deliveryFailed":
        return "failed";
      case "queue.dispositionUnknown":
      // Legacy code from older hosts: absence is NOT proof of consumption.
      case "queue.itemMissing":
      default:
        return "unknown";
    }
  }
  if (ack.reasonCode === "guard.queueItemReserved") return "dispatching";
  return "refused";
}

/**
 * Classify an expected lifecycle race ACK from Edit, Suuna, or queue promotion.
 * Returns `null` when the ACK is not a lifecycle race (i.e. accepted or a real
 * guard/authority refusal that still belongs to the caller's refusal path).
 */
export function classifyQueueLifecycleRaceAck(ack: {
  status: string;
  reasonCode?: string | null;
}): Exclude<QueueCancelDisposition, "cancelled" | "refused"> | null {
  if (ack.status === "accepted") return null;
  if (ack.status === "noop" || ack.status === "duplicate") {
    const disposition = classifyQueueCancelAck(ack);
    return disposition === "cancelled" || disposition === "refused" ? null : disposition;
  }
  if (ack.reasonCode === "guard.queueItemReserved") return "dispatching";
  return null;
}

/** A refusal the operator must be told about (a guard/authority boundary). */
export function queueCancelNeedsReport(disposition: QueueCancelDisposition): boolean {
  return disposition === "refused";
}

/** Terminal dispositions worth reconciling a stale projection against. */
export function queueCancelNeedsReconcile(disposition: QueueCancelDisposition): boolean {
  return (
    disposition === "already-cancelled" ||
    disposition === "consumed" ||
    disposition === "discarded" ||
    disposition === "dispatching" ||
    disposition === "failed" ||
    disposition === "unknown"
  );
}

/** A confirmed gone/terminal target is a lifecycle race, not an operator error. */
export function isQueueItemGoneAck(ack: {
  status: string;
  reasonCode?: string | null;
}): boolean {
  return (
    (ack.status === "noop" || ack.status === "duplicate") &&
    (ack.reasonCode === "queue.itemMissing" ||
      ack.reasonCode === "queue.alreadyConsumed" ||
      ack.reasonCode === "queue.alreadyCancelled" ||
      ack.reasonCode === "queue.dispatchInProgress" ||
      ack.reasonCode === "queue.alreadyDiscarded" ||
      ack.reasonCode === "queue.deliveryFailed")
  );
}

/** Inline lifecycle text for dispositions the operator may briefly see. */
export function queueCancelInlineNotice(
  disposition: QueueCancelDisposition,
): { key: string; message: string } | null {
  switch (disposition) {
    case "consumed":
      // T-779: the model already took this message. The row is reconciled and
      // the operator's delete/recall gesture has nothing left to cancel; a
      // "cannot be recalled" banner is an expected lifecycle race, not an
      // operator error.
      return null;
    case "dispatching":
      return {
        key: "dispatching",
        message: zaicodeActiveText("chat.queue.notice.dispatching"),
      };
    case "failed":
      return {
        key: "failed",
        message: zaicodeActiveText("chat.queue.notice.failed"),
      };
    case "unknown":
      return {
        key: "unknown",
        message: zaicodeActiveText("chat.queue.notice.unknown"),
      };
    default:
      return null;
  }
}
