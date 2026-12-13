import type { QueueState } from "@zcode/shared/zcode-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  TID_V4_QUEUE_PAUSED_BANNER,
  TID_V4_QUEUE_RESUME,
  TID_V4_SESSION_PAUSED_NOTE,
} from "@zcode/shared";
import { zaicodeQueuePauseTitleId } from "./queuePauseTitle.js";

/**
 * T-826: why the queue stands still, in one box.
 *
 * It used to be two boxes and a raw code: "the response failed", a monospace
 * `guard.recognizedContinueOperatorAuthorizationRequired`, and under it a second box about
 * the session's goal. No response had failed: SAIPEN had asked for a decision, and its own
 * sentence was dropped on the way. The title now names the class of reason, the second line
 * is the refusing side's own words, and the code is in the tooltip and the data attribute.
 * The code stands in the text only when nothing better is known about it.
 */
export function ConversationQueuePauseBanner({
  queue,
  paused,
  sessionPaused,
  sessionPausedKind,
  resumePending,
  onResume,
  onClear,
}: {
  queue: QueueState;
  /** The queue itself is held; false leaves only the session's own note. */
  paused: boolean;
  sessionPaused: boolean;
  sessionPausedKind: "operator" | "system" | "unknown" | null;
  resumePending: boolean;
  onResume?: () => void;
  onClear?: () => void;
}) {
  const { intl } = useZCodeIntl();
  if (!paused && !sessionPaused) return null;
  const { titleId, specific } = zaicodeQueuePauseTitleId(queue);
  const detail = queue.pauseReasonDetail?.trim();
  return (
    <div
      {...(paused
        ? {
            "data-testid": TID_V4_QUEUE_PAUSED_BANNER,
            "data-pause-reason": queue.pauseReason,
            "data-pause-origin": queue.pauseOrigin,
            "data-pause-reason-code": queue.pauseReasonCode,
            title: queue.pauseReasonCode ?? undefined,
          }
        : {})}
      className="mb-1 flex items-center gap-2 rounded-xl border border-border/70 bg-surface-raised px-2 py-1.5 text-ui-base text-foreground"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {paused ? <span>{intl.formatMessage({ id: titleId })}</span> : null}
        {paused && detail ? (
          <span
            className="line-clamp-2 text-ui-sm text-foreground-subtle"
            title={detail}
            data-zaicode-queue-pause-detail
          >
            {detail}
          </span>
        ) : null}
        {paused && !detail && !specific && queue.pauseReasonCode ? (
          <span
            className="truncate font-mono text-ui-caption text-foreground-subtle"
            data-testid="zaicode-queue-pause-code"
          >
            {queue.pauseReasonCode}
          </span>
        ) : null}
        {sessionPaused ? (
          <span
            data-testid={TID_V4_SESSION_PAUSED_NOTE}
            data-session-paused-kind={sessionPausedKind ?? "unknown"}
            className="text-ui-sm text-foreground-subtle"
          >
            {intl.formatMessage({
              id:
                sessionPausedKind === "operator"
                  ? "chat.queue.sessionPausedNote.operator"
                  : sessionPausedKind === "system"
                    ? "chat.queue.sessionPausedNote.system"
                    : "chat.queue.sessionPausedNote",
            })}
          </span>
        ) : null}
      </div>
      {paused && onClear ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="zaicode-queue-clear"
          className="shrink-0 text-foreground-subtle hover:text-foreground"
          onClick={onClear}
        >
          {intl.formatMessage({ id: "chat.queue.sendConfirm.clear" })}
        </Button>
      ) : null}
      {paused && onResume ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={TID_V4_QUEUE_RESUME}
          aria-label={intl.formatMessage({ id: "chat.queue.resume.description" })}
          disabled={resumePending}
          className="shrink-0 text-foreground-subtle hover:text-foreground"
          onClick={onResume}
        >
          {intl.formatMessage({ id: "chat.queue.resume" })}
        </Button>
      ) : null}
    </div>
  );
}
