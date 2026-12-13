import { cn } from "@/components/lib/utils.js";
import { ZaicodeIcon } from "./zaicodeIconSlots.js";
import { readinessBarColor } from "./zaicodeTodoProgress.js";
import { useZaicodeRunningSessions, useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { isZaicodeLayoutEntryShown, useZaicodeLayout } from "./zaicodeLayoutPrefs.js";
import { cycleZaicodeSession, openZaicodeSession, useZaicodeSessionNav } from "./zaicodeSessionNav.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** Header toggle for the sidebar menu block (New task, ZAICODE, ... as the operator chose). */
export function ZaicodeSidebarNavToggle() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const navOpen = useZaicodeSidebarPrefs((state) => state.navOpen);
  const update = useZaicodeSidebarPrefs((state) => state.update);
  const label = fmt(navOpen ? "zaicode.sidebarTools.hideMenuTitle" : "zaicode.sidebarTools.showMenuTitle");
  return (
    <button
      type="button"
      aria-pressed={navOpen}
      aria-label={label}
      title={label}
      onClick={() => update({ navOpen: !navOpen })}
      className={cn(
        "flex size-7 items-center justify-center text-foreground-subtle hover:bg-hover hover:text-foreground",
        navOpen && "bg-selected text-foreground",
      )}
    >
      <ZaicodeIcon slot={navOpen ? "tool.menuOpen" : "tool.menu"} />
    </button>
  );
}

/**
 * How many sessions are working right now, plus one Battlezone F-group cell
 * per worker: black (just started) -> red -> amber -> green (almost done).
 * Click a cell to open that session; click the count to jump to the next
 * working one (right-click: back).
 */
export function ZaicodeRunningMeter() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const sessions = useZaicodeRunningSessions((state) => state.sessions);
  const entry = useZaicodeLayout((state) => state.headerTools.find((tool) => tool.id === "meter"));
  const actionView = useZaicodeUiPrefs((state) => state.actionView);
  const activeTaskId = useZaicodeSessionNav((state) => state.activeTaskId);
  // T-134: "while working" / "while idle" apply; the meter sits outside the button row, so "hover" keeps it shown.
  if (entry && !isZaicodeLayoutEntryShown(entry, { working: sessions.length, hover: true, view: actionView })) return null;
  const count = sessions.length;
  const ordered = [...sessions].sort((left, right) => right.ratio - left.ratio);
  const title =
    count === 0
      ? fmt("zaicode.sidebarTools.nothingWorking")
      : `${fmt("zaicode.sidebarTools.workingNowTitle", { count })}\n${ordered
          .map((session) => `${Math.round(session.ratio * 100)}%  ${session.title}`)
          .join("\n")}`;
  const shown = ordered.slice(0, 12);
  const cellWidth = shown.length > 8 ? "w-1" : shown.length > 5 ? "w-1.5" : "w-2.5";
  const cellGap = shown.length > 8 ? "gap-[1px]" : shown.length > 5 ? "gap-0.5" : "gap-1";

  return (
    <span
      className={cn("flex h-7 shrink-0 items-center px-1 tabular-nums max-w-[88px]", cellGap)}
      title={title}
      aria-label={fmt("zaicode.sidebarTools.sessionsWorking", { count })}
      data-zaicode-running-meter={count}
      data-zaicode-help="header"
    >
      <div className={cn("flex items-center shrink min-w-0", cellGap)}>
        {shown.map((session) => (
          <button
            key={session.sessionId}
            type="button"
            title={fmt("zaicode.sidebarTools.cellTitle", { pct: Math.round(session.ratio * 100), title: session.title })}
            aria-label={fmt("zaicode.sidebarHeaderTools.open", { title: session.title })}
            className={cn(
              "h-4 shrink-0 border hover:border-[var(--zaicode-highlight,#f0c040)]",
              session.sessionId === activeTaskId ? "border-[var(--zaicode-highlight,#f0c040)]" : "border-black",
              cellWidth,
            )}
            style={{ background: readinessBarColor(session.ratio) }}
            onClick={() => openZaicodeSession(session)}
          />
        ))}
      </div>
      <button
        type="button"
        className={cn("shrink-0 px-1 text-ui-sm hover:text-foreground", count > 0 ? "text-foreground" : "text-foreground-subtlest")}
        title={count > 0 ? fmt("zaicode.sidebarTools.nextWorkingTitle") : fmt("zaicode.sidebarTools.nothingWorkingShort")}
        disabled={count === 0}
        onClick={() => cycleZaicodeSession(1, sessions)}
        onContextMenu={(event) => {
          event.preventDefault();
          cycleZaicodeSession(-1, sessions);
        }}
      >
        {count}
      </button>
    </span>
  );
}
