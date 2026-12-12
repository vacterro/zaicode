import { ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeSidebarPrefs } from "@/zaicode/zaicodeSidebarPrefs.js";

export function ZaicodeResourceMonitorSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const prefs = useZaicodeSidebarPrefs();
  return (
    <div className="grid gap-1">
      <ZaicodePrefSegment
        label={fmt("zaicode.settings.resourceMonitor.title")}
        value={prefs.resourceIndicators}
        options={[
          { value: "off", label: fmt("zaicode.settings.resourceMonitor.off") },
          { value: "cpu", label: "CPU" },
          { value: "cpu-ram", label: fmt("zaicode.settings.resourceMonitor.cpuRam") },
          { value: "detailed", label: fmt("zaicode.settings.resourceMonitor.detailed") },
        ]}
        onChange={(resourceIndicators) => prefs.update({ resourceIndicators })}
      />
      <ZaicodePrefSegment
        label={fmt("zaicode.settings.resourceMonitor.conversationTiming")}
        value={prefs.timingDisplay}
        options={[
          { value: "off", label: fmt("zaicode.settings.resourceMonitor.off") },
          { value: "start", label: fmt("zaicode.settings.resourceMonitor.startOnly") },
          { value: "elapsed", label: fmt("zaicode.settings.resourceMonitor.elapsedOnly") },
          { value: "start-elapsed", label: fmt("zaicode.settings.resourceMonitor.startElapsed") },
          { value: "detailed", label: fmt("zaicode.settings.resourceMonitor.detailed") },
        ]}
        onChange={(timingDisplay) => prefs.update({ timingDisplay })}
      />
      <ZaicodePrefSegment
        label={fmt("zaicode.settings.resourceMonitor.sampling")}
        value={prefs.resourcePreset}
        options={[
          { value: "balanced", label: fmt("zaicode.settings.resourceMonitor.balanced") },
          { value: "performance", label: fmt("zaicode.settings.resourceMonitor.performance") },
          { value: "eco", label: fmt("zaicode.settings.resourceMonitor.eco") },
        ]}
        onChange={(resourcePreset) => prefs.update({ resourcePreset })}
      />
      <div className="flex flex-wrap gap-3 tabular-nums">
        <label className="flex items-center gap-1">
          {fmt("zaicode.settings.resourceMonitor.idleCpuThreshold")}
          <input className="w-16 border border-border bg-background px-1" type="number" min={1} max={100}
            defaultValue={prefs.resourceIdleCpuThreshold}
            onBlur={(event) => {
              const { valueAsNumber } = event.currentTarget;
              if (!Number.isFinite(valueAsNumber)) return;
              prefs.update({ resourceIdleCpuThreshold: valueAsNumber });
              event.currentTarget.value = String(useZaicodeSidebarPrefs.getState().resourceIdleCpuThreshold);
            }} />
        </label>
        <label className="flex items-center gap-1">
          {fmt("zaicode.settings.resourceMonitor.idleObservation")}
          <input className="w-16 border border-border bg-background px-1" type="number" min={30} max={3600}
            defaultValue={prefs.resourceIdleSeconds}
            onBlur={(event) => {
              const { valueAsNumber } = event.currentTarget;
              if (!Number.isFinite(valueAsNumber)) return;
              prefs.update({ resourceIdleSeconds: valueAsNumber });
              event.currentTarget.value = String(useZaicodeSidebarPrefs.getState().resourceIdleSeconds);
            }} />
        </label>
      </div>
    </div>
  );
}
