import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu.js";
import {
  useZaicodeMainSessionId,
  useZaicodeMainSessions,
  zaicodeMainSessionKey,
} from "./zaicodeMainSession.js";
import { useZaicodeSchedulerMarked, useZaicodeSchedulerMarks } from "./zaicodeSchedulerMarks.js";
import {
  ZAICODE_AUTO_CONTINUE_MODES,
  ZAICODE_AUTO_CONTINUE_SHORT_ID,
  useZaicodeAutoContinue,
  type ZaicodeAutoContinueMode,
} from "./zaicodeAutoContinue.js";

const AUTO_CONTINUE_HINT_ID: Record<ZaicodeAutoContinueMode, string> = {
  default: "zaicode.autoContinue.hint.default",
  on: "zaicode.autoContinue.hint.on",
  off: "zaicode.autoContinue.hint.off",
};

/** Session context menu entry: make this the project's MAIN session, or unset it. */
export function ZaicodeMainSessionMenuItem({
  workspacePath,
  workspaceIdentity,
  sessionId,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}) {
  const key = zaicodeMainSessionKey(workspacePath, workspaceIdentity);
  const mainId = useZaicodeMainSessionId(key);
  const setMain = useZaicodeMainSessions((state) => state.setMain);
  const clearMain = useZaicodeMainSessions((state) => state.clearMain);
  const isMain = mainId === sessionId;
  const marked = useZaicodeSchedulerMarked(sessionId);
  const toggleMark = useZaicodeSchedulerMarks((state) => state.toggle);
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const autoContinue = useZaicodeAutoContinue((state) => state.modeFor(sessionId));
  const setAutoContinue = useZaicodeAutoContinue((state) => state.setMode);
  return (
    <>
      <ContextMenuItem
        onSelect={() => (isMain ? clearMain(key) : setMain(key, sessionId))}
        data-zaicode-main-menu-item={isMain ? "unset" : "set"}
      >
        <span className="w-4 text-center text-[var(--zaicode-highlight,var(--color-warning))]">
          {isMain ? "◇" : "◆"}
        </span>
        {isMain ? fmt("zaicode.mainSession.unset") : fmt("zaicode.mainSession.make")}
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={() => toggleMark({ sessionId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })}
        data-zaicode-scheduler-mark-item={marked ? "unmark" : "mark"}
      >
        <span className="w-4 text-center text-[var(--zaicode-highlight,var(--color-warning))]">⚑</span>
        {marked ? fmt("zaicode.mainSession.unmark") : fmt("zaicode.mainSession.mark")}
      </ContextMenuItem>
      <ContextMenuSub>
        <ContextMenuSubTrigger title={fmt("zaicode.mainSession.autoContinueTitle")} data-zaicode-auto-continue-item={autoContinue}>
          {fmt("zaicode.mainSession.autoContinueLine", { mode: fmt(ZAICODE_AUTO_CONTINUE_SHORT_ID[autoContinue]) })}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {ZAICODE_AUTO_CONTINUE_MODES.map((mode) => (
            <ContextMenuItem
              key={mode}
              onSelect={() => setAutoContinue(sessionId, mode)}
              title={fmt(AUTO_CONTINUE_HINT_ID[mode])}
              data-zaicode-auto-continue={mode}
              aria-checked={autoContinue === mode}
              className={autoContinue === mode ? "bg-selected" : undefined}
            >
              <span className="w-4 text-center text-[var(--zaicode-highlight,var(--color-warning))]">{autoContinue === mode ? "◆" : "◇"}</span>
              {fmt(ZAICODE_AUTO_CONTINUE_SHORT_ID[mode])}
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuSeparator />
    </>
  );
}
