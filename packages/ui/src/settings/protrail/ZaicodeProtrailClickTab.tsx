import { RotateCcw } from "lucide-react";
import {
  PROTRAIL_CLICK_STYLES,
  PROTRAIL_CLICK_STYLE_LABEL_IDS,
  PROTRAIL_EASINGS,
  PROTRAIL_LIMITS as L,
  isProtrailElemental,
} from "@/zaicode/protrail/protrailModel.js";
import { useZaicodeProtrail } from "@/zaicode/protrail/zaicodeProtrailStore.js";
import { ProtrailCheck, ProtrailColor, ProtrailGrid, ProtrailGroup, ProtrailSlider, fmt } from "./ZaicodeProtrailControls.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** ProTrail's Click tab: the click itself, press-and-hold, and the motion wake. */

const STYLE_HINT_IDS: Record<(typeof PROTRAIL_CLICK_STYLES)[number], number> = {
  ring: 1, doubleRing: 2, ripple: 3, burst: 4, sparkBurst: 5, softFlash: 6, dotRing: 7, air: 8, fire: 9, water: 10, earth: 11,
};

export function ZaicodeProtrailClickTab() {
  const { intl } = useZCodeIntl();
  const fmtT = (id: string) => intl.formatMessage({ id });
  const { config, setClick, resetClick } = useZaicodeProtrail();
  const c = config.click;
  const off = !c.enabled;
  const noHold = off || !c.holdEnabled;
  const noWake = noHold || !c.holdWakeEnabled;
  const particles = c.style === "burst" || c.style === "sparkBurst" || isProtrailElemental(c.style);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <ProtrailCheck label={fmtT("zaicode.settings.protrail.showClickEffects")} checked={c.enabled} onChange={(enabled) => setClick({ enabled })} />
        <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover" onClick={resetClick}>
          <RotateCcw className="size-3" /> {fmtT("zaicode.settings.protrail.restoreClick")}
        </button>
      </div>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.styleGroup")}>
        <ProtrailGrid
          value={c.style}
          disabled={off}
          options={PROTRAIL_CLICK_STYLES.map((value) => ({ value, label: fmtT(PROTRAIL_CLICK_STYLE_LABEL_IDS[value]), hint: fmtT(`zaicode.settings.protrail.click.${STYLE_HINT_IDS[value]}`) }))}
          onChange={(style) => setClick({ style })}
        />
        {particles ? <ProtrailSlider label={fmtT("zaicode.settings.protrail.particles")} value={c.particleAmount} min={0} max={L.particleAmount[1]} step={1} disabled={off} onChange={(particleAmount) => setClick({ particleAmount })} /> : null}
        {isProtrailElemental(c.style) ? <ProtrailSlider label={fmtT("zaicode.settings.protrail.elementColorStrength")} value={c.elementTint} min={0} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(elementTint) => setClick({ elementTint })} /> : null}
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.colourButtons")}>
        <ProtrailColor label={fmtT("zaicode.settings.protrail.colourLabel")} value={c.color} disabled={off} onChange={(color) => setClick({ color })} />
        <div className="flex flex-wrap gap-3">
          <ProtrailCheck label={fmtT("zaicode.settings.protrail.left")} checked={c.triggerLeft} disabled={off} onChange={(triggerLeft) => setClick({ triggerLeft })} />
          <ProtrailCheck label={fmtT("zaicode.settings.protrail.right")} checked={c.triggerRight} disabled={off} onChange={(triggerRight) => setClick({ triggerRight })} />
          <ProtrailCheck label={fmtT("zaicode.settings.protrail.middle")} checked={c.triggerMiddle} disabled={off} onChange={(triggerMiddle) => setClick({ triggerMiddle })} />
        </div>
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.sizeTiming")}>
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.startRadius")} value={c.startRadiusPx} min={0} max={L.startRadiusPx[1]} step={1} format={fmt.px} disabled={off} onChange={(startRadiusPx) => setClick({ startRadiusPx })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.endRadius")} value={c.endRadiusPx} min={1} max={200} step={1} format={fmt.px} disabled={off} onChange={(endRadiusPx) => setClick({ endRadiusPx })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.duration")} value={c.durationMs} min={L.durationMs[0]} max={L.durationMs[1]} step={10} format={fmt.ms} disabled={off} onChange={(durationMs) => setClick({ durationMs })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.opacity")} value={c.baseOpacity} min={L.clickOpacity[0]} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(baseOpacity) => setClick({ baseOpacity })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.outline")} value={c.outlineThicknessPx} min={L.outlinePx[0]} max={L.outlinePx[1]} step={0.5} format={fmt.px} disabled={off} onChange={(outlineThicknessPx) => setClick({ outlineThicknessPx })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.fill")} value={c.fillOpacity} min={0} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(fillOpacity) => setClick({ fillOpacity })} />
        <ProtrailGrid
          label={fmtT("zaicode.settings.protrail.expansion")}
          value={c.easing}
          columns={3}
          disabled={off}
          options={PROTRAIL_EASINGS.map((value) => ({ value, label: value === "easeOut" ? fmtT("zaicode.settings.protrail.easeOutLabel") : value === "smooth" ? fmtT("zaicode.settings.protrail.smooth") : fmtT("zaicode.settings.protrail.linear") }))}
          onChange={(easing) => setClick({ easing })}
        />
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.pressHoldGroup")}>
        <ProtrailCheck
          label={fmtT("zaicode.settings.protrail.holdEffectHint")}
          checked={c.holdEnabled}
          disabled={off}
          onChange={(holdEnabled) => setClick({ holdEnabled })}
        />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.auraIntensity")} value={c.holdIntensity} min={0.25} max={2} step={0.05} format={fmt.x} disabled={noHold} onChange={(holdIntensity) => setClick({ holdIntensity })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.releaseStrength")} value={c.holdReleaseStrength} min={0.5} max={2} step={0.05} format={fmt.x} disabled={noHold} onChange={(holdReleaseStrength) => setClick({ holdReleaseStrength })} />
        <ProtrailCheck label={fmtT("zaicode.settings.protrail.motionWakeHint")} checked={c.holdWakeEnabled} disabled={noHold} onChange={(holdWakeEnabled) => setClick({ holdWakeEnabled })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.wakeDensity")} value={c.holdWakeDensity} min={0.25} max={2} step={0.05} format={fmt.x} disabled={noWake} onChange={(holdWakeDensity) => setClick({ holdWakeDensity })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.wakeLifetime")} value={c.holdWakeLifetimeMs} min={L.holdWakeLifetimeMs[0]} max={L.holdWakeLifetimeMs[1]} step={10} format={fmt.ms} disabled={noWake} onChange={(holdWakeLifetimeMs) => setClick({ holdWakeLifetimeMs })} />
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.motionWakeAdvanced")}>
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.strength")} value={c.wakeStrength} min={0.25} max={2} step={0.05} format={fmt.x} disabled={noWake} onChange={(wakeStrength) => setClick({ wakeStrength })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.size")} value={c.wakeSize} min={0.5} max={2} step={0.05} format={fmt.x} disabled={noWake} onChange={(wakeSize) => setClick({ wakeSize })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.spread")} value={c.wakeSpread} min={0} max={2} step={0.05} format={fmt.x} disabled={noWake} onChange={(wakeSpread) => setClick({ wakeSpread })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.speedResponse")} value={c.speedResponse} min={0} max={2} step={0.05} format={fmt.x} disabled={noWake} onChange={(speedResponse) => setClick({ speedResponse })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.minMotionSpeed")} value={c.minMotionSpeedPxS} min={0} max={1000} step={10} format={fmt.speed} disabled={noWake} onChange={(minMotionSpeedPxS) => setClick({ minMotionSpeedPxS })} />
        <div className="flex flex-wrap gap-3">
          <ProtrailCheck label={fmtT("zaicode.settings.protrail.turnAccent")} hint={fmtT("zaicode.settings.protrail.turnAccentHint")} checked={c.turnAccent} disabled={noWake} onChange={(turnAccent) => setClick({ turnAccent })} />
          <ProtrailCheck label={fmtT("zaicode.settings.protrail.stopAccent")} hint={fmtT("zaicode.settings.protrail.stopAccentHint")} checked={c.stopAccent} disabled={noWake} onChange={(stopAccent) => setClick({ stopAccent })} />
        </div>
      </ProtrailGroup>
    </div>
  );
}
