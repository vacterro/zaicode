import { memo, useEffect, useMemo, useState } from "react";
import type { QueueItem, UserInputRow } from "@zcode/shared/zcode-protocol-v4";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";
import { ConversationTurnRow } from "@/v4/ConversationTurnRow.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";

interface ConversationPendingGuideListProps {
  context: ConversationRowRenderContext;
  items: readonly QueueItem[];
  turnId: string;
  /** T-738: which pending guide currently has its inline editor open. */
  editingItemId?: string | null;
  onEdit?: (queueItemId: string) => void;
  onSaveEdit?: (queueItemId: string, newText: string) => Promise<void> | void;
  onCancelEdit?: (queueItemId: string) => void;
  /** Cancel THIS message only; never the turn. */
  onCancel?: (queueItemId: string) => void;
  /** Return the pending guide to the ordinary after-current-turn queue. */
  onReturnToQueue?: (queueItemId: string) => void;
}

function pendingGuideRow(item: QueueItem, turnId: string): UserInputRow {
  return {
    rowId: -(item.order.admissionSeq + 1),
    turnId,
    productTurnId: turnId,
    entityId: item.queueItemId,
    kind: "userInput",
    text: item.text,
    origin: "realUser",
    sourceCommandId: item.sourceCommandId,
    clientId: item.clientId,
    attachments: item.attachments,
    createdAt: item.admittedAt,
    createdAtSeq: item.order.admissionSeq,
  };
}

function PendingGuideItem({
  item,
  turnId,
  context,
  status,
  editing,
  onEdit,
  onSaveEdit,
  onCancelEdit,
  onCancel,
  onReturnToQueue,
}: {
  item: QueueItem;
  turnId: string;
  context: ConversationRowRenderContext;
  status: string;
  editing: boolean;
  onEdit?: (queueItemId: string) => void;
  onSaveEdit?: (queueItemId: string, newText: string) => Promise<void> | void;
  onCancelEdit?: (queueItemId: string) => void;
  onCancel?: (queueItemId: string) => void;
  onReturnToQueue?: (queueItemId: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const [draft, setDraft] = useState(item.text);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (editing) setDraft(item.text);
  }, [editing, item.text]);
  const row = useMemo(() => pendingGuideRow(item, turnId), [item, turnId]);
  const isInjecting = item.dispatch.state === "promoting" || item.dispatch.state === "reserved";
  // T-748 / MODE2-37 §9+§11: a deferred guide is still a guide that simply has
  // to wait for a safe boundary. The defer reason is the truthful disposition,
  // never a failure.
  const deferredReason =
    item.steer?.state === "steering" ? item.steer.reasonCode ?? null : null;
  const deliveryState = editing
    ? "editing"
    : saving
      ? "saving"
      : isInjecting
        ? "injecting"
        : "waiting";
  const deliveryLabel =
    deliveryState === "editing"
      ? intl.formatMessage({ id: "chat.queue.guideEditing", defaultMessage: "Editing" })
      : deliveryState === "saving"
        ? intl.formatMessage({ id: "chat.queue.guideSaving", defaultMessage: "Saving…" })
        : deliveryState === "injecting"
          ? intl.formatMessage({
              id: "chat.queue.guideInjecting",
              defaultMessage: "Injecting into next model request…",
            })
          : deferredReason === "guide.permissionPending"
            ? intl.formatMessage({
                id: "chat.queue.guideWaitingPermission",
                defaultMessage: "Waiting for delivery — access decision pending",
              })
            : intl.formatMessage({
                id: "chat.queue.guideWaiting",
                defaultMessage: "Waiting for the next safe model step",
              });
  const attachments = item.attachments ?? [];
  return (
    <div
      data-v4-pending-guide-item={item.queueItemId}
      data-pending-guide-state={item.dispatch.state}
      data-pending-guide-lifecycle={deliveryState}
      className="flex flex-col gap-1"
    >
      <ConversationTurnRow row={row} context={context} userInputStatus={status} />
      {editing ? (
        <div className="flex items-end gap-1 pl-4">
          <textarea
            data-v4-pending-guide-edit-input={item.queueItemId}
            value={draft}
            rows={2}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            className="min-h-10 min-w-0 flex-1 resize-y rounded-lg border border-border bg-surface-raised px-2 py-1 text-ui-base text-foreground outline-none"
          />
          <Button
            type="button"
            size="sm"
            data-v4-pending-guide-edit-save={item.queueItemId}
            disabled={saving}
            onClick={() => {
              if (draft === item.text) {
                onCancelEdit?.(item.queueItemId);
                return;
              }
              setSaving(true);
              void Promise.resolve(onSaveEdit?.(item.queueItemId, draft)).finally(() => setSaving(false));
            }}
          >
            {intl.formatMessage({ id: "common.save" })}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-v4-pending-guide-edit-cancel={item.queueItemId}
            disabled={saving}
            onClick={() => onCancelEdit?.(item.queueItemId)}
          >
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1 pl-4">
          <span
            data-v4-pending-guide-delivery={deliveryState}
            className="mr-auto text-ui-xs text-foreground-subtlest"
          >
            {deliveryLabel}
            {attachments.length > 0
              ? ` · ${attachments.length} ${attachments.map((att) => att.fileName).join(", ")}`
              : ""}
          </span>
          {onEdit ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-v4-pending-guide-edit={item.queueItemId}
              disabled={isInjecting}
              onClick={() => onEdit(item.queueItemId)}
            >
              {intl.formatMessage({ id: "chat.queue.edit" })}
            </Button>
          ) : null}
          {onCancel ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-v4-pending-guide-cancel={item.queueItemId}
              disabled={isInjecting}
              onClick={() => onCancel(item.queueItemId)}
            >
              {intl.formatMessage({ id: "chat.queue.remove" })}
            </Button>
          ) : null}
          {onReturnToQueue ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-v4-pending-guide-return={item.queueItemId}
              disabled={isInjecting}
              onClick={() => onReturnToQueue(item.queueItemId)}
            >
              {intl.formatMessage({
                id: "chat.queue.returnToQueue",
                defaultMessage: "Queue after this turn",
              })}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ConversationPendingGuideListImpl({
  context,
  items,
  turnId,
  editingItemId = null,
  onEdit,
  onSaveEdit,
  onCancelEdit,
  onCancel,
  onReturnToQueue,
}: ConversationPendingGuideListProps) {
  const { intl } = useZCodeIntl();
  const status = intl.formatMessage({ id: "chat.message.turnSteer.pending" });

  if (items.length === 0) return null;
  return (
    <div data-v4-pending-guide-list="true" className="flex flex-col gap-5 pt-5">
      {items.map((item) => (
        <PendingGuideItem
          key={item.queueItemId}
          item={item}
          turnId={turnId}
          context={context}
          status={status}
          editing={editingItemId === item.queueItemId}
          onEdit={onEdit}
          onSaveEdit={onSaveEdit}
          onCancelEdit={onCancelEdit}
          onCancel={onCancel}
          onReturnToQueue={onReturnToQueue}
        />
      ))}
    </div>
  );
}

export const ConversationPendingGuideList = memo(ConversationPendingGuideListImpl);
