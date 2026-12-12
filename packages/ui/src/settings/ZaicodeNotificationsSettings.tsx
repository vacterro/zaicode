import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Switch } from "@/components/ui/switch.js";
import {
  markZaicodeFresh,
  notifyZaicode,
  resetZaicodeNotifySettings,
  setZaicodeNotifyScenario,
  setZaicodeNotifySettings,
  showZaicodeSystemNotification,
  useZaicodeNotifySettings,
  ZAICODE_NOTIFY_SCENARIOS,
  type ZaicodeGlowRules,
  type ZaicodeNotifyDelivery,
  type ZaicodeNotifyPosition,
  type ZaicodeNotifySettings,
} from "@/zaicode/zaicodeNotifications.js";
import { openZaicodeSettings } from "@/zaicode/zaicodeActions.js";
import { ZaicodeTimeField } from "@/zaicode/ZaicodeTimeFields.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { zaicodeActiveText } from "@/i18n/activeText.js";

/**
 * Notification scenarios: for every kind of moment, whether a card shows, for
 * how long, whether Windows gets a notification too, and whether the thing
 * that changed glows afterwards (which subscription refilled, which window).
 */

const POSITIONS: readonly { value: ZaicodeNotifyPosition; labelId: string }[] = [
  { value: "bottom-right", labelId: "zaicode.settings.notifications.cornerBottomRight" },
  { value: "top-right", labelId: "zaicode.settings.notifications.cornerTopRight" },
  { value: "bottom-left", labelId: "zaicode.settings.notifications.cornerBottomLeft" },
  { value: "top-center", labelId: "zaicode.settings.notifications.cornerTopCenter" },
];

const DELIVERIES: readonly { value: ZaicodeNotifyDelivery; labelId: string; hintId: string }[] = [
  { value: "custom", labelId: "zaicode.settings.notifications.deliverPerMoment", hintId: "zaicode.settings.notifications.deliverPerMomentHint" },
  { value: "in-app", labelId: "zaicode.settings.notifications.deliverCards", hintId: "zaicode.settings.notifications.deliverCardsHint" },
  { value: "windows", labelId: "zaicode.settings.notifications.windowsGroup", hintId: "zaicode.settings.notifications.deliverWindowsHint" },
  { value: "both", labelId: "zaicode.settings.notifications.deliverBoth", hintId: "zaicode.settings.notifications.deliverBothHint" },
];

const GLOW_RULES: readonly { key: keyof ZaicodeGlowRules; labelId: string; hintId: string }[] = [
  { key: "timed", labelId: "zaicode.settings.notifications.endsAfterMinutes", hintId: "zaicode.settings.notifications.endsAfterHint" },
  { key: "hover", labelId: "zaicode.settings.notifications.endsPointer", hintId: "zaicode.settings.notifications.endsPointerHint" },
  { key: "click", labelId: "zaicode.settings.notifications.endsClick", hintId: "zaicode.settings.notifications.endsClickHint" },
  { key: "use", labelId: "zaicode.settings.notifications.endsQuota", hintId: "zaicode.settings.notifications.endsQuotaHint" },
];

const inputClass = "w-14 border border-border bg-background px-1 py-px text-right tabular-nums text-foreground";

function sample(id: string) {
  if (id === "limits.refill" || id === "limits.low") {
    // A real account key is unknown here: glow the whole meter demo key so the colour can be judged.
    markZaicodeFresh(["demo"], 1, "test");
  }
  notifyZaicode(id, {
    title: zaicodeActiveText(ZAICODE_NOTIFY_SCENARIOS.find((scenario) => scenario.id === id)?.labelId ?? id),
    body: zaicodeActiveText("zaicode.settings.notifications.previewMoment"),
    status: zaicodeActiveText("zaicode.notificationsSettings.test"),
    key: `test:${id}`,
  });
}

