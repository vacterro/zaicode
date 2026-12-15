import type { AttachmentRef, ConversationRow, QueueState } from "@zcode/shared/zcode-protocol-v4";
import type { V4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import { v4QueuedCommandText } from "@/v4/slashCommands.js";
import { splitZaicodeAutoGoal } from "@/zaicode/zaicodeAutoGoal.js";

/**
 * T-851: ArrowUp in an empty composer takes the newest queued message OUT of the queue and puts its text,
 * attachments and settings back into the composer, so it can be corrected and sent again. The pencil in the
 * queue row still edits in place (T-394); this is the keyboard path, and it only runs on an empty composer,
 * which is why the T-394 refusal (a draft in the way) cannot happen here.
 */
export interface ComposerRestoreRequest {
  requestId: number;
  sessionId: string;
  workspaceKey: string;
  text: string;
  attachments: readonly AttachmentRef[];
  config?: Pick<V4ComposerDraft, "mode" | "planEnabled" | "modelSelection">;
}

type QueueItem = QueueState["items"][number];

/** What a queued message puts back into the composer; null for an item that has no composer form. */
export function queuedItemComposerContent(
  item: QueueItem,
  options: { stripAutoGoal: boolean },
): Omit<ComposerRestoreRequest, "requestId" | "sessionId" | "workspaceKey"> | null {
  if (item.kind === "compact") return null;
  const text = v4QueuedCommandText(item.kind, item.text);
  const config = {
    ...(item.mode ? { mode: item.mode } : {}),
    ...(typeof item.planEnabled === "boolean" ? { planEnabled: item.planEnabled } : {}),
    ...(item.modelSelection ? { modelSelection: item.modelSelection } : {}),
  };
  return {
    // SRC-163: the composer appends the Auto-Goal again on send; never show its suffix.
    text: options.stripAutoGoal ? splitZaicodeAutoGoal(text).body : text,
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    ...(Object.keys(config).length > 0 ? { config } : {}),
  };
}

/**
 * T-865: the newest message the operator sent, as the composer takes it back: its text (without an engine
 * epilogue or the Auto-Goal suffix) and copies of the same attachment refs. Rows the system made
 * (background results, goal continuations, mailbox, synthetic, workflow launches) are skipped. Reads the
 * rows only; null when the loaded window holds no operator message.
 */
export function lastSentUserInputComposerContent(
  rows: readonly ConversationRow[],
  options: { stripAutoGoal: boolean },
): Pick<ComposerRestoreRequest, "text" | "attachments"> | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.kind !== "userInput" || row.origin !== "realUser") continue;
    const body = typeof row.epilogueStart === "number" ? row.text.slice(0, row.epilogueStart) : row.text;
    return {
      text: options.stripAutoGoal ? splitZaicodeAutoGoal(body).body : body,
      attachments: (row.attachments ?? []).map((attachment) => ({ ...attachment })),
    };
  }
  return null;
}

export interface ComposerRestoreTarget {
  currentSessionId: string | null;
  currentWorkspaceKey: string;
  /** Text, attachments or context chips already in the composer: a restore never overwrites them. */
  hasDraftContent: boolean;
  setText: ((text: string) => void) | null;
  restoreAttachments: (attachments: readonly AttachmentRef[]) => boolean;
  restoreConfig?: (config: NonNullable<ComposerRestoreRequest["config"]>, text: string) => void;
  afterRestore: (text: string) => void;
}

/**
 * Applies a restore once. Returns the request id when it was applied (or already had been), otherwise the
 * previous id, so the caller retries on the next frame: the editor may not be mounted yet.
 */
export function applyComposerRestoreRequest(
  request: ComposerRestoreRequest | null | undefined,
  appliedRequestId: number | null,
  target: ComposerRestoreTarget,
): number | null {
  if (!request || request.requestId === appliedRequestId) return appliedRequestId;
  if (request.sessionId !== target.currentSessionId || request.workspaceKey !== target.currentWorkspaceKey) {
    return appliedRequestId;
  }
  if (target.hasDraftContent || !target.setText) return appliedRequestId;
  if (!target.restoreAttachments(request.attachments)) return appliedRequestId;
  target.setText(request.text);
  if (request.config) target.restoreConfig?.(request.config, request.text);
  target.afterRestore(request.text);
  return request.requestId;
}
