import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { readZaicodeEngine, useZaicodeEngines, visibleZaicodeAccounts, zaicodeRemainingColor } from "./zaicodeEngines.js";
import {
  ZAICODE_METER_TINT_MAX,
  isZaicodeEngineShown,
  orderZaicodeAccounts,
  setZaicodeLimitMeterStyle,
  useZaicodeLimitMeterStyle,
  useZaicodeMeterPrefs,
  zaicodeAvailabilityTint,
} from "./zaicodeMeterPrefs.js";
import { ZaicodePrefCheck, ZaicodePrefHeading, ZaicodePrefSegment, ZaicodePrefStepper } from "./ZaicodePrefControls.js";
import { zaicodeVendorColor } from "./ZaicodeLimitViews.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * FastPrompter's "Gauges & accounts" for ZAICODE: what the AI limit meters
 * show and how. The same panel sits in Settings -> Engines & limits and on a
 * right-click of the title bar meter, so a change is one click from where it
 * is seen.
 */
export function ZaicodeMeterSettingsPanel() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeMeterPrefs();
  const style = useZaicodeLimitMeterStyle();
  const engines = useZaicodeEngines();
  const now = Date.now();
  const accounts = orderZaicodeAccounts(visibleZaicodeAccounts(engines), prefs.accountOrder ?? []);
  const moveAccount = (accountId: string, delta: -1 | 1) => {
    const ids = accounts.map((account) => account.id);
    const at = ids.indexOf(accountId);
    const to = at + delta;
    if (at < 0 || to < 0 || to >= ids.length) return;
    const next = [...ids];
    [next[at], next[to]] = [next[to]!, next[at]!];
    prefs.update({ accountOrder: next });
  };
  const shownOnMeter = accounts.filter((account) =>
    isZaicodeEngineShown(account, engines.limits[account.id], prefs, "meter", now),
  ).length;

  return (
    <div className="flex flex-col gap-1.5 text-ui-xs" data-zaicode-meter-settings>
      <ZaicodePrefSegment
        label={fmt("zaicode.meter.titleBarMeter")}
        value={style}
        options={[
          { value: "stacked", label: fmt("zaicode.meter.styleStacked"), hint: fmt("zaicode.meter.styleStackedHint") },
          { value: "bars", label: fmt("zaicode.meter.styleBars"), hint: fmt("zaicode.meter.styleBarsHint") },
          { value: "dots", label: fmt("zaicode.meter.styleDots"), hint: fmt("zaicode.meter.styleDotsHint") },
        ]}
        onChange={setZaicodeLimitMeterStyle}
      />
      <ZaicodePrefSegment
        label={fmt("zaicode.meter.barsShow")}
        value={prefs.fill}
        options={[
          { value: "remaining", label: fmt("zaicode.meter.quotaLeft"), hint: fmt("zaicode.meter.quotaLeftHint") },
          { value: "used", label: fmt("zaicode.meter.quotaUsed"), hint: fmt("zaicode.meter.quotaUsedHint") },
        ]}
        onChange={(fill) => prefs.update({ fill })}
      />
      <ZaicodePrefHeading>{fmt("zaicode.meter.whichEnginesShow")}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.hideZeroUsage}
        onChange={(hideZeroUsage) => prefs.update({ hideZeroUsage })}
        label={fmt("zaicode.meter.hideSpent")}
        hint={fmt("zaicode.meter.hideSpentHint")}
      />
      <ZaicodePrefCheck
        checked={prefs.onlyUsable5h}
        onChange={(onlyUsable5h) => prefs.update({ onlyUsable5h })}
        label={fmt("zaicode.meter.onlyUsableNow")}
        hint={fmt("zaicode.meter.onlyUsableNowHint")}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pl-5 text-foreground-subtle">
        <span>{fmt("zaicode.meter.rulesApplyTo")}</span>
        <label className="flex items-center gap-1 cursor-pointer select-none">
          <Checkbox checked={prefs.filterMeter} onCheckedChange={(val) => prefs.update({ filterMeter: Boolean(val) })} />
          {fmt("zaicode.meter.titleBarMeterShort")}
        </label>
        <label className="flex items-center gap-1 cursor-pointer select-none">
          <Checkbox checked={prefs.filterTiles} onCheckedChange={(val) => prefs.update({ filterTiles: Boolean(val) })} />
          {fmt("zaicode.meter.sidebarTilesShort")}
        </label>
      </div>
      {accounts.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground-subtle">
            {fmt("zaicode.meter.onMeterLine", { shown: shownOnMeter, total: accounts.length })}
          </span>
          <div className="flex flex-wrap gap-px">
            {accounts.map((account, index) => {
              const hidden = prefs.meterHidden.includes(account.id);
              const filteredOut =
                !hidden && !isZaicodeEngineShown(account, engines.limits[account.id], prefs, "meter", now);
              return (
                <span key={account.id} className="flex items-start">
                  <button
                    type="button"
                  aria-pressed={!hidden}
                  title={
                    hidden
                      ? fmt("zaicode.meter.hiddenTitle", { label: account.label })
                      : filteredOut
                        ? fmt("zaicode.meter.filteredTitle", { label: account.label })
                        : fmt("zaicode.meter.onMeterTitle", { label: account.label })
                  }
                  className={cn(
                    "min-w-[30px] border px-1 font-semibold",
                    hidden ? "border-dashed border-border text-foreground-subtlest line-through" : "border-border hover:bg-hover",
                    filteredOut && "opacity-50",
                  )}
                  style={hidden ? undefined : { color: zaicodeVendorColor(account.vendor) }}
                  onClick={() => prefs.toggleMeterHidden(account.id)}
                >
                  {account.short}
                </button>
                <span className="flex flex-col" role="group" aria-label={fmt("zaicode.meter.orderGroupLabel", { label: account.label })}>
                  <button
                    type="button"
                    className="border border-border px-0.5 leading-none hover:bg-hover disabled:opacity-30"
                    disabled={index === 0}
                    title={fmt("zaicode.meter.moveUpTitle", { label: account.label })}
                    aria-label={fmt("zaicode.meter.moveUpTitle", { label: account.label })}
                    onClick={() => moveAccount(account.id, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="border border-border px-0.5 leading-none hover:bg-hover disabled:opacity-30"
                    disabled={index === accounts.length - 1}
                    title={fmt("zaicode.meter.moveDownTitle", { label: account.label })}
                    aria-label={fmt("zaicode.meter.moveDownTitle", { label: account.label })}
                    onClick={() => moveAccount(account.id, 1)}
                  >
                    ↓
                  </button>
                  </span>
                </span>
              );
            })}
          </div>
        </div>
      ) : null}
      <ZaicodePrefHeading>{fmt("zaicode.meter.lookHeading")}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.vendorTint}
        onChange={(vendorTint) => prefs.update({ vendorTint })}
        label={fmt("zaicode.meter.vendorTint")}
        hint={fmt("zaicode.meter.vendorTintHint")}
      />
      <ZaicodePrefCheck
        checked={prefs.showLabels}
        onChange={(showLabels) => prefs.update({ showLabels })}
        label={fmt("zaicode.meter.engineNames")}
        hint={fmt("zaicode.meter.engineNamesHint")}
      />
      <ZaicodePrefStepper
        label={fmt("zaicode.meter.availabilityTint")}
        value={prefs.availabilityTint}
        min={0}
        max={ZAICODE_METER_TINT_MAX}
        step={3}
        format={(value) => (value === 0 ? fmt("zaicode.meter.offWord") : `${value}%`)}
        onChange={(availabilityTint) => prefs.update({ availabilityTint })}
      />
      <div className="flex items-center gap-1 pl-1 text-foreground-subtlest">
        <span>{fmt("zaicode.meter.previewLabel")}</span>
        {[
          { label: "80%", remaining: 80 },
          { label: "35%", remaining: 35 },
          { label: "10%", remaining: 10 },
          { label: "0%", remaining: 0 },
        ].map((sample) => (
          <span
            key={sample.label}
            className="border border-border px-1 text-foreground"
            style={{ background: zaicodeAvailabilityTint(zaicodeRemainingColor(sample.remaining), prefs.availabilityTint) }}
          >
            {sample.label}
          </span>
        ))}
      </div>
      {accounts.length > 0 && prefs.filterTiles && (prefs.hideZeroUsage || prefs.onlyUsable5h) ? (
        <span className="text-foreground-subtlest">
          {fmt("zaicode.meter.hiddenTilesNote")}
          {accounts.some((account) => readZaicodeEngine(account, engines.limits[account.id], now).tone === "offline")
            ? fmt("zaicode.meter.signInTilesNote")
            : ""}
        </span>
      ) : null}
    </div>
  );
}
