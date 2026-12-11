import { ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { useZaicodeSidebarPrefs } from "@/zaicode/zaicodeSidebarPrefs.js";

export function ZaicodeResourceMonitorSettings() {
  const prefs = useZaicodeSidebarPrefs();
  return (
    <div className="grid gap-1">
      <ZaicodePrefSegment
        label="Project resource indicators"
        value={prefs.resourceIndicators}
        options={[
          { value: "off", label: "Off" },
          { value: "cpu", label: "CPU" },
          { value: "cpu-ram", label: "CPU + RAM" },
          { value: "detailed", label: "Detailed" },
        ]}
        onChange={(resourceIndicators) => prefs.update({ resourceIndicators })}
      />
      <ZaicodePrefSegment
        label="Conversation timing"
        value={prefs.timingDisplay}
        options={[
          { value: "off", label: "Off" },
          { value: "start", label: "Start only" },
          { value: "elapsed", label: "Elapsed only" },
          { value: "start-elapsed", label: "Start + elapsed" },
          { value: "detailed", label: "Detailed" },
        ]}
        onChange={(timingDisplay) => prefs.update({ timingDisplay })}
      />
      <ZaicodePrefSegment
        label="Resource sampling"
        value={prefs.resourcePreset}
        options={[
          { value: "balanced", label: "Balanced" },
          { value: "performance", label: "Performance" },
          { value: "eco", label: "Eco" },
        ]}
        onChange={(resourcePreset) => prefs.update({ resourcePreset })}
      />
      <div className="flex flex-wrap gap-3 tabular-nums">
        <label className="flex items-center gap-1">
          Idle CPU threshold (%)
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
          Idle observation (seconds)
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