export function ZaicodeNotificationsSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const settings = useZaicodeNotifySettings();
  const groups = [...new Set(ZAICODE_NOTIFY_SCENARIOS.map((scenario) => scenario.group))];
  return (
    <div className="flex flex-col gap-3 text-ui-xs" data-zaicode-notifications-settings>
      <section className="border border-border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.notifications.title")}</h2>
            <p className="text-foreground-subtle">
              {fmt("zaicode.settings.notifications.intro", { sounds: fmt("zaicode.settings.notifications.soundsWord") })}
            </p>
          </div>
          <label className="flex items-center gap-2 text-foreground">
            {fmt("zaicode.settings.notifications.cardsOn")}
            <Switch checked={settings.enabled} onCheckedChange={(enabled) => setZaicodeNotifySettings({ enabled })} />
          </label>
        </div>
        <div className="mt-2 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5">
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.whereCards")}</span>
          <div className="flex flex-wrap gap-px">
            {POSITIONS.map((position) => (
              <button
                key={position.value}
                type="button"
                className={cn(
                  "border px-1.5 leading-4",
                  settings.position === position.value
                    ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                    : "border-border text-foreground-subtle hover:bg-hover",
                )}
                onClick={() => setZaicodeNotifySettings({ position: position.value })}
              >
                {fmt(position.labelId)}
              </button>
            ))}
          </div>
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.cardsAtOnce")}</span>
          <input type="number" min={1} max={10} className={inputClass} value={settings.maxVisible} onChange={(event) => setZaicodeNotifySettings({ maxVisible: Number(event.target.value) || 1 })} />
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.quietHours")}</span>
          <div className="flex flex-wrap items-center gap-2">
            <Switch checked={settings.quietEnabled} onCheckedChange={(quietEnabled) => setZaicodeNotifySettings({ quietEnabled })} />
            <ZaicodeTimeField minute={settings.quietFrom} disabled={!settings.quietEnabled} ariaLabel={fmt("zaicode.settings.notifications.quietFrom")} onChange={(quietFrom) => setZaicodeNotifySettings({ quietFrom })} />
            <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.toWord")}</span>
            <ZaicodeTimeField minute={settings.quietTo} disabled={!settings.quietEnabled} ariaLabel={fmt("zaicode.settings.notifications.quietUntil")} onChange={(quietTo) => setZaicodeNotifySettings({ quietTo })} />
            <label className="flex items-center gap-1.5 text-foreground cursor-pointer select-none">
              <Checkbox disabled={!settings.quietEnabled} checked={settings.quietSounds} onCheckedChange={(val) => setZaicodeNotifySettings({ quietSounds: Boolean(val) })} />
              {fmt("zaicode.settings.notifications.alsoMuteSounds")}
            </label>
          </div>
        </div>
        <div className="mt-2 grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1.5 border-t border-border/60 pt-2">
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.deliverTo")}</span>
          <div className="flex flex-wrap gap-px" role="radiogroup" aria-label={fmt("zaicode.settings.notifications.deliverToLabel")}>
            {DELIVERIES.map((delivery) => (
              <button
                key={delivery.value}
                type="button"
                role="radio"
                aria-checked={settings.delivery === delivery.value}
                title={fmt(delivery.hintId)}
                className={cn(
                  "border px-1.5 leading-4",
                  settings.delivery === delivery.value
                    ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                    : "border-border text-foreground-subtle hover:bg-hover",
                )}
                onClick={() => setZaicodeNotifySettings({ delivery: delivery.value })}
              >
                {fmt(delivery.labelId)}
              </button>
            ))}
          </div>
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.windowsGroup")}</span>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-foreground cursor-pointer select-none" title={fmt("zaicode.settings.notifications.windowsOffHint")}>
              <Checkbox
                disabled={settings.delivery === "windows" || settings.delivery === "in-app"}
                checked={settings.delivery === "windows" || settings.systemWhenFocused}
                onCheckedChange={(val) => setZaicodeNotifySettings({ systemWhenFocused: Boolean(val) })}
              />
              {fmt("zaicode.settings.notifications.alsoFront")}
            </label>
            <button
              type="button"
              className="border border-border px-1.5 text-foreground-subtle hover:bg-hover"
              onClick={() => showZaicodeSystemNotification("ZAICODE", fmt("zaicode.settings.notifications.windowsPreview"), true)}
            >
              {fmt("zaicode.settings.notifications.testWindows")}
            </button>
            <button
              type="button"
              className="border border-border px-1.5 text-foreground-subtle hover:bg-hover"
              onClick={() =>
                notifyZaicode("agent.question", { title: "ZAICODE", body: fmt("zaicode.settings.notifications.cardPreview"), status: fmt("zaicode.notificationsSettings.test"), key: "test:card", seconds: 6 })
              }
            >
              {fmt("zaicode.settings.notifications.testCard")}
            </button>
          </div>
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.glowEnds")}</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-zaicode-glow-rules>
            {GLOW_RULES.map((rule) => (
              <label key={rule.key} className="flex items-center gap-1.5 text-foreground cursor-pointer select-none" title={fmt(rule.hintId)}>
                <Checkbox checked={settings.glow[rule.key]} onCheckedChange={(val) => setZaicodeNotifySettings({ glow: { ...settings.glow, [rule.key]: Boolean(val) } })} />
                {fmt(rule.labelId)}
              </label>
            ))}
          </div>
          <span className="text-foreground-subtle">{fmt("zaicode.settings.notifications.glowLook")}</span>
          <label className="flex items-center gap-1.5 text-foreground cursor-pointer select-none" title={fmt("zaicode.settings.notifications.glowFadeHint")}>
            <Checkbox checked={settings.glow.fade} onCheckedChange={(val) => setZaicodeNotifySettings({ glow: { ...settings.glow, fade: Boolean(val) } })} />
            {fmt("zaicode.settings.notifications.fadeOut")}
          </label>
        </div>
        <div className="mt-2 flex gap-2">
          <button type="button" className="border border-border px-2 text-foreground-subtle hover:bg-hover" onClick={resetZaicodeNotifySettings}>
            {fmt("zaicode.settings.notifications.resetDefaults")}
          </button>
        </div>
      </section>
      <section className="border border-border bg-card p-3">
        <div className="grid grid-cols-[minmax(150px,1fr)_40px_52px_64px_40px_64px_40px] items-center gap-x-2 gap-y-1">
          <span className="text-foreground-subtlest">{fmt("zaicode.settings.notifications.colMoment")}</span>
          <span className="text-center text-foreground-subtlest" title={fmt("zaicode.settings.notifications.colCardHint")}>{fmt("zaicode.settings.notifications.colCard")}</span>
          <span className="text-center text-foreground-subtlest" title={fmt("zaicode.settings.notifications.colWindowsHint")}>{fmt("zaicode.settings.notifications.colWindows")}</span>
          <span className="text-center text-foreground-subtlest" title={fmt("zaicode.settings.notifications.colSecondsHint")}>{fmt("zaicode.settings.notifications.colSeconds")}</span>
          <span className="text-center text-foreground-subtlest" title={fmt("zaicode.settings.notifications.colGlowHint")}>{fmt("zaicode.settings.notifications.colGlow")}</span>
          <span className="text-center text-foreground-subtlest" title={fmt("zaicode.settings.notifications.colGlowMinHint")}>{fmt("zaicode.settings.notifications.colGlowMin")}</span>
          <span />
          {groups.map((group) => (
            <GroupRows key={group} group={group} settings={settings} />
          ))}
        </div>
        <p className="mt-2 text-foreground-subtlest">
          {fmt("zaicode.settings.notifications.glowNote")}
        </p>
      </section>
    </div>
  );

}

