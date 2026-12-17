import { useEffect, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import {
  ZAICODE_TERMINUS_SIZES,
  ZAICODE_WORKERS_PANEL_MIN,
  ZAICODE_WORKERS_PANEL_MIN_WIDTH,
  useZaicodeWorkerPrefs,
  zaicodeWorkerFontFamily,
  type ZaicodeWorkersTrayAnchor,
} from "@/zaicode/zaicodeWorkerPrefs.js";
import { openZaicodeWorkersPanel, useZaicodeWorkers } from "@/zaicode/zaicodeWorkers.js";
import { ZaicodeDispatchSettings } from "./ZaicodeDispatchSettings.js";
import { useZaicodeUiPrefs } from "@/zaicode/zaicodeUiPrefs.js";
import { ZaicodeFallbackSettings } from "./ZaicodeFallbackSettings.js";
import { ZaicodeRetrySettings } from "./ZaicodeRetrySettings.js";

/**
 * Settings -> Workers: where subscription CLI workers open and how their
 * panel, windows, chips and terminal face behave. Also the integrated
 * terminal font (it used to sit alone in General).
 */

const ANCHORS: readonly { value: ZaicodeWorkersTrayAnchor; labelId: string }[] = [
  { value: "left", labelId: "zaicode.workers.anchor.left" },
  { value: "bottom-left", labelId: "zaicode.workers.anchor.bottomLeft" },
  { value: "bottom-center", labelId: "zaicode.workers.anchor.bottomCenter" },
  { value: "bottom-right", labelId: "zaicode.workers.anchor.bottomRight" },
  { value: "right", labelId: "zaicode.workers.anchor.right" },
];

function AnchorPicker({ value, onChange }: { value: ZaicodeWorkersTrayAnchor; onChange: (value: ZaicodeWorkersTrayAnchor) => void }) {
  const { intl } = useZCodeIntl();
  // A small screen sketch: click where the chips should stack.
  const spot: Record<ZaicodeWorkersTrayAnchor, string> = {
    left: "left-0.5 top-1/2 -translate-y-1/2 h-6 w-1.5",
    "bottom-left": "bottom-0.5 left-1 h-1.5 w-6",
    "bottom-center": "bottom-0.5 left-1/2 -translate-x-1/2 h-1.5 w-6",
    "bottom-right": "bottom-0.5 right-1 h-1.5 w-6",
    right: "right-0.5 top-1/2 -translate-y-1/2 h-6 w-1.5",
  };
  return (
    <div className="flex items-center gap-2">
      <div className="relative h-16 w-28 border border-border bg-background" role="radiogroup" aria-label={intl.formatMessage({ id: "zaicode.workers.anchorWhere" })}>
        {ANCHORS.map((anchor) => (
          <button
            key={anchor.value}
            type="button"
            role="radio"
            aria-checked={value === anchor.value}
            title={intl.formatMessage({ id: anchor.labelId })}
            className={cn(
              "absolute border",
              spot[anchor.value],
              value === anchor.value
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-[var(--zaicode-highlight,var(--color-border-hover))]"
                : "border-border bg-card hover:bg-hover",
            )}
            onClick={() => onChange(anchor.value)}
          />
        ))}
      </div>
      <span className="text-foreground">{intl.formatMessage({ id: ANCHORS.find((anchor) => anchor.value === value)?.labelId ?? value })}</span>
    </div>
  );
}

function TerminalFontSetting() {
  const { intl } = useZCodeIntl();
  const services = useServices();
  const [saved, setSaved] = useState("");
  const [draft, setDraft] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    void services.settingService
      .get()
      .then((settings) => {
        setSaved(settings.terminalFontFamily ?? "");
        setDraft(settings.terminalFontFamily ?? "");
      })
      .catch(() => undefined);
  }, [services.settingService]);
  const dirty = draft.trim() !== saved;
  const save = () =>
    void services.settingService
      .update({ terminalFontFamily: draft.trim() })
      .then(() => {
        setSaved(draft.trim());
        setMessage(intl.formatMessage({ id: "zaicode.workers.savedNewTerminals" }));
      })
      .catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)));
  return (
    <div className="flex flex-col gap-1">
      <span className="text-foreground-subtle">
        {intl.formatMessage({ id: "zaicode.workers.termFontHint" })}
      </span>
      <div className="flex items-center gap-2">
        <input
          className="min-w-0 flex-1 border border-border bg-background px-1 py-0.5 font-mono text-foreground"
          value={draft}
          placeholder={intl.formatMessage({ id: "zaicode.workers.termFontPlaceholder" })}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && dirty) save();
          }}
        />
        <Button size="sm" variant="outline" disabled={!dirty} onClick={save}>
          {intl.formatMessage({ id: "zaicode.action.save" })}
        </Button>
      </div>
      {message ? <span className="text-foreground-subtlest">{message}</span> : null}
    </div>
  );
}

