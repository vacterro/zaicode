import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import { ZaicodeChangeCounter } from "@/zaicode/ZaicodeChangeCounter.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_FLOATER_LIMITS,
  ZAICODE_FLOATER_ORDERS,
  ZAICODE_FLOATER_STYLES,
  useZaicodeChangeFloaters,
  type ZaicodeFloaterSuffix,
} from "@/zaicode/zaicodeChangeFloaters.js";

/**
 * Settings -> Highlights & motion -> Change numbers (SRC-060): the RPG-style
 * "+N" heal / "-N" damage numbers over the Changes counter. Every knob, and a
 * test counter to try them on.
 */

const SUFFIXES: readonly { value: ZaicodeFloaterSuffix; labelId: string; hintId: string }[] = [
  { value: "none", labelId: "zaicode.settings.changeFloater.onlyNumber", hintId: "zaicode.settings.changeFloater.onlyNumber" },
  { value: "hp", labelId: "zaicode.settings.changeFloater.hpExample", hintId: "zaicode.settings.changeFloater.hpHint" },
  { value: "lines", labelId: "zaicode.settings.changeFloater.linesExample", hintId: "zaicode.settings.changeFloater.linesHint" },
];

function ColorField({
  label,
  value,
  fallback,
  onChange,
}: {
  label: string;
  value: string;
  fallback: string;
  onChange: (value: string) => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-foreground-subtle">{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="color"
          className="h-5 w-8 cursor-pointer border border-border bg-card p-0"
          value={value || fallback}
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          className="border border-border px-1 text-foreground-subtlest hover:bg-hover hover:text-foreground disabled:opacity-40"
          disabled={!value}
          title={intl.formatMessage({ id: "zaicode.settings.changeFloater.backToTheme" })}
          onClick={() => onChange("")}
        >
          {fmt("zaicode.changeFloaterSettings.theme")}
        </button>
      </span>
    </label>
  );
}

export function ZaicodeChangeFloaterSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeChangeFloaters();
  const [test, setTest] = useState({ added: 120, removed: 30 });
  const off = !prefs.enabled;
  return (
    <section
      className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs"
      data-zaicode-change-floater-settings
      data-zaicode-help="changes"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.changeFloater.title")}</h2>
          <p className="mt-1 max-w-[620px] text-foreground-subtle">{fmt("zaicode.settings.changeFloater.intro")}</p>
        </div>
        <button
          type="button"
          className="flex shrink-0 items-center gap-1 border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
          onClick={() => prefs.reset()}
        >
          <RotateCcw className="size-3" />
          {fmt("zaicode.settings.changeFloater.default")}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3 border border-border/60 px-3 py-2">
        <span className="text-foreground-subtle">{fmt("zaicode.settings.changeFloater.tryIt")}</span>
        <ZaicodeChangeCounter
          added={test.added}
          removed={test.removed}
          scopeKey="settings-preview"
          demo
          className="flex items-center gap-1.5 font-mono text-ui-base tabular-nums"
        >
          <span className="text-[var(--color-diff-added)]">+{test.added}</span>
          <span className="text-[var(--color-diff-removed)]">-{test.removed}</span>
        </ZaicodeChangeCounter>
        {(
          ([
            ["zaicode.settings.changeFloater.healExample", { added: 12, removed: 0 }],
            ["zaicode.settings.changeFloater.damageExample", { added: 0, removed: 7 }],
            ["zaicode.settings.changeFloater.both", { added: 24, removed: 9 }],
            ["zaicode.settings.changeFloater.critical", { added: Math.max(prefs.critAt, 1), removed: 0 }],
          ] as const)
        ).map(([labelId, delta]) => (
          <button
            key={labelId}
            type="button"
            className="border border-border px-1.5 py-px text-foreground-subtle hover:bg-hover hover:text-foreground"
            onClick={() =>
              setTest((current) => ({ added: current.added + delta.added, removed: current.removed + delta.removed }))
            }
          >
            {fmt(labelId)}
          </button>
        ))}
      </div>

      <div className="grid max-w-[720px] grid-cols-1 gap-x-6 gap-y-1.5 md:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <ZaicodePrefCheck
            checked={prefs.enabled}
            onChange={(enabled) => prefs.update({ enabled })}
            label={fmt("zaicode.settings.changeFloater.show")}
          />
          <ZaicodePrefCheck
            checked={prefs.showHeal}
            disabled={off}
            onChange={(showHeal) => prefs.update({ showHeal })}
            label={fmt("zaicode.settings.changeFloater.addedHeal")}
          />
          <ZaicodePrefCheck
            checked={prefs.showDamage}
            disabled={off}
            onChange={(showDamage) => prefs.update({ showDamage })}
            label={fmt("zaicode.settings.changeFloater.removedDamage")}
          />
          <ZaicodePrefCheck
            checked={prefs.showSpawn}
            disabled={off}
            onChange={(showSpawn) => prefs.update({ showSpawn })}
            label={fmt("zaicode.settings.changeFloater.newFiles")}
            hint={fmt("zaicode.settings.changeFloater.newFilesHint")}
          />
          <label className="flex items-center justify-between gap-2">
            <span className="text-foreground-subtle">{fmt("zaicode.settings.changeFloater.spawnedWord")}</span>
            <input
              className="w-24 border border-border bg-background px-1 text-foreground"
              value={prefs.spawnLabel}
              maxLength={12}
              title={fmt("zaicode.settings.changeFloater.spawnedWordHint")}
              onChange={(event) => prefs.update({ spawnLabel: event.target.value })}
            />
          </label>
          <ZaicodePrefSegment
            label={fmt("zaicode.settings.changeFloater.styleLabel")}
            value={prefs.style}
            options={ZAICODE_FLOATER_STYLES.map((style) => ({ value: style.id, label: fmt(style.labelId), hint: fmt(style.hintId) }))}
            disabled={off}
            onChange={(style) => prefs.update({ style })}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.settings.changeFloater.textLabel")}
            value={prefs.suffix}
            options={SUFFIXES.map((s) => ({ value: s.value, label: fmt(s.labelId), hint: fmt(s.hintId) }))}
            disabled={off}
            onChange={(suffix) => prefs.update({ suffix })}
          />
          <ZaicodePrefCheck
            checked={prefs.outline}
            disabled={off}
            onChange={(outline) => prefs.update({ outline })}
            label={fmt("zaicode.settings.changeFloater.darkOutline")}
          />
          <ZaicodePrefCheck
            checked={prefs.flashCounter}
            disabled={off}
            onChange={(flashCounter) => prefs.update({ flashCounter })}
            label={fmt("zaicode.settings.changeFloater.flashes")}
          />
          <ZaicodePrefCheck
            checked={prefs.sound}
            disabled={off}
            onChange={(sound) => prefs.update({ sound })}
            label={fmt("zaicode.settings.changeFloater.soundHint")}
          />
          <ZaicodePrefCheck
            checked={prefs.ignoreReducedMotion}
            disabled={off}
            onChange={(ignoreReducedMotion) => prefs.update({ ignoreReducedMotion })}
            label={fmt("zaicode.settings.changeFloater.keepMovingCalm")}
            hint={fmt("zaicode.settings.changeFloater.keepMovingHint")}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.settings.changeFloater.bothAtOnce")}
            value={prefs.order}
            options={ZAICODE_FLOATER_ORDERS.map((o) => ({ value: o.value, label: fmt(o.labelId), hint: fmt(o.hintId) }))}
            disabled={off}
            onChange={(order) => prefs.update({ order })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.gap")}
            value={prefs.sequenceGapMs}
            min={ZAICODE_FLOATER_LIMITS.sequenceGapMs[0]}
            max={ZAICODE_FLOATER_LIMITS.sequenceGapMs[1]}
            step={50}
            format={(ms) => (ms === 0 ? fmt("zaicode.settings.changeFloater.noneValue") : `${(ms / 1000).toFixed(2)} s`)}
            disabled={off || prefs.order === "together"}
            onChange={(sequenceGapMs) => prefs.update({ sequenceGapMs })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.floatDistance")}
            value={prefs.distancePx}
            min={ZAICODE_FLOATER_LIMITS.distancePx[0]}
            max={ZAICODE_FLOATER_LIMITS.distancePx[1]}
            step={4}
            suffix="px"
            disabled={off}
            onChange={(distancePx) => prefs.update({ distancePx })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.howLongStays")}
            value={prefs.durationMs}
            min={ZAICODE_FLOATER_LIMITS.durationMs[0]}
            max={ZAICODE_FLOATER_LIMITS.durationMs[1]}
            step={200}
            format={(ms) => `${(ms / 1000).toFixed(1)} s`}
            disabled={off}
            onChange={(durationMs) => prefs.update({ durationMs })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.sizeLabel")}
            value={prefs.scalePct}
            min={ZAICODE_FLOATER_LIMITS.scalePct[0]}
            max={ZAICODE_FLOATER_LIMITS.scalePct[1]}
            step={10}
            suffix="%"
            disabled={off}
            onChange={(scalePct) => prefs.update({ scalePct })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.criticalFrom")}
            value={prefs.critAt}
            min={ZAICODE_FLOATER_LIMITS.critAt[0]}
            max={ZAICODE_FLOATER_LIMITS.critAt[1]}
            step={10}
            disabled={off}
            onChange={(critAt) => prefs.update({ critAt })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.addUpWithin")}
            value={prefs.mergeMs}
            min={ZAICODE_FLOATER_LIMITS.mergeMs[0]}
            max={ZAICODE_FLOATER_LIMITS.mergeMs[1]}
            step={100}
            format={(ms) => (ms === 0 ? fmt("zaicode.settings.changeFloater.offValue") : `${(ms / 1000).toFixed(1)} s`)}
            disabled={off}
            onChange={(mergeMs) => prefs.update({ mergeMs })}
          />
          <ZaicodePrefStepper
            label={fmt("zaicode.settings.changeFloater.mostAtOnce")}
            value={prefs.maxFloaters}
            min={ZAICODE_FLOATER_LIMITS.maxFloaters[0]}
            max={ZAICODE_FLOATER_LIMITS.maxFloaters[1]}
            disabled={off}
            onChange={(maxFloaters) => prefs.update({ maxFloaters })}
          />
          <ColorField
            label={fmt("zaicode.settings.changeFloater.healColour")}
            value={prefs.healColor}
            fallback="#4caf50"
            onChange={(healColor) => prefs.update({ healColor })}
          />
          <ColorField
            label={fmt("zaicode.settings.changeFloater.damageColour")}
            value={prefs.damageColor}
            fallback="#e05555"
            onChange={(damageColor) => prefs.update({ damageColor })}
          />
        </div>
      </div>
    </section>
  );
}
