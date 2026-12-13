import { CheckIcon, CopyIcon, AlertCircleIcon, DownloadIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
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
/** One line, or none: a fixed width broke longer languages into two rows. */
const WORD_CLASS = "whitespace-nowrap @max-[1000px]/transcript:hidden";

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
  iconsOnly = false,
}: {
  action: ConversationSessionCopyAction;
  /** The quiet header (T-802): the words stay in the tooltip and the accessible name. */
  iconsOnly?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const { state } = action;
  const save = action.saveState;
  const reading = state.status === "reading";
  const saving = save?.status === "reading";
  const hint =
    state.detail ?? (reading ? fmt("zaicode.forensic.reading") : fmt("zaicode.forensic.copyHint"));
  const Icon =
    state.status === "copied" ? CheckIcon : state.status === "error" ? AlertCircleIcon : CopyIcon;
  const saveHint =
    save?.detail ??
    (saving ? fmt("zaicode.forensic.savingHint") : fmt("zaicode.forensic.saveHint"));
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
        aria-label={fmt("zaicode.forensic.copyAria")}
        title={hint}
        data-session-copy={state.status}
        disabled={!action.enabled || reading || saving}
        onClick={() => {
          void action.onCopy();
        }}
        className={cn(BUTTON_CLASS, toneFor(state.status))}
      >
        <Icon className="size-3 shrink-0" />
        <span className={iconsOnly ? "hidden" : WORD_CLASS}>
          {reading
            ? fmt("zaicode.forensic.reading")
            : state.status === "copied"
              ? fmt("zaicode.forensic.copied")
              : state.status === "error"
                ? fmt("zaicode.forensic.copyFailed")
                : fmt("zaicode.forensic.copy")}
        </span>
        <span className="sr-only" role="status" aria-live="polite">
          {state.status === "idle" ? "" : hint}
        </span>
      </button>
      {action.canSaveFile && action.onSaveFile ? (
        <button
          type="button"
          aria-label={fmt("zaicode.forensic.saveAria")}
          title={saveHint}
          data-session-save={save?.status ?? "idle"}
          disabled={!action.enabled || reading || saving}
          onClick={() => {
            void action.onSaveFile?.();
          }}
          className={cn(BUTTON_CLASS, toneFor(save?.status ?? "idle"))}
        >
          <SaveIcon className="size-3 shrink-0" />
          <span className={iconsOnly ? "hidden" : WORD_CLASS}>
            {saving
              ? fmt("zaicode.forensic.saving")
              : save?.status === "copied"
                ? fmt("zaicode.forensic.saved")
                : save?.status === "error"
                  ? fmt("zaicode.forensic.saveFailed")
                  : fmt("zaicode.forensic.save")}
          </span>
          <span className="sr-only" role="status" aria-live="polite">
            {!save || save.status === "idle" ? "" : saveHint}
          </span>
        </button>
      ) : null}
    </span>
  );
}