/** SRC-044: what happens after ZAICODE died (crash, kill, power) and starts again. */
function CrashSettings() {
  const { intl } = useZCodeIntl();
  const resumeAfterCrash = useZaicodeUiPrefs((state) => state.resumeAfterCrash);
  const resumeAfterCrashHours = useZaicodeUiPrefs((state) => state.resumeAfterCrashHours);
  const relaunchWorkersAfterCrash = useZaicodeUiPrefs((state) => state.relaunchWorkersAfterCrash);
  const update = useZaicodeUiPrefs((state) => state.update);
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4" data-zaicode-crash-settings>
      <h2 className="text-ui-lg text-foreground">{intl.formatMessage({ id: "zaicode.workers.crashTitle" })}</h2>
      <p className="max-w-[580px] text-foreground-subtle">
        {intl.formatMessage({ id: "zaicode.workers.crashHint" })}
      </p>
      <ZaicodePrefCheck
        checked={resumeAfterCrash}
        onChange={(value) => update({ resumeAfterCrash: value })}
        label={intl.formatMessage({ id: "zaicode.workers.crashResume" })}
        hint={intl.formatMessage({ id: "zaicode.workers.crashResumeHint" })}
      />
      <p className="max-w-[580px] text-foreground-subtlest">
        {intl.formatMessage({ id: "zaicode.workers.crashPerSession" })}
      </p>
      <ZaicodePrefStepper
        label={intl.formatMessage({ id: "zaicode.workers.onlyWithin" })}
        value={resumeAfterCrashHours}
        min={1}
        max={168}
        suffix=" h"
        disabled={!resumeAfterCrash}
        onChange={(value) => update({ resumeAfterCrashHours: value })}
      />
      <ZaicodePrefCheck
        checked={relaunchWorkersAfterCrash}
        onChange={(value) => update({ relaunchWorkersAfterCrash: value })}
        label={intl.formatMessage({ id: "zaicode.workers.crashRelaunch" })}
        hint={intl.formatMessage({ id: "zaicode.workers.crashRelaunchHint" })}
      />
    </section>
  );
}

/** SRC-046: what the watcher does with the CLI's own questions and limit messages. */
function WatchSettings() {
  const { intl } = useZCodeIntl();
  const prefs = useZaicodeWorkerPrefs();
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4" data-zaicode-worker-watch-settings>
      <h2 className="text-ui-lg text-foreground">{intl.formatMessage({ id: "zaicode.workers.watchTitle" })}</h2>
      <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "zaicode.workers.watchHint" })}</p>
      <ZaicodePrefSegment
        label={intl.formatMessage({ id: "zaicode.workers.onLimit" })}
        value={prefs.onLimit}
        options={[
          { value: "keep", label: intl.formatMessage({ id: "zaicode.workers.onLimit.keep" }), hint: intl.formatMessage({ id: "zaicode.workers.onLimit.keepHint" }) },
          { value: "close", label: intl.formatMessage({ id: "zaicode.workers.onLimit.close" }), hint: intl.formatMessage({ id: "zaicode.workers.onLimit.closeHint" }) },
          { value: "closeAndResume", label: intl.formatMessage({ id: "zaicode.workers.onLimit.closeAndResume" }), hint: intl.formatMessage({ id: "zaicode.workers.onLimit.closeAndResumeHint" }) },
        ]}
        onChange={(onLimit) => prefs.update({ onLimit })}
      />
    </section>
  );
}

