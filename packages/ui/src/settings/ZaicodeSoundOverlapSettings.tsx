import { Switch } from "@/components/ui/switch.js";
import { ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { setZaicodeSoundSettings, useZaicodeSoundSettings } from "@/zaicode/zaicodeSoundEvents.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_SOUND_LIMIT_MAX,
  ZAICODE_SOUND_LIMIT_MIN,
  type ZaicodeSoundOverlap,
} from "@/zaicode/zaicodeSoundPolicy.js";

const OVERLAPS: readonly { value: ZaicodeSoundOverlap; labelId: string; hintId: string }[] = [
  { value: "mix", labelId: "zaicode.settings.soundOverlap.mixLabel", hintId: "zaicode.settings.soundOverlap.mixHint" },
  { value: "queue", labelId: "zaicode.settings.soundOverlap.queueLabel", hintId: "zaicode.settings.soundOverlap.queueHint" },
  { value: "cut", labelId: "zaicode.settings.soundOverlap.cutLabel", hintId: "zaicode.settings.soundOverlap.cutHint" },
];

const EXPLAIN_ID: Record<ZaicodeSoundOverlap, string> = {
  mix: "zaicode.settings.soundOverlap.mixExplain",
  queue: "zaicode.settings.soundOverlap.queueExplain",
  cut: "zaicode.settings.soundOverlap.cutExplain",
};

/**
 * How ZAICODE's sounds meet (operator request): mix up to N at once, queue
 * with up to N waiting, or cut. Rendered as rows of the Sounds grid
 * (label | control | value).
 */
export function ZaicodeSoundOverlapSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const overlaps = OVERLAPS.map((o) => ({ value: o.value, label: fmt(o.labelId), hint: fmt(o.hintId) }));
  const settings = useZaicodeSoundSettings();
  const { overlap, overlapLimit } = settings;
  return (
    <>
      <span className="text-foreground-subtle">{fmt("zaicode.settings.soundOverlap.whenMeet")}</span>
      <div data-zaicode-sound-overlap={overlap}>
        <ZaicodePrefSegment
          label=""
          value={overlap}
          options={overlaps}
          onChange={(next) => setZaicodeSoundSettings({ overlap: next, ...(next === "mix" ? { interfaceOneAtATime: false } : {}) })}
        />
      </div>
      <span />
      {overlap === "cut" ? null : (
        <>
          <span className="text-foreground-subtle">{overlap === "mix" ? fmt("zaicode.settings.soundOverlap.atMostAtOnce") : fmt("zaicode.settings.soundOverlap.atMostWaiting")}</span>
          <input
            type="range"
            min={ZAICODE_SOUND_LIMIT_MIN}
            max={ZAICODE_SOUND_LIMIT_MAX}
            value={overlapLimit}
            aria-label={overlap === "mix" ? fmt("zaicode.settings.soundOverlap.soundsAtOnce") : fmt("zaicode.settings.soundOverlap.soundsWaiting")}
            onChange={(event) => setZaicodeSoundSettings({ overlapLimit: Number(event.target.value) })}
          />
          <span className="w-10 text-right tabular-nums text-foreground">{overlapLimit}</span>
        </>
      )}
      {overlap === "mix" ? (
        <>
          <span
            className="text-foreground-subtle"
            title={fmt("zaicode.settings.soundOverlap.interfaceTitle")}
          >
            {fmt("zaicode.settings.soundOverlap.interfaceOne")}
          </span>
          <Switch
            checked={settings.interfaceOneAtATime}
            onCheckedChange={(interfaceOneAtATime) => setZaicodeSoundSettings({ interfaceOneAtATime })}
          />
          <span />
        </>
      ) : null}
      <span className="col-span-3 text-foreground-subtlest">
        {fmt(EXPLAIN_ID[overlap], { limit: overlapLimit })}{fmt("zaicode.settings.soundOverlap.explainSuffix")}
      </span>
    </>
  );
}
