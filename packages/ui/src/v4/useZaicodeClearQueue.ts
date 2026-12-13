import { useCallback, useRef } from "react";
import type { QueueState } from "@zcode/shared/zcode-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { clearZaicodeAutoGoalTail } from "@/zaicode/zaicodeAutoGoalTail.js";

/** cancelled = taken out now; gone = it was no longer there to take; refused = the Host said no (and it was shown). */
export type ZaicodeQueueCancelResult = "cancelled" | "gone" | "refused";

/**
 * Cancels every waiting message, one durable command each, from the tail: the turn may
 * end meanwhile and start the head, and the head is then the only one that still runs.
 * The message being delivered belongs to the running turn (Stop is what ends it). A
 * refusal ends the walk: the rest would meet the same one, and it is already on screen.
 */
export async function clearZaicodeQueue(
  items: QueueState["items"],
  cancelItem: (queueItemId: string) => Promise<ZaicodeQueueCancelResult>,
): Promise<string[]> {
  const removed: string[] = [];
  for (const item of items.filter((candidate) => candidate.dispatch.state === "queued").reverse()) {
    const result = await cancelItem(item.queueItemId);
    if (result === "refused") break;
    if (result === "cancelled") removed.unshift(item.text);
  }
  return removed;
}

/** T-827: "Clear the queue", for the button, the hotkey and Night Hunt's way back. */
export function useZaicodeClearQueue({
  sessionId,
  workspaceKey,
  readQueue,
  cancelItem,
}: {
  sessionId: string | null;
  workspaceKey: string;
  readQueue: () => QueueState | null;
  cancelItem: (queueItemId: string) => Promise<ZaicodeQueueCancelResult>;
}): () => void {
  const { intl } = useZCodeIntl();
  const running = useRef(false);
  const latest = useRef({ readQueue, cancelItem });
  latest.current = { readQueue, cancelItem };
  return useCallback(() => {
    const queue = latest.current.readQueue();
    if (!sessionId || !queue || running.current) return;
    running.current = true;
    // The goal that waits for the queue to run dry is the queue's last item in all but name.
    clearZaicodeAutoGoalTail(workspaceKey, sessionId);
    void clearZaicodeQueue(queue.items, latest.current.cancelItem)
      .then((removed) => {
        if (removed.length === 0) return;
        toast(intl.formatMessage({ id: "chat.queue.cleared" }, { count: removed.length }), {
          durationMs: 10_000,
          dismissible: true,
          // Nothing the operator wrote is lost to a wrong key.
          actionLabel: intl.formatMessage({ id: "chat.message.copy" }),
          onAction: () => void navigator.clipboard?.writeText(removed.join("\n\n---\n\n")),
        });
      })
      .finally(() => {
        running.current = false;
      });
  }, [intl, sessionId, workspaceKey]);
}
