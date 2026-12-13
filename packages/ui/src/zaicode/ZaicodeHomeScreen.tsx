import { Mail, Settings2 } from "lucide-react";
import { openZaicodeSettings } from "./zaicodeActions.js";
import { cn } from "@/components/lib/utils.js";
import {
  ZaicodePrefCheck,
  ZaicodePrefHeading,
  ZaicodePrefSegment,
  ZaicodePrefStepper,
} from "./ZaicodePrefControls.js";
import { useZaicodeSaimailDesk } from "./zaicodeSaimail.js";
import { useZaicodeProfiles } from "./zaicodeProfiles.js";
import {
  formatZaicodeGreeting,
  isZaicodeGreetingHour,
  useZaicodeUiPrefs,
} from "./zaicodeUiPrefs.js";
import { getAtmosphericSaimailEmptyText, readSaimailHistory } from "./zaicodeSaimailModel.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * ZAICODE New task (empty draft) screen pieces: the greeting as configured,
 * the neutral "Empty" marker (no sad face) and a one-line SAIMAIL summary.
 * SAIHOME, the operator home, is a view of its own (zaicode/home/).
 */

/** The greeting to show now, or null when it is switched off / outside its hours. */
export function useZaicodeHomeGreeting(timeGreeting: string, now: Date): string | null {
  const prefs = useZaicodeUiPrefs();
  const { active } = useZaicodeProfiles();
  if (!prefs.showGreeting) return null;
  if (!isZaicodeGreetingHour(now.getHours(), prefs.greetingFromHour, prefs.greetingToHour)) return null;
  if (prefs.greetingMode === "custom") {
    const text = formatZaicodeGreeting(prefs.greetingText, { name: active.name, time: timeGreeting });
    return text || null;
  }
  return timeGreeting;
}

export function ZaicodeEmptyMarker() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const show = useZaicodeUiPrefs((prefs) => prefs.showEmptyMarker);
  if (!show) return null;
  return (
    <div aria-hidden="true" data-zaicode-empty-state className="select-none text-2xl text-foreground-subtlest/50">
      {fmt("zaicode.homeScreen.empty")}
    </div>
  );
}

/**
 * A faint "New task screen" link that shows only while the pointer is over
 * the block (it keeps its space, so nothing moves): the way to the settings
 * for people who do not right-click.
 */
export function ZaicodeHomeSettingsLink() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeUiPrefs();
  if (!prefs.showNewTaskHints) return null;
  return (
    <button
      type="button"
      className="flex items-center gap-1 text-ui-xs text-foreground-subtlest opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover/home:opacity-100"
      title={fmt("zaicode.homeScreen.welcomeTextItsHoursThe")}
      data-zaicode-home-settings-link
      onClick={() => void openZaicodeSettings("zaicodeLayout")}
    >
      <Settings2 className="size-3" />
      {fmt("zaicode.homeScreen.newTaskScreen")}
    </button>
  );
}

/** Settings panel for the greeting + Empty marker (right-click the home screen). */
export function ZaicodeGreetingSettingsPanel() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeUiPrefs();
  const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;
  return (
    <>
      <ZaicodePrefCheck
        checked={prefs.showGreeting}
        onChange={(showGreeting) => prefs.update({ showGreeting })}
        label={fmt("zaicode.homeScreen.showTheWelcomeText")}
      />
      <ZaicodePrefSegment
        label={fmt("zaicode.homeScreen.text")}
        value={prefs.greetingMode}
        disabled={!prefs.showGreeting}
        options={[
          { value: "time", label: fmt("zaicode.homeScreen.byTimeOfDay"), hint: fmt("zaicode.homeScreen.goodMorningAfternoonEvening") },
          { value: "custom", label: fmt("zaicode.homeScreen.myOwnText") },
        ]}
        onChange={(greetingMode) => prefs.update({ greetingMode })}
      />
      {prefs.greetingMode === "custom" ? (
        <label className="flex flex-col gap-0.5">
          <span className="text-foreground-subtle">
            {fmt("zaicode.homeScreen.yourTextHelp")}
          </span>
          <input
            className="border border-border bg-background px-1 py-0.5 text-foreground"
            value={prefs.greetingText}
            disabled={!prefs.showGreeting}
            onKeyDown={(event) => event.stopPropagation()}
            onChange={(event) => prefs.update({ greetingText: event.target.value })}
          />
        </label>
      ) : null}
      <ZaicodePrefHeading>{fmt("zaicode.homeScreen.whenHeading")}</ZaicodePrefHeading>
      <ZaicodePrefStepper
        label={fmt("zaicode.homeScreen.from")}
        value={prefs.greetingFromHour}
        min={0}
        max={23}
        format={hour}
        disabled={!prefs.showGreeting}
        onChange={(greetingFromHour) => prefs.update({ greetingFromHour })}
      />
      <ZaicodePrefStepper
        label={fmt("zaicode.homeScreen.until")}
        value={prefs.greetingToHour}
        min={1}
        max={24}
        format={hour}
        disabled={!prefs.showGreeting}
        onChange={(greetingToHour) => prefs.update({ greetingToHour })}
      />
      <span className="text-foreground-subtlest">
        {fmt("zaicode.homeScreen.00002400Always")}
      </span>
      <ZaicodePrefHeading>{fmt("zaicode.homeScreen.emptyHeading")}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.showEmptyMarker}
        onChange={(showEmptyMarker) => prefs.update({ showEmptyMarker })}
        label={fmt("zaicode.homeScreen.showTheFaintEmptyMarker")}
      />
      <ZaicodePrefCheck
        checked={prefs.showNewTaskGreeting}
        onChange={(showNewTaskGreeting) =>
          prefs.update({ showNewTaskGreeting, showGreeting: showNewTaskGreeting })
        }
        label={fmt("zaicode.homeScreen.showGreetingMessage")}
      />
      <ZaicodePrefCheck
        checked={prefs.showNewTaskHints}
        onChange={(showNewTaskHints) => prefs.update({ showNewTaskHints })}
        label={fmt("zaicode.homeScreen.showHintsAndHelperLinks")}
      />
      <ZaicodePrefCheck
        checked={prefs.saimailOnHome}
        onChange={(saimailOnHome) => prefs.update({ saimailOnHome })}
        label={fmt("zaicode.homeScreen.showSaimailOnThisScreen")}
      />
      <ZaicodePrefHeading>{fmt("zaicode.homeScreen.actionsHeading")}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.showNewHandoffAction}
        onChange={(showNewHandoffAction) => prefs.update({ showNewHandoffAction })}
        label={fmt("zaicode.homeScreen.showNewHandoffActionButton")}
        hint={fmt("zaicode.homeScreen.preFillsHandoffStructureFor")}
      />
      <ZaicodePrefCheck
        checked={prefs.showGoalCcAllAction}
        onChange={(showGoalCcAllAction) => prefs.update({ showGoalCcAllAction })}
        label={fmt("zaicode.homeScreen.showGoalCcAllAction")}
        hint={fmt("zaicode.homeScreen.preFillsGoalCcAll")}
      />
    </>
  );
}

