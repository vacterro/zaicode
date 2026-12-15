/* oxlint-disable eslint(max-lines) -- queue 面板同时持有行内编辑草稿、拖拽排序和提升按钮的准入状态，拆分会把同一条队列行的状态机拆到两个文件。 */
import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  TID_V4_QUEUE,
  TID_V4_QUEUE_ITEM,
  TID_V4_QUEUE_ITEM_DELETE,
  TID_V4_QUEUE_ITEM_EDIT,
  TID_V4_QUEUE_ITEM_EDIT_CANCEL,
  TID_V4_QUEUE_ITEM_EDIT_INPUT,
  TID_V4_QUEUE_ITEM_EDIT_SAVE,
  TID_V4_QUEUE_ITEM_SEND_NOW,
  testId,
} from "@zcode/shared";
import type { AttachmentRef, QueueState } from "@zcode/shared/zcode-protocol-v4";
import { isZaicodeProductMode } from "@zcode/shared";
import {
  ArrowUpFromLine,
  ChevronDown,
  ChevronUp,
  GripVertical,
  PaperclipIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import { splitZaicodeAutoGoal, withZaicodeAutoGoal } from "@/zaicode/zaicodeAutoGoal.js";
import { useZaicodeUiPrefs } from "@/zaicode/zaicodeUiPrefs.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { runUserAction, runUserActionAsync } from "@/lib/userActionTelemetry.js";
import { resolveV4QueueReorderAnchor, restrictQueueDragToPanel } from "./queueDragOrder.js";
import {
  countUnprovenQueueAttachments,
  isDurableQueueAttachment,
} from "./queueAttachmentDurability.js";
import { zaicodeQueuePauseBannerMode } from "@zcode/shared/zaicode-queue-failure";
import { ConversationQueuePauseBanner } from "./ConversationQueuePauseBanner.js";
import { useZaicodeClearQueueHotkey } from "./useZaicodeClearQueueHotkey.js";

interface ConversationQueuePanelProps {
  queue: QueueState;
  /** 删除队列项（deleteQueueItem command）。 */
  onDeleteItem?: (queueItemId: string) => void;
  /** T-827: takes every waiting message out of the queue. */
  onClearQueue?: () => void;
  /** 打开该排队项的行内编辑器（就地改文本；composer 不动）。 */
  onEditItem?: (queueItemId: string) => void;
  /** 保存行内编辑（editQueueItem command）。 */
  onSaveEditItem?: (queueItemId: string, newText: string) => Promise<void> | void;
  /** 放弃行内编辑（排队内容原样保留）。 */
  onCancelEditItem?: (queueItemId: string) => void;
  /** 当前打开行内编辑器的项；null = 没有打开的编辑器。 */
  editingQueueItemId?: string | null;
  /** 正在等待 edit ACK / 投影核对的目标项；仅锁该 row。 */
  pendingEditQueueItemId?: string | null;
  /** 立即发送队列项（sendQueuedNow command，stop 当前 + 消费该项）。 */
  onSendNow?: (queueItemId: string) => void;
  /**
   * T-738: "Suuna" on an ordinary queued item is NON-PREEMPTIVE steering. It
   * promotes the item to the guide lane; the active turn keeps running and the
   * item is consumed at the next safe model-step boundary.
   */
  onPromoteToGuide?: (queueItemId: string) => void;
  /** 拖拽排序项（reorderQueueItem，移动到锚点前；null=队尾）。 */
  onMoveItem?: (queueItemId: string, beforeQueueItemId: string | null) => void;
  /** 暂停队列恢复：CLI setAutoDrain(true)，idle 立即消费、busy 仅武装。 */
  onResume?: () => Promise<void> | void;
  /**
   * SRC-576 / T-760: an automatic resume is already armed. The paused banner
   * would only restate "the response failed" and invite a redundant Continue;
   * show a neutral retry notice instead.
   */
  autoResumeScheduled?: boolean;
  /**
   * sendQueuedNow 的 availability（snapshot.availability.sendQueuedNow）。会话未运行时
   * CLI promotion 只能拒绝；带上 reasonCode 让按钮显式解释为什么不能点，而不是点了
   * 无声无息（T-301）。
   */
  sendNowBlockedReason?: string | null;
  /** 会话自身被暂停（goalStatus=paused）：继续队列调度不等于恢复会话授权。 */
  sessionPaused?: boolean;
  /**
   * T-478: which pause this is, so the note does not attribute a runtime park to
   * the operator. Absent = unknown, and the note claims nothing about a Stop.
   */
  sessionPausedKind?: "operator" | "system" | "unknown" | null;
  /** 正在等待 sendQueuedNow ACK 的项；ACK 未回时不可重复派发。 */
  sendNowPendingQueueItemId?: string | null;
  /**
   * T-855: a turn is running (snapshot.control.canStop). sendQueuedNow stops it,
   * so a typed row's run-now must then read as the explicit interrupt it is.
   */
  turnActive?: boolean;
}

type QueueItem = QueueState["items"][number];

interface QueueRowProps {
  item: QueueItem;
  index: number;
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  sortable: boolean;
  onDeleteItem?: (queueItemId: string) => void;
  onClearQueue?: () => void;
  onEditItem?: (queueItemId: string) => void;
  onSaveEdit?: (queueItemId: string, newText: string) => Promise<void> | void;
  onCancelEdit?: (queueItemId: string) => void;
  /** 该行正在显示行内编辑器。 */
  editing: boolean;
  editPending: boolean;
  onSendNow?: (queueItemId: string) => void;
  /** T-738: non-preemptive queue -> guide promotion for ordinary text items. */
  onPromoteToGuide?: (queueItemId: string) => void;
  /** 非空 = availability 拒绝，直接发送此刻只会被 CLI 拒绝。 */
  sendNowBlockedReason?: string | null;
  /** 该项的 sendQueuedNow ACK 还在途中，重复点击只会撞 CLI reservation。 */
  sendNowPending?: boolean;
  turnActive?: boolean;
}

/**
 * SRC-151:R006: the queued row printed only `item.text`, so a send that carried a file
 * read exactly like one that did not -- "goal cc all" with a screenshot glued to it, and
 * nothing on the row to say so. The refs were never lost: the intent carries them
 * (queueItemSchema extends conversationInputIntentSchema), the projection keeps them, and
 * edit-restore already hands them back to the composer. Only this row dropped them.
 *
 * A count plus the file names in the title, not one chip per file: the row is a single
 * truncating line between a drag handle and three buttons, so inline names would fight the
 * text for the same pixels. "Attachments" is an existing message in all 32 locales, so this
 * adds no new copy to translate.
 */
/**
 * T-855: mirrors Core's guard (handlers/queue.ts changeQueueItemDelivery).
 * A typed maintenance intent -- /compact or a typed goal command such as cc --
 * cannot become a guide; offering Suuna on it only produced
 * guard.queueItemNotGuideable. Such a row offers one explicit run-now instead.
 */
export function isQueueItemGuideable(item: Pick<QueueState["items"][number], "kind">): boolean {
  return item.kind !== "compact" && item.kind !== "sendGoalCommand";
}

export function QueueAttachmentBadge({
  attachments,
  label,
}: {
  attachments: readonly AttachmentRef[];
  label: string;
}) {
  if (attachments.length === 0) return null;
  // T-419: a queued item can outlive the file it points at. An item admitted before
  // durability (or one whose copy was never taken) carries a bare local path or a
  // URI with no `sha256`, so nothing can prove the bytes will still be there when it
  // runs. Mark that here instead of letting the row look as safe as a durable copy;
  // the promotion path is what refuses it, and this is the operator's warning.
  const unproven = countUnprovenQueueAttachments(attachments);
  return (
    <span
      data-v4-queue-item-attachments="true"
      data-attachment-count={attachments.length}
      data-attachment-unproven={unproven > 0 ? String(unproven) : undefined}
      title={attachments
        .map(
          (attachment) =>
            `${attachment.fileName}${isDurableQueueAttachment(attachment) ? "" : " (copy unverified)"}`,
        )
        .join(", ")}
      aria-label={label}
      className={cn(
        "flex shrink-0 items-center gap-1 text-ui-sm text-foreground-subtlest",
        unproven > 0 ? "text-warning" : null,
      )}
    >
      <PaperclipIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="tabular-nums">{attachments.length}</span>
    </span>
  );
}

/**
 * T-802: "Queued: 3 · Queued for next turn · <first message> · More" in place of the list.
 * It only folds what is drawn: the queue, its order and its delivery belong to the Host.
 * While a row is being edited the list stays open, or the typed draft would go with it.
 */
function QueueSummaryLine({
  queue,
  open,
  locked,
  stateLabel,
  onToggle,
}: {
  queue: QueueState;
  open: boolean;
  locked: boolean;
  stateLabel: string | null;
  onToggle: () => void;
}) {
  const { intl } = useZCodeIntl();
  const first = queue.items[0];
  const Arrow = open ? ChevronUp : ChevronDown;
  return (
    <button
      type="button"
      data-testid="zaicode-queue-summary"
      aria-expanded={open}
      disabled={locked}
      onClick={onToggle}
      className="flex min-h-7 w-full min-w-0 items-center gap-2 px-2 text-left text-ui-sm text-foreground hover:bg-hover disabled:hover:bg-transparent"
    >
      <span className="shrink-0 tabular-nums">
        {intl.formatMessage({ id: "chat.queue.summary.count" }, { count: queue.items.length })}
      </span>
      {stateLabel ? <span className="shrink-0 text-foreground-subtle">· {stateLabel}</span> : null}
      <span className="min-w-0 flex-1 truncate text-foreground-subtlest">
        {open || !first ? "" : splitZaicodeAutoGoal(first.text).body}
      </span>
      <span className="flex shrink-0 items-center gap-1 text-foreground-subtle">
        {intl.formatMessage({ id: open ? "chat.queue.summary.less" : "chat.queue.summary.more" })}
        <Arrow className="size-3.5" aria-hidden="true" />
      </span>
    </button>
  );
}

const QueueRow = memo(function QueueRow({
  item,
  index,
  intl,
  sortable,
  onDeleteItem,
  onClearQueue,
  onEditItem,
  onSendNow,
  onPromoteToGuide,
  onSaveEdit,
  onCancelEdit,
  editing,
  editPending,
  sendNowBlockedReason,
  sendNowPending = false,
  turnActive = false,
}: QueueRowProps) {
  const dispatchLocked = item.dispatch.state !== "queued";
  const rowLocked = dispatchLocked || editPending || sendNowPending;
  const isCompact = item.kind === "compact";
  const guideable = isQueueItemGuideable(item);
  const deleteHint = dispatchLocked
    ? intl.formatMessage(
        { id: "chat.queue.removeWhileDispatching" },
        {
          defaultMessage:
            "The active turn is already delivering this message; Interrupt it, then remove the row.",
        },
      )
    : [
        intl.formatMessage({ id: "chat.queue.remove" }),
        onClearQueue ? intl.formatMessage({ id: "chat.queue.clearAllHint" }) : null,
      ]
        .filter(Boolean)
        .join("\n");
  const queueAction = guideable ? (onPromoteToGuide ?? onSendNow) : onSendNow;
  // T-855: run-now on a typed row is sendQueuedNow, which stops a running turn.
  // While one runs it is labelled as the interrupt it is, never a plain "run".
  const typedRunInterrupts = !guideable && turnActive;
  const queueActionKind = guideable ? "guide" : typedRunInterrupts ? "interrupt_now" : "run_now";
  const queueActionLabel = typedRunInterrupts
    ? intl.formatMessage({ id: "chat.queue.interruptNow", defaultMessage: "Interrupt & run now" })
    : intl.formatMessage({
        id: guideable ? "chat.queue.sendNow" : "chat.queue.runNow",
      });
  const queueActionHint = typedRunInterrupts
    ? intl.formatMessage({
        id: "chat.queue.interruptNowHint",
        defaultMessage: "Stop the running turn and run this queued message immediately.",
      })
    : !guideable
    ? queueActionLabel
    : intl.formatMessage({
        id: "chat.queue.guideHint",
        defaultMessage:
          "Guide into the running turn at the next safe step. The agent keeps working.",
      });
  // SRC-163 (SRC-151:R006): the Auto-Goal suffix is not the queued prompt; show it as a mark.
  const queueGoal = splitZaicodeAutoGoal(item.text);
  // T-394: the inline editor keeps its own draft. The draft is seeded once per
  // editing session and survives a refused save, so the operator never loses
  // what they typed because the Host declined the mutation. The invisible
  // Auto-Goal suffix stays out of the editor and rides along again on save.
  const queueDraftBody = isZaicodeProductMode() ? queueGoal.body : item.text;
  const [draft, setDraft] = useState(queueDraftBody);
  const [saving, setSaving] = useState(false);
  const editingStartedRef = useRef(false);
  useEffect(() => {
    if (editing && !editingStartedRef.current) {
      editingStartedRef.current = true;
      setDraft(queueDraftBody);
    }
    if (!editing) editingStartedRef.current = false;
  }, [editing, queueDraftBody]);
  const handleSaveEdit = useCallback(() => {
    if (saving || !onSaveEdit) return;
    const nextText =
      isZaicodeProductMode() && queueGoal.goal ? withZaicodeAutoGoal(draft, true) : draft;
    if (nextText === item.text) {
      // Nothing changed: closing the editor is not a mutation.
      onCancelEdit?.(item.queueItemId);
      return;
    }
    setSaving(true);
    void Promise.resolve(onSaveEdit(item.queueItemId, nextText)).finally(() => {
      setSaving(false);
    });
  }, [draft, item.queueItemId, item.text, onCancelEdit, onSaveEdit, queueGoal.goal, saving]);
  const {
    attributes,
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({
    disabled: !sortable || rowLocked,
    id: item.queueItemId,
  });

  const style = useMemo<CSSProperties>(
    () => ({
      transform: CSS.Transform.toString(
        transform
          ? {
              ...transform,
              // dnd-kit 排序时会按 over 节点尺寸附带 scale；
              // 队列行是固定触控目标，缩放会让拖拽中的按钮和文本短暂变形。
              scaleX: 1,
              scaleY: 1,
            }
          : null,
      ),
      transition,
      zIndex: isDragging ? 10 : undefined,
    }),
    [isDragging, transition, transform],
  );
  // T-394: the editing row replaces its text with the editor. The composer is
  // a different surface entirely and is never touched by this flow.
  if (editing) {
    return (
      <li
        ref={setNodeRef}
        data-testid={testId(TID_V4_QUEUE_ITEM, item.queueItemId)}
        data-queue-item-id={item.queueItemId}
        data-index={index}
        data-kind={item.kind}
        data-dispatch-state={item.dispatch.state}
        data-edit-pending={editPending ? "true" : "false"}
        data-queue-item-editing="true"
        className={cn(
          "relative flex items-start gap-2 rounded-xl px-1.5 py-1 pr-1",
          editPending ? "opacity-60" : null,
        )}
        style={style}
      >
        <textarea
          data-testid={testId(TID_V4_QUEUE_ITEM_EDIT_INPUT, item.queueItemId)}
          data-queue-item-id={item.queueItemId}
          value={draft}
          rows={2}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          className="min-h-10 min-w-0 flex-1 resize-y rounded-lg border border-border bg-surface-raised px-2 py-1 text-ui-base text-foreground outline-none"
        />
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="sm"
            data-testid={testId(TID_V4_QUEUE_ITEM_EDIT_SAVE, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            disabled={saving || editPending || dispatchLocked}
            onClick={handleSaveEdit}
          >
            {intl.formatMessage({ id: "common.save" })}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={testId(TID_V4_QUEUE_ITEM_EDIT_CANCEL, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            disabled={saving}
            onClick={() => onCancelEdit?.(item.queueItemId)}
          >
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
        </div>
      </li>
    );
  }
  return (
    <li
      ref={setNodeRef}
      data-testid={testId(TID_V4_QUEUE_ITEM, item.queueItemId)}
      data-queue-item-id={item.queueItemId}
      data-index={index}
      data-kind={item.kind}
      data-dispatch-state={item.dispatch.state}
      data-edit-pending={editPending ? "true" : "false"}
      className={cn(
        "relative flex items-center gap-2 rounded-xl px-1.5 py-1 pr-1 transition-colors hover:bg-hover/30",
        isDragging ? "bg-hover/40 shadow-sm" : null,
        editPending ? "opacity-60" : null,
      )}
      style={style}
    >
      <ControlHintTooltip title={intl.formatMessage({ id: "chat.queue.drag" })}>
        <Button
          ref={setActivatorNodeRef}
          type="button"
          variant="ghost"
          size="icon-md"
          data-v4-queue-drag-handle="true"
          data-queue-item-id={item.queueItemId}
          aria-label={intl.formatMessage({ id: "chat.queue.drag" })}
          className="shrink-0 cursor-grab touch-none text-foreground-subtlest active:cursor-grabbing"
          disabled={rowLocked}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="size-4" />
        </Button>
      </ControlHintTooltip>
      <QueueAttachmentBadge
        attachments={item.attachments}
        label={intl.formatMessage({ id: "chat.composer.attachment" })}
      />
      <span
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2 truncate text-ui-base text-foreground",
          isCompact ? "font-mono" : null,
        )}
        title={item.text}
      >
        <span className="truncate">
          {isCompact ? "/compact" : queueGoal.body || (queueGoal.goal ? "" : item.text)}
        </span>
        {queueGoal.goal ? (
          <span
            data-zaicode-auto-goal-chip="true"
            className="shrink-0 text-ui-xs text-foreground-subtlest"
          >
            goal cc all
          </span>
        ) : null}
        {item.steer?.state === "fellBack" && item.delivery?.admitted === "queue" ? (
          // T-748 / MODE2-37 §11: a guide the turn could not take before it
          // ended is truthfully queued for the next turn, not an operator error.
          <span
            data-zaicode-queue-disposition="queued-for-next-turn"
            className="shrink-0 rounded border border-[var(--color-border)] px-1 text-ui-xs text-foreground-subtlest"
          >
            {intl.formatMessage({
              id: "chat.queue.queuedForNextTurn",
              defaultMessage: "Queued for next turn",
            })}
          </span>
        ) : null}
      </span>
      {queueAction ? (
        <ControlHintTooltip
          title={
            sendNowBlockedReason
              ? intl.formatMessage(
                  { id: "chat.queue.actionBlocked" },
                  { action: queueActionLabel, reason: sendNowBlockedReason },
                )
              : queueActionHint
          }
        >
          <Button
            type="button"
            variant="secondary"
            size="default"
            data-icon="inline-start"
            data-testid={testId(TID_V4_QUEUE_ITEM_SEND_NOW, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            data-queue-action={queueActionKind}
            disabled={rowLocked || Boolean(sendNowBlockedReason)}
            onClick={() =>
              runUserAction({
                input: {
                  featureId: "conversation.queue.item",
                  action: guideable ? "guide" : "send_now",
                  trigger: "button",
                },
                operation: () => queueAction(item.queueItemId),
                completed: { resultSource: "optimistic_projection" },
                failureStage: "queue_send_now",
              })
            }
          >
            <ArrowUpFromLine className="size-3.5" />
            {queueActionLabel}
          </Button>
        </ControlHintTooltip>
      ) : null}
      {guideable && onPromoteToGuide && onSendNow ? (
        <ControlHintTooltip
          title={
            sendNowBlockedReason
              ? intl.formatMessage(
                  { id: "chat.queue.actionBlocked" },
                  {
                    action: intl.formatMessage({
                      id: "chat.queue.interruptNow",
                      defaultMessage: "Interrupt & run now",
                    }),
                    reason: sendNowBlockedReason,
                  },
                )
              : intl.formatMessage({
                  id: "chat.queue.interruptNowHint",
                  defaultMessage: "Stop the running turn and run this queued message immediately.",
                })
          }
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={testId("v4-queue-item-interrupt-now", item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            data-queue-action="interrupt_now"
            disabled={rowLocked || Boolean(sendNowBlockedReason)}
            onClick={() =>
              runUserAction({
                input: {
                  featureId: "conversation.queue.item",
                  action: "send_now",
                  trigger: "button",
                },
                operation: () => onSendNow(item.queueItemId),
                completed: { resultSource: "optimistic_projection" },
                failureStage: "queue_send_now",
              })
            }
          >
            {intl.formatMessage({
              id: "chat.queue.interruptNow",
              defaultMessage: "Interrupt",
            })}
          </Button>
        </ControlHintTooltip>
      ) : null}
      {onEditItem && !isCompact ? (
        <ControlHintTooltip title={intl.formatMessage({ id: "chat.queue.edit" })}>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid={testId(TID_V4_QUEUE_ITEM_EDIT, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            aria-label={intl.formatMessage({ id: "chat.queue.edit" })}
            disabled={rowLocked}
            onClick={() => void onEditItem(item.queueItemId)}
          >
            <PencilIcon className="size-4" />
          </Button>
        </ControlHintTooltip>
      ) : null}
      {onDeleteItem ? (
        // A dispatching item is reserved by the running turn, so the Host would
        // refuse the delete and the click would land on nothing. Say why the
        // control is inert instead of showing a dead trash button.
        <ControlHintTooltip title={deleteHint}>
          <Button
            type="button"
            variant="ghost"
            size="icon-md"
            data-testid={testId(TID_V4_QUEUE_ITEM_DELETE, item.queueItemId)}
            data-queue-item-id={item.queueItemId}
            aria-label={deleteHint}
            aria-disabled={rowLocked ? "true" : undefined}
            title={deleteHint}
            disabled={rowLocked}
            onClick={(event) =>
              event.shiftKey && onClearQueue ? onClearQueue() : onDeleteItem(item.queueItemId)
            }
          >
            <Trash2Icon className="size-4" />
          </Button>
        </ControlHintTooltip>
      ) : null}
    </li>
  );
});

/**
 * 竖切 queue 面板：渲染 projection.queue.items + 单项删除入口。
 * queue 在运行中的 turn 期间存在（sendText 排队），是 CLI 投影权威态（非 renderer-local）。
 */
function ConversationQueuePanelImpl({
  queue,
  onDeleteItem,
  onClearQueue,
  onEditItem,
  onSaveEditItem,
  onCancelEditItem,
  editingQueueItemId = null,
  pendingEditQueueItemId = null,
  onSendNow,
  onPromoteToGuide,
  onMoveItem,
  onResume,
  autoResumeScheduled = false,
  sendNowBlockedReason = null,
  sessionPaused = false,
  sessionPausedKind = null,
  sendNowPendingQueueItemId = null,
  turnActive = false,
}: ConversationQueuePanelProps) {
  const { intl } = useZCodeIntl();
  const [resumePending, setResumePending] = useState(false);
  const folds =
    useZaicodeUiPrefs((state) => state.queueView) === "summary" && isZaicodeProductMode();
  const [unfolded, setUnfolded] = useState(false);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: { distance: 6 },
    }),
  );
  const itemIds = useMemo(() => queue.items.map((item) => item.queueItemId), [queue.items]);
  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const overId = event.over?.id;
      if (!overId) return;
      const anchor = resolveV4QueueReorderAnchor(
        queue.items,
        String(event.active.id),
        String(overId),
      );
      if (!anchor) return;
      onMoveItem?.(anchor.queueItemId, anchor.beforeQueueItemId);
    },
    [onMoveItem, queue.items],
  );
  const handleResume = useCallback(async () => {
    if (!onResume || resumePending) return;
    setResumePending(true);
    try {
      await runUserActionAsync({
        input: { featureId: "conversation.queue.policy", action: "resume", trigger: "button" },
        operation: () => Promise.resolve(onResume()),
        completed: { resultSource: "authority_ack" },
        failureStage: "queue_resume",
      });
    } finally {
      setResumePending(false);
    }
  }, [onResume, resumePending]);
  const panelRef = useRef<HTMLDivElement | null>(null);
  useZaicodeClearQueueHotkey(panelRef, queue.items.length > 0 ? onClearQueue : undefined);

  if (queue.items.length === 0) return null;
  const pauseBanner = zaicodeQueuePauseBannerMode({
    autoDrain: queue.autoDrain,
    autoResumeScheduled: Boolean(autoResumeScheduled),
  });
  const editingHere = queue.items.some((item) => item.queueItemId === editingQueueItemId);
  const listOpen = !folds || unfolded || editingHere;
  const summaryState =
    pauseBanner !== "hidden"
      ? null
      : queue.items.some((item) => item.dispatch.state !== "queued")
        ? "chat.queue.summary.delivering"
        : queue.autoDrain
          ? "chat.queue.queuedForNextTurn"
          : "chat.queue.paused.generic";
  // 补回 v4 视觉迁移时漏掉的旧队列面板 blur 层，让列表保持贴合 composer 的磨砂背景。
  return (
    <div
      ref={panelRef}
      data-testid={TID_V4_QUEUE}
      data-queue-count={queue.items.length}
      data-queue-auto-drain={queue.autoDrain ? "true" : "false"}
      data-queue-session-paused={sessionPaused ? "true" : "false"}
      className={cn(
        "relative z-0 w-full border border-border bg-surface p-1",
        isZaicodeProductMode()
          ? "mb-1 max-h-[min(30vh,12rem)] overflow-y-auto"
          : "-mb-7 overflow-hidden rounded-t-2xl pb-7 backdrop-blur-md",
      )}
    >
      {pauseBanner === "auto-resume" ? (
        // SRC-576 / T-760: the resume is already armed. A generic "response
        // failed" error here says nothing and only invites a redundant click.
        <div
          data-testid="zaicode-queue-auto-resume-notice"
          className="mb-1 flex min-h-10 items-center gap-3 rounded-xl border border-border/70 bg-surface-raised px-3 py-2 text-ui-base text-foreground-subtle"
        >
          <span className="min-w-0 flex-1">
            {intl.formatMessage({ id: "chat.queue.autoResumePending" })}
          </span>
        </div>
      ) : null}
      <ConversationQueuePauseBanner
        queue={queue}
        paused={pauseBanner === "manual"}
        sessionPaused={sessionPaused}
        sessionPausedKind={sessionPausedKind}
        resumePending={resumePending}
        onResume={onResume ? () => void handleResume() : undefined}
        onClear={onClearQueue}
      />
      {folds ? (
        <QueueSummaryLine
          queue={queue}
          open={listOpen}
          locked={editingHere}
          stateLabel={summaryState ? intl.formatMessage({ id: summaryState }) : null}
          onToggle={() => setUnfolded((value) => !value)}
        />
      ) : null}
      {listOpen ? (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          modifiers={[restrictQueueDragToPanel]}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={itemIds} strategy={verticalListSortingStrategy}>
            <ul className="space-y-0.5">
              {queue.items.map((item, index) => (
                <QueueRow
                  key={item.queueItemId}
                  item={item}
                  index={index}
                  intl={intl}
                  sortable={Boolean(onMoveItem)}
                  onDeleteItem={onDeleteItem}
                  onClearQueue={onClearQueue}
                  onEditItem={onEditItem}
                  onSaveEdit={onSaveEditItem}
                  onCancelEdit={onCancelEditItem}
                  editing={editingQueueItemId === item.queueItemId}
                  onSendNow={onSendNow}
                  onPromoteToGuide={onPromoteToGuide}
                  sendNowBlockedReason={sendNowBlockedReason}
                  sendNowPending={sendNowPendingQueueItemId === item.queueItemId}
                  turnActive={turnActive}
                  editPending={pendingEditQueueItemId === item.queueItemId}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      ) : null}
    </div>
  );
}

export const ConversationQueuePanel = memo(ConversationQueuePanelImpl);
