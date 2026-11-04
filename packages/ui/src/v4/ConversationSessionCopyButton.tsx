import { CheckIcon, CopyIcon, AlertCircleIcon, DownloadIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import type { SessionCopyState } from "@/zaicode/useZaicodeSessionDriftCopy.js";

export interface ConversationSessionCopyAction {
  enabled: boolean;
  onCopy: () => Promise<void>;
  state: SessionCopyState;
  /** T-477: save the same capture as a real `.md` file and offer it as a file drop. */
  canSaveFile?: boolean;
  onSaveFile?: () => Promise<void>;
  saveState?: SessionCopyState;
}

const BUTTON_CLASS =
  "flex min-w-6 shrink-0 items-center justify-center gap-1 border border-border px-1 py-1 text-ui-xs hover:bg-hover focus-visible:outline focus-visible:outline-1 disabled:opacity-50";

function toneFor(status: SessionCopyState["status"]): string {
  return status === "copied"
    ? "text-success"
    : status === "error"
      ? "text-destructive"
      : "text-foreground-subtle";
}

/**
 * Copies the authoritative selected-session forensic document, and (T-477)
 * saves the identical capture as a real `.md` file on disk.
 */
export function ConversationSessionCopyButton({
  action,
}: {
  action: ConversationSessionCopyAction;
}) {
  const { state } = action;
  const save = action.saveState;
  const reading = state.status === "reading";
  const saving = save?.status === "reading";
  const hint =
    state.detail ??
    (reading
      ? "Reading session..."
      : "Copy every surviving recorded event of this selected session, with complete tool evidence and the captured snapshot watermark");
  const Icon =
    state.status === "copied" ? CheckIcon : state.status === "error" ? AlertCircleIcon : CopyIcon;
  const saveHint =
    save?.detail ??
    (saving
      ? "Saving session file..."
      : "Save this session as a real .md file in the drift archive, then put that file on the clipboard as a native file drop");
  const saveIcon =
    save?.status === "copied"
      ? CheckIcon
      : save?.status === "error"
        ? AlertCircleIcon
        : DownloadIcon;
  const SaveIcon = saveIcon;
  return (
    <span className="flex min-w-6 shrink-0 items-stretch gap-1">
      <button
        type="button"
        aria-label="Copy forensic session"
        title={hint}
        data-session-copy={state.status}
        disabled={!action.enabled || reading || saving}
        onClick={() => {
          void action.onCopy();
        }}
        className={cn(BUTTON_CLASS, toneFor(state.status))}
      >
        <Icon className="size-3 shrink-0" />
        <span className="w-28 @max-[1000px]/transcript:hidden">
          {reading
            ? "Reading session..."
            : state.status === "copied"
              ? "Copied forensic"
              : state.status === "error"
                ? "Copy failed"
                : "Copy forensic"}
        </span>
        <span className="sr-only" role="status" aria-live="polite">
          {state.status === "idle" ? "" : hint}
        </span>
      </button>
      {action.canSaveFile && action.onSaveFile ? (
        <button
          type="button"
          aria-label="Save forensic session as a file"
          title={saveHint}
          data-session-save={save?.status ?? "idle"}
          disabled={!action.enabled || reading || saving}
          onClick={() => {
            void action.onSaveFile?.();
          }}
          className={cn(BUTTON_CLASS, toneFor(save?.status ?? "idle"))}
        >
          <SaveIcon className="size-3 shrink-0" />
          <span className="w-24 @max-[1000px]/transcript:hidden">
            {saving
              ? "Saving file..."
              : save?.status === "copied"
                ? "Saved file"
                : save?.status === "error"
                  ? "Save failed"
                  : "Save file"}
          </span>
          <span className="sr-only" role="status" aria-live="polite">
            {!save || save.status === "idle" ? "" : saveHint}
          </span>
        </button>
      ) : null}
    </span>
  );
}