/** One line on the home screen: SAIMAIL unread count, or "Empty" when nothing waits. */
export function ZaicodeHomeSaimailLine() {
  const prefs = useZaicodeUiPrefs();
  const { intl } = useZCodeIntl();
  const { mailbox, desk } = useZaicodeSaimailDesk(null);
  if (!prefs.saimailOnHome || !mailbox || !desk) return null;
  const unread = desk.unread.length;
  if (unread === 0 && !prefs.saimailHomeShowEmpty) return null;
  const emptySubtitleId = getAtmosphericSaimailEmptyText(readSaimailHistory().opened).subtitleId;
  return (
    <div
      className={cn(
        "flex select-none items-center gap-1.5 text-ui-sm",
        unread > 0
          ? "text-[var(--zaicode-highlight,var(--color-warning))]"
          : "text-foreground-subtlest/70",
      )}
      data-zaicode-home-saimail={unread}
      title={intl.formatMessage({ id: "zaicode.saimail.home.lineTitle" })}
    >
      <Mail className="size-3.5" />
      {unread > 0 ? (
        intl.formatMessage({ id: "zaicode.saimail.home.lineUnread" }, { count: unread })
      ) : (
        <>
          {intl.formatMessage({ id: "zaicode.saimail.home.lineEmpty" })}
          <span className="italic">{intl.formatMessage({ id: emptySubtitleId })}</span>
        </>
      )}
    </div>
  );
}

/** SAIMAIL envelope settings (right-click the envelope). */
export function ZaicodeSaimailSettingsPanel({ onOpenSettings }: { onOpenSettings: () => void }) {
  const prefs = useZaicodeUiPrefs();
  const { intl } = useZCodeIntl();
  const t = (id: string) => intl.formatMessage({ id });
  return (
    <>
      <ZaicodePrefHeading>{t("zaicode.saimail.panel.headingHome")}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.saimailOnHome}
        onChange={(saimailOnHome) => prefs.update({ saimailOnHome })}
        label={t("zaicode.saimail.panel.showOnHome")}
      />
      <ZaicodePrefCheck
        checked={prefs.saimailHomeShowEmpty}
        disabled={!prefs.saimailOnHome}
        onChange={(saimailHomeShowEmpty) => prefs.update({ saimailHomeShowEmpty })}
        label={t("zaicode.saimail.panel.showEmpty")}
      />
      <ZaicodePrefHeading>{t("zaicode.saimail.panel.headingEnvelope")}</ZaicodePrefHeading>
      <ZaicodePrefCheck
        checked={prefs.saimailShowCount}
        onChange={(saimailShowCount) => prefs.update({ saimailShowCount })}
        label={t("zaicode.saimail.panel.showCount")}
      />
      <ZaicodePrefCheck
        checked={prefs.saimailUnreadRing}
        onChange={(saimailUnreadRing) => prefs.update({ saimailUnreadRing })}
        label={t("zaicode.saimail.panel.unreadRing")}
      />
      <ZaicodePrefCheck
        checked={prefs.saimailHoverPreview}
        onChange={(saimailHoverPreview) => prefs.update({ saimailHoverPreview })}
        label={t("zaicode.saimail.panel.hoverPreview")}
      />
      <ZaicodePrefStepper
        label={t("zaicode.saimail.panel.previewRows")}
        value={prefs.saimailPreviewRows}
        min={1}
        max={30}
        disabled={!prefs.saimailHoverPreview}
        onChange={(saimailPreviewRows) => prefs.update({ saimailPreviewRows })}
      />
      <ZaicodePrefSegment
        label={t("zaicode.saimail.panel.clickAction")}
        value={prefs.saimailClick}
        options={[
          { value: "reader", label: t("zaicode.saimail.panel.clickReader"), hint: t("zaicode.saimail.panel.clickReaderHint") },
          { value: "brief", label: t("zaicode.saimail.panel.clickBrief"), hint: t("zaicode.saimail.panel.clickBriefHint") },
          { value: "settings", label: t("zaicode.saimail.panel.clickSettings") },
        ]}
        onChange={(saimailClick) => prefs.update({ saimailClick })}
      />
      <div className="mt-1 flex justify-end">
        <button
          type="button"
          className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
          onClick={onOpenSettings}
        >
          {t("zaicode.saimail.panel.mailboxFolder")}
        </button>
      </div>
    </>
  );
}
