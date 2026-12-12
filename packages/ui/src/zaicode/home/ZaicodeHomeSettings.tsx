import { useState } from "react";
import { ZAICODE_STREAK_MEASURES, type ZaicodeStreakMeasure } from "@zcode/shared";
import { useServices } from "@/hooks/useServices.js";
import { readRuntimeHealthSnapshotJson } from "@/lib/runtimeHealthSnapshot.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodePrefCheck, ZaicodePrefHeading, ZaicodePrefSegment } from "../ZaicodePrefControls.js";
import { refreshZaicodeHome } from "./zaicodeHomeFeed.js";
import { clearZaicodeHomeJournal } from "./zaicodeHomeJournal.js";
import {
  ZAICODE_HOME_PRESETS,
  useZaicodeHomePrefs,
  type ZaicodeHomeClockPrefs,
  type ZaicodeHomePreset,
  type ZaicodeStartupView,
} from "./zaicodeHomePrefs.js";

/**
 * Settings -> Layout & home -> SAIHOME (T-56): startup, layout, clock,
 * statistics, refresh and privacy in one place. The widgets themselves carry
 * no settings of their own (except the range / measure toggles that are part
 * of reading them).
 */

const MEASURE_LABEL_ID: Record<ZaicodeStreakMeasure, string> = {
  activity: "zaicode.home.settings.measure.activity",
  tokens: "zaicode.home.settings.measure.tokens",
  tasks: "zaicode.home.settings.measure.tasks",
  runs: "zaicode.home.settings.measure.runs",
  runtime: "zaicode.home.settings.measure.runtime",
};