function GroupRows({ group, settings }: { group: string; settings: ZaicodeNotifySettings }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  return (
    <>
      <span className="col-span-7 mt-1 border-b border-border/60 text-foreground-subtle">{fmt(`zaicode.settings.notifyGroup.${group.toLowerCase()}`)}</span>
      {ZAICODE_NOTIFY_SCENARIOS.filter((scenario) => scenario.group === group).map((scenario) => {
        const row = settings.scenarios[scenario.id] ?? scenario.defaults;
        return (
          <div key={scenario.id} className="contents">
            {/* One line: the hint follows the label (full text in the tooltip) instead of doubling every row (SRC-087). */}
            <span className="flex min-w-0 items-baseline gap-2" title={fmt(scenario.hintId)}>
              <span className="shrink-0 text-foreground">{fmt(scenario.labelId)}</span>
              <span className="min-w-0 truncate text-[10px] text-foreground-subtlest">{fmt(scenario.hintId)}</span>
            </span>
            <Checkbox className="mx-auto" checked={row.toast} onCheckedChange={(val) => setZaicodeNotifyScenario(scenario.id, { toast: Boolean(val) })} />
            <Checkbox className="mx-auto" checked={row.system} onCheckedChange={(val) => setZaicodeNotifyScenario(scenario.id, { system: Boolean(val) })} />
            <input type="number" min={0} max={600} className={cn(inputClass, "mx-auto")} value={row.seconds} disabled={!row.toast} onChange={(event) => setZaicodeNotifyScenario(scenario.id, { seconds: Number(event.target.value) || 0 })} />
            {scenario.canHighlight ? (
              <>
                <Checkbox className="mx-auto" checked={row.highlight} onCheckedChange={(val) => setZaicodeNotifyScenario(scenario.id, { highlight: Boolean(val) })} />
                <input type="number" min={0} max={240} className={cn(inputClass, "mx-auto")} value={row.highlightMinutes} disabled={!row.highlight} onChange={(event) => setZaicodeNotifyScenario(scenario.id, { highlightMinutes: Number(event.target.value) || 0 })} />
              </>
            ) : (
              <>
                <span />
                <span />
              </>
            )}
            <button type="button" className="border border-border px-1 text-foreground-subtle hover:bg-hover" onClick={() => sample(scenario.id)}>
              {fmt("zaicode.settings.notifications.testButton")}
            </button>
          </div>
        );
      })}
    </>
  );
}
