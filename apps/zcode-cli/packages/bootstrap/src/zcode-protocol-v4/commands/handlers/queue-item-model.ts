import type { QueueItem } from "@zcode/shared/zcode-protocol-v4";
import type { V4CommandCoreHost, V4SessionRecordView } from "../types.js";

/**
 * T-40: a queued message keeps the model it was written for. When that provider has
 * since been removed, the pin can only fail, and the operator may already have moved
 * the chat to a working model: then the message goes out on the chat's model.
 *
 * Only the operator's own later choice replaces a pin. A live provider keeps it, and
 * when the chat's provider is gone too the pin stays and the turn names its cause.
 */
export async function withDeliverableModel(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  item: QueueItem,
): Promise<QueueItem> {
  const pinned = item.modelSelection;
  if (!pinned || !host.ensureProviderAvailable) return item;
  const current = record.app.runtime.getSessionModelSelection();
  if (!current || current.providerId === pinned.providerId) return item;
  const sessionId = record.app.sessionId;
  if ((await host.ensureProviderAvailable(sessionId, pinned.providerId)).available) return item;
  if (!(await host.ensureProviderAvailable(sessionId, current.providerId)).available) return item;
  host.logger?.info?.("v4 queued message goes out on the chat's model", {
    event: "zcode_protocol.v4.queue_item_model_replaced",
    module: "bootstrap.zcode_protocol",
    sessionId,
    queueItemId: item.queueItemId,
    pinnedModel: `${pinned.providerId}/${pinned.modelId}`,
    chatModel: `${current.providerId}/${current.modelId}`,
  });
  return { ...item, modelSelection: current };
}