export function ZaicodeHomeSettingsPanel() {
  const { intl } = useZCodeIntl();
  const prefs = useZaicodeHomePrefs();
  const { zaicodeStatsService } = useServices();
  const platform = usePlatform();
  const [privacy, setPrivacy] = useState<string>("");
  const [confirmClear, setConfirmClear] = useState(false);
  const clock = (key: keyof ZaicodeHomeClockPrefs, label: string, hint?: string) => (
    <ZaicodePrefCheck
      key={key}
      checked={Boolean(prefs.clock[key])}
      onChange={(value) => prefs.setClock({ [key]: value })}
      label={label}
      {...(hint ? { hint } : {})}
    />
  );
  const exportStats = async () => {
    if (!zaicodeStatsService) return setPrivacy(intl.formatMessage({ id: "zaicode.home.settings.privacyNoHost" }));
    const json = await zaicodeStatsService.exportEvents();
    if (platform.saveFile) {
      const bytes = new TextEncoder().encode(json);
      const result = await platform.saveFile({
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        // The operator's calendar day, not UTC's (T-133): just after midnight the file was named after yesterday.
        suggestedName: `zaicode-statistics-${new Date().toLocaleDateString("sv-SE")}.json`,
      });
      setPrivacy(result.canceled ? intl.formatMessage({ id: "zaicode.home.settings.exportCancelled" }) : result.success ? (result.path ? intl.formatMessage({ id: "zaicode.home.settings.exportedTo" }, { path: result.path }) : intl.formatMessage({ id: "zaicode.home.settings.exported" })) : intl.formatMessage({ id: "zaicode.home.settings.exportFailed" }, { error: result.error ?? intl.formatMessage({ id: "zaicode.home.settings.unknownError" }) }));
    } else {
      await navigator.clipboard.writeText(json);
      setPrivacy(intl.formatMessage({ id: "zaicode.home.settings.copiedClipboard" }));
    }
  };
  // T-164: the runtime-health snapshot is the artefact to attach to a "ZAICODE got slow"
  // report. It is assembled and redacted in one place, so this button only moves bytes.
  const exportHealth = async () => {
    const json = readRuntimeHealthSnapshotJson();
    if (platform.saveFile) {
      const bytes = new TextEncoder().encode(json);
      const result = await platform.saveFile({
        data: bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
        suggestedName: `zaicode-runtime-health-${new Date().toLocaleDateString("sv-SE")}.json`,
      });
      setPrivacy(
        result.canceled
          ? intl.formatMessage({ id: "zaicode.home.settings.exportCancelled" })
          : result.success
            ? result.path
              ? intl.formatMessage({ id: "zaicode.home.settings.exportedTo" }, { path: result.path })
              : intl.formatMessage({ id: "zaicode.home.settings.exported" })
            : intl.formatMessage({ id: "zaicode.home.settings.exportFailed" }, { error: result.error ?? intl.formatMessage({ id: "zaicode.home.settings.unknownError" }) }),
      );
    } else {
      await navigator.clipboard.writeText(json);
      setPrivacy(intl.formatMessage({ id: "zaicode.home.settings.copiedClipboard" }));
    }
  };
  return (    <div className="flex max-w-[520px] flex-col gap-1.5" data-zaicode-home-settings>
      <ZaicodePrefSegment<ZaicodeStartupView>
        label={intl.formatMessage({ id: "zaicode.home.settings.startupLabel" })}
        value={prefs.startup}
        onChange={(startup) => prefs.update({ startup })}
        options={[
          { value: "home", label: "SAIHOME", hint: intl.formatMessage({ id: "zaicode.home.settings.startupHomeHint" }) },
          { value: "last", label: intl.formatMessage({ id: "zaicode.home.settings.startupLastLabel" }), hint: intl.formatMessage({ id: "zaicode.home.settings.startupLastHint" }) },
          { value: "newTask", label: intl.formatMessage({ id: "zaicode.home.page.newTask" }), hint: intl.formatMessage({ id: "zaicode.home.settings.startupNewTaskHint" }) },
        ]}
      />
      <ZaicodePrefHeading>{intl.formatMessage({ id: "zaicode.home.settings.layoutHeading" })}</ZaicodePrefHeading>
      <ZaicodePrefSegment<ZaicodeHomePreset>
        label={intl.formatMessage({ id: "zaicode.home.settings.presetLabel" })}
        value={prefs.preset}
        onChange={(preset) => prefs.update({ preset })}
        options={[
          ...(Object.keys(ZAICODE_HOME_PRESETS) as Exclude<ZaicodeHomePreset, "custom">[]).map((preset) => ({
            value: preset,
            label: intl.formatMessage({ id: ZAICODE_HOME_PRESETS[preset].labelId }),
            hint: ZAICODE_HOME_PRESETS[preset].widgets.join(", "),
          })),
          { value: "custom" as const, label: intl.formatMessage({ id: "zaicode.home.preset.label.custom" }), hint: intl.formatMessage({ id: "zaicode.home.settings.customHint" }) },
        ]}
      />
      <ZaicodePrefSegment<"compact" | "normal">
        label={intl.formatMessage({ id: "zaicode.home.settings.densityLabel" })}
        value={prefs.density}
        onChange={(density) => prefs.update({ density })}
        options={[
          { value: "normal", label: intl.formatMessage({ id: "zaicode.home.settings.densityNormal" }) },
          { value: "compact", label: intl.formatMessage({ id: "zaicode.home.settings.densityCompact" }), hint: intl.formatMessage({ id: "zaicode.home.settings.densityCompactHint" }) },
        ]}
      />
      <div>
        <button type="button" className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground" onClick={prefs.resetLayout}>
          {intl.formatMessage({ id: "zaicode.home.settings.resetLayout" })}
        </button>
        <span className="ml-2 text-foreground-subtlest">{intl.formatMessage({ id: "zaicode.home.settings.layoutOnlyNote" })}</span>
      </div>
      <ZaicodePrefHeading>{intl.formatMessage({ id: "zaicode.home.settings.clockHeading" })}</ZaicodePrefHeading>
      <ZaicodePrefSegment<ZaicodeHomeClockPrefs["size"]>
        label={intl.formatMessage({ id: "zaicode.home.settings.clockSizeLabel" })}
        value={prefs.clock.size}
        onChange={(size) => prefs.setClock({ size })}
        options={[
          { value: "small", label: intl.formatMessage({ id: "zaicode.home.settings.clockSmall" }) },
          { value: "medium", label: intl.formatMessage({ id: "zaicode.home.settings.clockMedium" }) },
          { value: "large", label: intl.formatMessage({ id: "zaicode.home.settings.clockLarge" }) },
        ]}
      />
      {clock("secondHand", intl.formatMessage({ id: "zaicode.home.settings.secondHand" }))}
      {clock("smooth", intl.formatMessage({ id: "zaicode.home.settings.smoothSecondHand" }), intl.formatMessage({ id: "zaicode.home.settings.smoothHint" }))}
      {clock("numerals", intl.formatMessage({ id: "zaicode.home.settings.hourNumerals" }))}
      {clock("date", intl.formatMessage({ id: "zaicode.home.settings.clockDate" }))}
      {clock("timeZone", intl.formatMessage({ id: "zaicode.home.settings.timeZone" }))}

      <ZaicodePrefSegment<ZaicodeHomeClockPrefs["digital"]>
        label={intl.formatMessage({ id: "zaicode.home.settings.digitalUnderFace" })}
        value={prefs.clock.digital}
        onChange={(digital) => prefs.setClock({ digital })}
        options={[
          { value: "24", label: intl.formatMessage({ id: "zaicode.home.settings.hour24" }) },
          { value: "12", label: intl.formatMessage({ id: "zaicode.home.settings.hour12" }) },
          { value: "off", label: intl.formatMessage({ id: "zaicode.home.settings.none" }) },
        ]}
      />
      <label className="flex items-center gap-2">
        <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.home.settings.secondTimeZone" })}</span>
        <input
          className="w-48 border border-border bg-background px-1 py-0.5 text-foreground"
          placeholder={intl.formatMessage({ id: "zaicode.home.settings.secondZonePlaceholder" })}
          value={prefs.clock.secondZone}
          onKeyDown={(event) => event.stopPropagation()}
          onChange={(event) => prefs.setClock({ secondZone: event.target.value })}
        />
      </label>
      <ZaicodePrefHeading>{intl.formatMessage({ id: "zaicode.home.settings.statsHeading" })}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.tokenRibbon}
        onChange={(tokenRibbon) => prefs.update({ tokenRibbon })}
        label={intl.formatMessage({ id: "zaicode.home.settings.tokenRibbonLabel" })}
        hint={intl.formatMessage({ id: "zaicode.home.settings.tokenRibbonHint" })}
      />
      <ZaicodePrefSegment<ZaicodeStreakMeasure>
        label={intl.formatMessage({ id: "zaicode.home.settings.activitySquaresLabel" })}
        value={prefs.streakMeasure}
        onChange={(streakMeasure) => {
          prefs.update({ streakMeasure });
          void refreshZaicodeHome();
        }}
        options={ZAICODE_STREAK_MEASURES.map((value) => ({ value, label: intl.formatMessage({ id: MEASURE_LABEL_ID[value] }) }))}
      />
      <ZaicodePrefSegment<"1" | "0">
        label={intl.formatMessage({ id: "zaicode.home.settings.weekStartsOnLabel" })}
        value={String(prefs.weekStartsOn) as "1" | "0"}
        onChange={(value) => {
          prefs.update({ weekStartsOn: value === "0" ? 0 : 1 });
          void refreshZaicodeHome();
        }}
        options={[
          { value: "1", label: intl.formatMessage({ id: "zaicode.home.settings.monday" }) },
          { value: "0", label: intl.formatMessage({ id: "zaicode.home.settings.sunday" }) },
        ]}
      />
      <ZaicodePrefSegment<"91" | "182" | "371">
        label={intl.formatMessage({ id: "zaicode.home.settings.gridDaysLabel" })}
        value={(["91", "182", "371"].includes(String(prefs.gridDays)) ? String(prefs.gridDays) : "182") as "91" | "182" | "371"}
        onChange={(value) => {
          prefs.update({ gridDays: Number(value) });
          void refreshZaicodeHome();
        }}
        options={[
          { value: "91", label: intl.formatMessage({ id: "zaicode.home.settings.gridDays91" }) },
          { value: "182", label: intl.formatMessage({ id: "zaicode.home.settings.gridDays182" }) },
          { value: "371", label: intl.formatMessage({ id: "zaicode.home.settings.gridDays371" }) },
        ]}
      />
      <ZaicodePrefSegment<"30" | "60" | "180">
        label={intl.formatMessage({ id: "zaicode.home.settings.refreshLabel" })}
        value={(["30", "60", "180"].includes(String(prefs.refreshSeconds)) ? String(prefs.refreshSeconds) : "60") as "30" | "60" | "180"}
        onChange={(value) => prefs.update({ refreshSeconds: Number(value) })}
        options={[
          { value: "30", label: intl.formatMessage({ id: "zaicode.home.settings.refresh30" }) },
          { value: "60", label: intl.formatMessage({ id: "zaicode.home.settings.refresh60" }) },
          { value: "180", label: intl.formatMessage({ id: "zaicode.home.settings.refresh180" }) },
        ]}
      />
      <ZaicodePrefHeading>{intl.formatMessage({ id: "zaicode.home.settings.privacyHeading" })}</ZaicodePrefHeading>
      <p className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.home.settings.privacyText" })}</p>
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground" onClick={() => void exportStats().catch((error: unknown) => setPrivacy(String(error)))}>
          {intl.formatMessage({ id: "zaicode.home.settings.exportStats" })}
        </button>
        <button
          type="button"
          className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
          onClick={() => void exportHealth().catch((error: unknown) => setPrivacy(String(error)))}
        >
          {intl.formatMessage({ id: "zaicode.home.settings.exportHealth" })}
        </button>
        {confirmClear ? (
          <>
            <span className="text-foreground">{intl.formatMessage({ id: "zaicode.home.settings.clearConfirm" })}</span>
            <button
              type="button"
              className="border border-destructive px-1.5 text-destructive hover:bg-hover"
              onClick={() => {
                setConfirmClear(false);
                void zaicodeStatsService
                  ?.clear()
                  .then(() => {
                    clearZaicodeHomeJournal();
                    setPrivacy(intl.formatMessage({ id: "zaicode.home.settings.deleted" }));
                    void refreshZaicodeHome();
                  })
                  .catch((error: unknown) => setPrivacy(String(error)));
              }}
            >
              {intl.formatMessage({ id: "zaicode.home.settings.deleteStatistics" })}
            </button>
            <button type="button" autoFocus className="border border-border px-1.5 hover:bg-hover" onClick={() => setConfirmClear(false)}>
              {intl.formatMessage({ id: "zaicode.home.settings.keepThem" })}
            </button>
          </>
        ) : (
          <button type="button" className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground" onClick={() => setConfirmClear(true)}>
            {intl.formatMessage({ id: "zaicode.home.settings.clearStatistics" })}
          </button>
        )}
      </div>
      {privacy ? <span className="text-foreground-subtle">{privacy}</span> : null}
    </div>
  );
}
