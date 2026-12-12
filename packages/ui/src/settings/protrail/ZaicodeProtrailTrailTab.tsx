import { RotateCcw } from "lucide-react";
import {
  PROTRAIL_COLOR_MODES,
  PROTRAIL_COLOR_MODE_LABEL_IDS,
  PROTRAIL_FADE_CURVES,
  PROTRAIL_LIMITS as L,
  PROTRAIL_SPARKLE_MODES,
  PROTRAIL_TRAIL_STYLES,
  PROTRAIL_TRAIL_STYLE_LABEL_IDS,
} from "@/zaicode/protrail/protrailModel.js";
import { useZaicodeProtrail } from "@/zaicode/protrail/zaicodeProtrailStore.js";
import { ProtrailCheck, ProtrailColor, ProtrailGrid, ProtrailGroup, ProtrailSlider, fmt } from "./ZaicodeProtrailControls.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** ProTrail's Trail tab: style, colours, shape, fade and the sparkle layer. */

const STYLE_HINT_IDS: Record<(typeof PROTRAIL_TRAIL_STYLES)[number], number> = {
  classic: 1, softGlow: 2, comet: 3, neon: 4, dotted: 5, pulse: 6, ribbon: 7, spark: 8,
};
const SPARKLE_HINT_IDS: Record<(typeof PROTRAIL_SPARKLE_MODES)[number], number> = {
  off: 9, stardust: 10, twinkle: 11, glitter: 12, firefly: 13, shards: 14,
};

export function ZaicodeProtrailTrailTab() {
  const { intl } = useZCodeIntl();
  const fmtT = (id: string) => intl.formatMessage({ id });
  const { config, setTrail, resetTrail } = useZaicodeProtrail();
  const t = config.trail;
  const off = !t.enabled;
  const glowing = t.style === "softGlow" || t.style === "neon";
  const dotted = t.style === "dotted" || t.style === "spark";
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <ProtrailCheck label={fmtT("zaicode.settings.protrail.showTrail")} checked={t.enabled} onChange={(enabled) => setTrail({ enabled })} />
        <button type="button" className="flex items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover" onClick={resetTrail}>
          <RotateCcw className="size-3" /> {fmtT("zaicode.settings.protrail.restoreTrail")}
        </button>
      </div>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.styleGroup")}>
        <ProtrailGrid
          value={t.style}
          disabled={off}
          options={PROTRAIL_TRAIL_STYLES.map((value) => ({ value, label: fmtT(PROTRAIL_TRAIL_STYLE_LABEL_IDS[value]), hint: fmtT(`zaicode.settings.protrail.trail.${STYLE_HINT_IDS[value]}`) }))}
          onChange={(style) => setTrail({ style })}
        />
        {glowing ? <ProtrailSlider label={fmtT("zaicode.settings.protrail.glowStrength")} value={t.glowStrength} min={0} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(glowStrength) => setTrail({ glowStrength })} /> : null}
        {dotted ? <ProtrailSlider label={fmtT("zaicode.settings.protrail.dotSpacing")} value={t.segmentSpacingPx} min={L.segmentSpacingPx[0]} max={L.segmentSpacingPx[1]} step={1} format={fmt.px} disabled={off} onChange={(segmentSpacingPx) => setTrail({ segmentSpacingPx })} /> : null}
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.colourGroup")}>
        <ProtrailGrid
          value={t.colorMode}
          disabled={off}
          options={PROTRAIL_COLOR_MODES.map((value) => ({ value, label: fmtT(PROTRAIL_COLOR_MODE_LABEL_IDS[value]) }))}
          onChange={(colorMode) => setTrail({ colorMode })}
        />
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          <ProtrailColor label={fmtT("zaicode.settings.protrail.startHead")} value={t.start} disabled={off} onChange={(start) => setTrail({ start })} />
          <ProtrailColor label={fmtT("zaicode.settings.protrail.fadeTail")} value={t.fade} disabled={off || t.colorMode === "full"} onChange={(fade) => setTrail({ fade })} />
        </div>
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.shapeGroup")}>
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.headThickness")} value={t.headThicknessPx} min={L.thicknessPx[0]} max={L.thicknessPx[1]} step={0.5} format={fmt.px} disabled={off} onChange={(headThicknessPx) => setTrail({ headThicknessPx })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.tailThickness")} value={t.tailThicknessPx} min={L.thicknessPx[0]} max={L.thicknessPx[1]} step={0.5} format={fmt.px} disabled={off} onChange={(tailThicknessPx) => setTrail({ tailThicknessPx })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.taper")} value={t.taperStrength} min={0} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(taperStrength) => setTrail({ taperStrength })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.smoothing")} value={t.smoothing} min={0} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(smoothing) => setTrail({ smoothing })} />
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.fadeGroup")}>
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.lifetime")} value={t.lifetimeMs} min={L.lifetimeMs[0]} max={L.lifetimeMs[1]} step={10} format={fmt.ms} disabled={off} onChange={(lifetimeMs) => setTrail({ lifetimeMs })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.opacity")} value={t.baseOpacity} min={L.trailOpacity[0]} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(baseOpacity) => setTrail({ baseOpacity })} />
        <ProtrailSlider label={fmtT("zaicode.settings.protrail.fadeStartsAt")} value={t.fadeStart} min={0} max={0.95} step={0.05} format={fmt.pct} disabled={off} onChange={(fadeStart) => setTrail({ fadeStart })} />
        <ProtrailGrid
          label={fmtT("zaicode.settings.protrail.fadeCurve")}
          value={t.fadeCurve}
          columns={3}
          disabled={off}
          options={PROTRAIL_FADE_CURVES.map((value) => ({ value, label: value === "easeOut" ? fmtT("zaicode.settings.protrail.easeOutLabel") : value === "smooth" ? fmtT("zaicode.settings.protrail.smooth") : fmtT("zaicode.settings.protrail.linear") }))}
          onChange={(fadeCurve) => setTrail({ fadeCurve })}
        />
      </ProtrailGroup>
      <ProtrailGroup title={fmtT("zaicode.settings.protrail.sparklesGroup")}>
        <ProtrailGrid
          value={t.sparkleMode}
          columns={6}
          disabled={off}
          options={PROTRAIL_SPARKLE_MODES.map((value) => ({ value, label: fmtT(`zaicode.settings.protrail.sparkle.${value}`), hint: fmtT(`zaicode.settings.protrail.trail.${SPARKLE_HINT_IDS[value]}`) }))}
          onChange={(sparkleMode) => setTrail({ sparkleMode })}
        />
        {t.sparkleMode !== "off" ? (
          <>
            <ProtrailSlider label={fmtT("zaicode.settings.protrail.amount")} value={t.sparkleAmount} min={0} max={1} step={0.05} format={fmt.pct} disabled={off} onChange={(sparkleAmount) => setTrail({ sparkleAmount })} />
            <ProtrailSlider label={fmtT("zaicode.settings.protrail.size")} value={t.sparkleSizePx} min={L.sparkleSizePx[0]} max={L.sparkleSizePx[1]} step={0.5} format={fmt.px} disabled={off} onChange={(sparkleSizePx) => setTrail({ sparkleSizePx })} />
            <ProtrailSlider label={fmtT("zaicode.settings.protrail.spread")} value={t.sparkleSpreadPx} min={0} max={L.sparkleSpreadPx[1]} step={1} format={fmt.px} disabled={off} onChange={(sparkleSpreadPx) => setTrail({ sparkleSpreadPx })} />
          </>
        ) : null}
      </ProtrailGroup>
    </div>
  );
}
