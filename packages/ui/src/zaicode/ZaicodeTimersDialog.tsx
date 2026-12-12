import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useZaicodeTimers, type ZaicodeTimerTab } from "./zaicodeTimerStore.js";
import { ZaicodeAlarmsTab, ZaicodeCalendarTab } from "./ZaicodeTimersAlarms.js";
import { ZaicodeIntervalTab, ZaicodeProductivityTab, ZaicodeTempTab } from "./ZaicodeTimersOther.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** FastPrompter's Timers window, tab for tab. */

const TABS: readonly { id: ZaicodeTimerTab; labelId: string; hintId: string }[] = [
  { id: "alarms", labelId: "zaicode.timers.tabAlarms", hintId: "zaicode.timers.tabAlarmsHint" },
  { id: "interval", labelId: "zaicode.timers.tabInterval", hintId: "zaicode.timers.tabIntervalHint" },
  { id: "temp", labelId: "zaicode.timers.tabTemp", hintId: "zaicode.timers.tabTempHint" },
  { id: "productivity", labelId: "zaicode.timers.tabProductivity", hintId: "zaicode.timers.tabProductivityHint" },
  { id: "calendar", labelId: "zaicode.timers.tabCalendar", hintId: "zaicode.timers.tabCalendarHint" },
];

export function ZaicodeTimersPanel({ initialTab = "alarms" }: { initialTab?: ZaicodeTimerTab }) {
  const { intl } = useZCodeIntl();
  const [tab, setTab] = useState<ZaicodeTimerTab>(initialTab);
  useEffect(() => setTab(initialTab), [initialTab]);
  return (
    <div className="flex min-h-0 flex-col gap-2 text-ui-xs text-foreground" data-zaicode-timers>
      <div className="flex flex-wrap gap-px border-b border-border" role="tablist">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            title={intl.formatMessage({ id: entry.hintId })}
            className={cn(
              "-mb-px border border-b-0 px-2 py-0.5",
              tab === entry.id
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-card text-foreground"
                : "border-transparent text-foreground-subtle hover:text-foreground",
            )}
            onClick={() => setTab(entry.id)}
          >
            {intl.formatMessage({ id: entry.labelId })}
          </button>
        ))}
      </div>
      <div className="min-h-0 overflow-y-auto">
        {tab === "alarms" ? <ZaicodeAlarmsTab /> : null}
        {tab === "interval" ? <ZaicodeIntervalTab /> : null}
        {tab === "temp" ? <ZaicodeTempTab /> : null}
        {tab === "productivity" ? <ZaicodeProductivityTab /> : null}
        {tab === "calendar" ? <ZaicodeCalendarTab /> : null}
      </div>
    </div>
  );
}

/** The floating Timers window, opened from the clock, a hotkey or a notification. Mount once. */
export function ZaicodeTimersWindow() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const tab = useZaicodeTimers((state) => state.dialogTab);
  const close = useZaicodeTimers((state) => state.closeDialog);
  useEffect(() => {
    if (!tab) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // Esc inside an open sound picker closes only the picker.
      if (event.key === "Escape" && !document.querySelector("[data-slot='popover-content']")) close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close, tab]);
  if (!tab || typeof document === "undefined") return null;
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/30" onMouseDown={(event) => event.target === event.currentTarget && close()}>
      <div
        role="dialog"
        aria-label={fmt("zaicode.timers.dialogLabel")}
        className="flex max-h-[92vh] w-[min(780px,96vw)] flex-col border border-[var(--zaicode-highlight,var(--color-border-hover))] bg-background text-foreground"
      >
        <div className="flex items-center justify-between border-b border-border bg-card px-2 py-1">
          <span className="text-ui-sm text-foreground">{fmt("zaicode.timers.dialogTitle")}</span>
          <span className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.timers.dialogHelp")}</span>
          <button type="button" aria-label={fmt("zaicode.timers.closeAria")} className="flex size-5 items-center justify-center text-foreground-subtle hover:bg-hover" onClick={close}>
            <X className="size-3.5" />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto p-2">
          <ZaicodeTimersPanel initialTab={tab} />
        </div>
      </div>
    </div>,
    document.body,
  );
}