export function ZaicodeWorkersSettings() {
  const { intl } = useZCodeIntl();
  const prefs = useZaicodeWorkerPrefs();
  const workers = useZaicodeWorkers();
  const family = zaicodeWorkerFontFamily(prefs);
  const crisp = (ZAICODE_TERMINUS_SIZES as readonly number[]).includes(prefs.fontSize);
  const stepSize = (direction: 1 | -1) => {
    if (prefs.font !== "terminus") return prefs.fontSize + direction;
    const sizes = ZAICODE_TERMINUS_SIZES as readonly number[];
    const index = sizes.findIndex((size) => size >= prefs.fontSize);
    const next = sizes[Math.max(0, Math.min(sizes.length - 1, (index < 0 ? sizes.length - 1 : index) + direction))];
    return next ?? prefs.fontSize;
  };
  return (
    <div className="flex flex-col gap-4 text-ui-xs" data-zaicode-workers-settings>
      <section className="flex flex-col gap-2 border border-border bg-card p-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-ui-lg text-foreground">{intl.formatMessage({ id: "zaicode.workers.title" })}</h2>
            <p className="mt-1 max-w-[580px] text-foreground-subtle">
              {intl.formatMessage({ id: "zaicode.workers.intro" })}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => openZaicodeWorkersPanel()}>
            {intl.formatMessage({ id: "zaicode.workers.showPanel" }, { count: workers.workers.length })}
          </Button>
        </div>
        <ZaicodePrefSegment
          label={intl.formatMessage({ id: "zaicode.workers.newWorkerOpens" })}
          value={prefs.defaultPlacement}
          options={[
            { value: "panel", label: intl.formatMessage({ id: "zaicode.workers.placement.panel" }), hint: intl.formatMessage({ id: "zaicode.workers.placement.panelHint" }) },
            { value: "window", label: intl.formatMessage({ id: "zaicode.workers.placement.window" }), hint: intl.formatMessage({ id: "zaicode.workers.placement.windowHint" }) },
          ]}
          onChange={(defaultPlacement) => prefs.update({ defaultPlacement })}
        />
        <ZaicodePrefCheck
          checked={prefs.openPanelOnLaunch}
          onChange={(openPanelOnLaunch) => prefs.update({ openPanelOnLaunch })}
          label={intl.formatMessage({ id: "zaicode.workers.openPanelOnLaunch" })}
        />
        <ZaicodePrefCheck
          checked={prefs.sidebarList}
          onChange={(sidebarList) => prefs.update({ sidebarList })}
          label={intl.formatMessage({ id: "zaicode.workers.sidebarList" })}
          hint={intl.formatMessage({ id: "zaicode.workers.sidebarListHint" })}
        />
        <ZaicodePrefCheck
          checked={prefs.confirmClose}
          onChange={(confirmClose) => prefs.update({ confirmClose })}
          label={intl.formatMessage({ id: "zaicode.workers.confirmClose" })}
        />
      </section>

      <section className="flex flex-col gap-2 border border-border bg-card p-4">
        <h2 className="text-ui-lg text-foreground">{intl.formatMessage({ id: "zaicode.workers.panelTitle" })}</h2>
        <ZaicodePrefSegment
          label={intl.formatMessage({ id: "zaicode.workers.layout" })}
          value={prefs.panelLayout}
          options={[
            { value: "split", label: intl.formatMessage({ id: "zaicode.workers.layout.split" }), hint: intl.formatMessage({ id: "zaicode.workers.layout.splitHint" }) },
            { value: "tabs", label: intl.formatMessage({ id: "zaicode.workers.layout.tabs" }) },
          ]}
          onChange={(panelLayout) => prefs.update({ panelLayout })}
        />
        <ZaicodePrefSegment
          label={intl.formatMessage({ id: "zaicode.workers.splitLabel" })}
          value={prefs.splitDirection}
          disabled={prefs.panelLayout !== "split"}
          options={[
            { value: "row", label: intl.formatMessage({ id: "zaicode.workers.split.row" }) },
            { value: "column", label: intl.formatMessage({ id: "zaicode.workers.split.column" }) },
            { value: "grid", label: intl.formatMessage({ id: "zaicode.workers.split.grid" }) },
          ]}
          onChange={(splitDirection) => prefs.update({ splitDirection })}
        />
        <ZaicodePrefSegment
          label={intl.formatMessage({ id: "zaicode.workers.dockedAt" })}
          value={prefs.panelDock}
          options={[
            { value: "bottom", label: intl.formatMessage({ id: "zaicode.workers.dock.bottom" }) },
            { value: "right", label: intl.formatMessage({ id: "zaicode.workers.dock.right" }) },
            { value: "left", label: intl.formatMessage({ id: "zaicode.workers.dock.left" }) },
            { value: "top", label: intl.formatMessage({ id: "zaicode.workers.dock.top" }) },
          ]}
          onChange={(panelDock) => prefs.update({ panelDock })}
        />
        <ZaicodePrefStepper
          label={intl.formatMessage({ id: "zaicode.workers.panelWidth" })}
          value={prefs.panelWidth}
          min={ZAICODE_WORKERS_PANEL_MIN_WIDTH}
          max={2000}
          step={20}
          suffix=" px"
          disabled={prefs.panelDock !== "left" && prefs.panelDock !== "right"}
          onChange={(panelWidth) => prefs.update({ panelWidth })}
        />
        <ZaicodePrefStepper
          label={intl.formatMessage({ id: "zaicode.workers.panelHeight" })}
          value={prefs.panelHeight}
          min={ZAICODE_WORKERS_PANEL_MIN}
          max={1200}
          step={20}
          suffix=" px"
          onChange={(panelHeight) => prefs.update({ panelHeight })}
        />
        <span className="text-foreground-subtlest">
          {intl.formatMessage({ id: "zaicode.workers.panelResizeHint" })}
        </span>
      </section>

      <section className="flex flex-col gap-2 border border-border bg-card p-4">
        <h2 className="text-ui-lg text-foreground">{intl.formatMessage({ id: "zaicode.workers.windowsTitle" })}</h2>
        <ZaicodePrefCheck
          checked={prefs.snapWindows}
          onChange={(snapWindows) => prefs.update({ snapWindows })}
          label={intl.formatMessage({ id: "zaicode.workers.snapWindows" })}
          hint={intl.formatMessage({ id: "zaicode.workers.snapWindowsHint" })}
        />
        <ZaicodePrefStepper
          label={intl.formatMessage({ id: "zaicode.workers.snapDistance" })}
          value={prefs.snapDistance}
          min={4}
          max={48}
          step={2}
          suffix=" px"
          disabled={!prefs.snapWindows}
          onChange={(snapDistance) => prefs.update({ snapDistance })}
        />
        <div className="flex flex-col gap-1">
          <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.workers.minimizedHint" })}</span>
          <AnchorPicker value={prefs.trayAnchor} onChange={(trayAnchor) => prefs.update({ trayAnchor })} />
        </div>
        <ZaicodePrefCheck
          checked={prefs.trayShowsHiddenPanel}
          onChange={(trayShowsHiddenPanel) => prefs.update({ trayShowsHiddenPanel })}
          label={intl.formatMessage({ id: "zaicode.workers.hiddenPanelChips" })}
        />
      </section>

      <section className="flex flex-col gap-2 border border-border bg-card p-4">
        <h2 className="text-ui-lg text-foreground">{intl.formatMessage({ id: "zaicode.workers.faceTitle" })}</h2>
        <ZaicodePrefSegment
          label={intl.formatMessage({ id: "zaicode.workers.useFont" })}
          value={prefs.font}
          options={[
            { value: "terminus", label: intl.formatMessage({ id: "zaicode.workers.font.terminus" }), hint: intl.formatMessage({ id: "zaicode.workers.font.terminusHint" }) },
            { value: "profile", label: intl.formatMessage({ id: "zaicode.workers.font.profile" }) },
            { value: "custom", label: intl.formatMessage({ id: "zaicode.workers.font.custom" }) },
          ]}
          onChange={(font) =>
            prefs.update({
              font,
              ...(font === "terminus" && !crisp ? { fontSize: 14 } : {}),
            })
          }
        />
        {prefs.font === "custom" ? (
          <input
            className="border border-border bg-background px-1 py-0.5 font-mono text-foreground"
            value={prefs.customFont}
            placeholder={intl.formatMessage({ id: "zaicode.workers.customFontPlaceholder" })}
            onChange={(event) => prefs.update({ customFont: event.target.value })}
          />
        ) : null}
        <ZaicodePrefStepper
          label={prefs.font === "terminus" ? intl.formatMessage({ id: "zaicode.workers.fontSizeTerminus" }) : intl.formatMessage({ id: "zaicode.workers.fontSize" })}
          value={prefs.fontSize}
          min={8}
          max={40}
          suffix=" px"
          disabled={prefs.font === "profile"}
          onChange={(value) => prefs.update({ fontSize: stepSize(value > prefs.fontSize ? 1 : -1) })}
        />
        <div
          className="border border-border bg-background px-2 py-1 text-foreground"
          style={family ? { fontFamily: family, fontSize: prefs.fontSize, lineHeight: 1.15 } : undefined}
        >
          PS C:\project&gt; claude --dangerously-skip-permissions &quot;cc&quot;
          <br />● Bash(saipen brief) — 0O Il1 |{"{}"} ~ ✓
        </div>
        <TerminalFontSetting />
      </section>
      <WatchSettings />
      <CrashSettings />
      <ZaicodeRetrySettings />
      <ZaicodeFallbackSettings />
      <ZaicodeDispatchSettings />
    </div>
  );
}
