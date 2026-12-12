import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { ZaicodePrefCheck, ZaicodePrefSegment } from "../ZaicodePrefControls.js";
import { SAIPEGGLE_LIMITS as L, SPG_POWERS, SPG_POWER_INFO, type SaipeggleSettings } from "./saipeggleModel.js";
import { useSaipeggle } from "./saipeggleStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** SAIPEGGLE -> Settings: the rules of a level, the look and the feel. Every change starts the level again. */

function Slider({
  label,
  value,
  range,
  step,
  format,
  onChange,
}: {
  label: string;
  value: number;
  range: readonly [number, number];
  step: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="grid grid-cols-[minmax(0,1fr)_minmax(90px,180px)_64px] items-center gap-2">
      <span className="text-foreground-subtle">{label}</span>
      <input type="range" min={range[0]} max={range[1]} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
      <span className="text-right tabular-nums text-foreground">{format(value)}</span>
    </label>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border border-border/60 p-2">
      <h3 className="text-ui-sm text-foreground">{title}</h3>
      {children}
    </section>
  );
}

const pct = (value: number) => `${Math.round(value * 100)}%`;
const times = (value: number) => `${value.toFixed(2)}×`;

export function ZaicodeSaipeggleSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const settings = useSaipeggle((state) => state.settings);
  const set = useSaipeggle((state) => state.setSettings);
  const reset = useSaipeggle((state) => state.resetSettings);
  const resetProgress = useSaipeggle((state) => state.resetProgress);
  const [confirmReset, setConfirmReset] = useState(false);
  const patch = <K extends keyof SaipeggleSettings>(key: K) => (value: SaipeggleSettings[K]) => set({ [key]: value } as Partial<SaipeggleSettings>);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 text-ui-xs" data-zaicode-saipeggle-settings>
      <div className="flex items-center justify-between">
        <span className="text-foreground-subtle">{fmt("zaicode.saipeggle.settings.restartNote")}</span>
        <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover" onClick={reset}>
          <RotateCcw className="size-3" /> {fmt("zaicode.saipeggle.settings.defaults")}
        </button>
      </div>
      <Group title={fmt("zaicode.saipeggle.settings.masterPowerGroup")}>
        <ZaicodePrefSegment
          label={fmt("zaicode.saipeggle.settings.greenPegsGive")}
          value={settings.power}
          options={[
            { value: "stage", label: fmt("zaicode.saipeggle.settings.stageMaster"), hint: fmt("zaicode.saipeggle.settings.stageMasterHint") },
            ...SPG_POWERS.map((power) => ({ value: power, label: fmt(SPG_POWER_INFO[power].nameId), hint: fmt(SPG_POWER_INFO[power].textId) })),
          ]}
          onChange={patch("power")}
        />
        <ZaicodePrefCheck checked={settings.aimGuide} onChange={patch("aimGuide")} label={fmt("zaicode.saipeggle.settings.aimGuide")} />
      </Group>
      <Group title={fmt("zaicode.saipeggle.settings.levelRulesGroup")}>
        <Slider label={fmt("zaicode.saipeggle.settings.ballsPerLevel")} value={settings.balls} range={L.balls} step={1} format={String} onChange={patch("balls")} />
        <Slider label={fmt("zaicode.saipeggle.settings.orangePegs")} value={settings.orange} range={L.orange} step={1} format={String} onChange={patch("orange")} />
        <Slider label={fmt("zaicode.saipeggle.settings.greenPegs")} value={settings.green} range={L.green} step={1} format={String} onChange={patch("green")} />
        <ZaicodePrefCheck checked={settings.purple} onChange={patch("purple")} label={fmt("zaicode.saipeggle.settings.purplePeg")} />
        <Slider label={fmt("zaicode.saipeggle.settings.pegDensity")} value={settings.density} range={L.density} step={0.05} format={pct} onChange={patch("density")} />
      </Group>
      <Group title={fmt("zaicode.saipeggle.settings.physicsGroup")}>
        <Slider label={fmt("zaicode.saipeggle.settings.gravity")} value={settings.gravity} range={L.gravity} step={0.05} format={times} onChange={patch("gravity")} />
        <Slider label={fmt("zaicode.saipeggle.settings.bounce")} value={settings.bounce} range={L.bounce} step={0.01} format={pct} onChange={patch("bounce")} />
        <Slider label={fmt("zaicode.saipeggle.settings.bucketSpeed")} value={settings.bucketSpeed} range={L.bucketSpeed} step={0.05} format={times} onChange={patch("bucketSpeed")} />
      </Group>
      <Group title={fmt("zaicode.saipeggle.settings.feverGroup")}>
        <ZaicodePrefCheck checked={settings.fever} onChange={patch("fever")} label={fmt("zaicode.saipeggle.settings.feverBuckets")} />
        <ZaicodePrefCheck checked={settings.slowMo} onChange={patch("slowMo")} label={fmt("zaicode.saipeggle.settings.slowMotion")} />
        <ZaicodePrefCheck checked={settings.feverMusic} onChange={patch("feverMusic")} label={fmt("zaicode.saipeggle.settings.feverTune")} />
        <ZaicodePrefCheck checked={settings.particles} onChange={patch("particles")} label={fmt("zaicode.saipeggle.settings.pixelSparks")} />
        <ZaicodePrefCheck checked={settings.shake} onChange={patch("shake")} label={fmt("zaicode.saipeggle.settings.screenShake")} />
      </Group>
      <Group title={fmt("zaicode.saipeggle.settings.lookGroup")}>
        <ZaicodePrefSegment
          label={fmt("zaicode.saipeggle.settings.colours")}
          value={settings.colors}
          options={[
            { value: "palette", label: fmt("zaicode.saipeggle.settings.myPalette"), hint: fmt("zaicode.saipeggle.settings.myPaletteHint") },
            { value: "classic", label: fmt("zaicode.saipeggle.settings.classicPegs"), hint: fmt("zaicode.saipeggle.settings.classicHint") },
          ]}
          onChange={patch("colors")}
        />
        <Slider label={fmt("zaicode.saipeggleSettings.pixelSize0AsBig")} value={settings.scale} range={L.scale} step={1} format={(value) => (value === 0 ? "auto" : `${value}×`)} onChange={patch("scale")} />
      </Group>
      <Group title={fmt("zaicode.saipeggle.settings.progressGroup")}>
        <p className="text-foreground-subtle">{fmt("zaicode.saipeggle.settings.soundsNote")}</p>
        <button
          type="button"
          className="self-start border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover"
          onClick={() => {
            if (!confirmReset) {
              setConfirmReset(true);
              setTimeout(() => setConfirmReset(false), 4000);
              return;
            }
            resetProgress();
            setConfirmReset(false);
          }}
        >
          {confirmReset ? fmt("zaicode.saipeggle.settings.confirmReset") : fmt("zaicode.saipeggle.settings.resetProgress")}
        </button>
      </Group>
    </div>
  );
}
