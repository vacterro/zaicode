import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeClockSettingsPanel } from "@/zaicode/ZaicodeTopbarClock.js";
import { ZaicodeTimersPanel } from "@/zaicode/ZaicodeTimersDialog.js";
import { useZaicodeTimers } from "@/zaicode/zaicodeTimerStore.js";

/**
 * Settings -> Timers: the same tabs as the Timers window (alarms, interval
 * reminders, Temp Timer, productivity, calendar) plus what the title-bar
 * clock shows.
 */
export function ZaicodeTimersSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const openDialog = useZaicodeTimers((state) => state.openDialog);
  return (
    <div className="flex flex-col gap-4 text-ui-xs" data-zaicode-timers-settings>
      <section className="flex flex-col gap-2 border border-border bg-card p-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.timers.title")}</h2>
            <p className="mt-1 max-w-[580px] text-foreground-subtle">{fmt("zaicode.settings.timers.intro")}</p>
          </div>
          <Button size="sm" variant="outline" onClick={() => openDialog("alarms")}>
            {fmt("zaicode.settings.timers.openWindow")}
          </Button>
        </div>
        <ZaicodeTimersPanel />
      </section>
      <section className="flex max-w-[480px] flex-col gap-1.5 border border-border bg-card p-4">
        <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.timers.clockTitle")}</h2>
        <p className="text-foreground-subtle">{fmt("zaicode.settings.timers.clockHint")}</p>
        <ZaicodeClockSettingsPanel />
      </section>
    </div>
  );
}
