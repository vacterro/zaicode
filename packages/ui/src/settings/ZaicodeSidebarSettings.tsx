import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeFooterEditor } from "@/zaicode/ZaicodeFooterTools.js";
import { ZaicodeHeaderToolsEditor, ZaicodeNavItemsEditor, ZaicodeTitleToolsEditor } from "@/zaicode/ZaicodeLayoutListEditor.js";
import {
  ZaicodeProjectToolsViewSegment,
  ZaicodeSidebarBlockViewSegment,
} from "@/zaicode/ZaicodeSidebarBlocks.js";
import { ZaicodePrefCheck } from "@/zaicode/ZaicodePrefControls.js";
import { ColorField } from "./ZaicodeColorParts.js";
import { ZaicodeTitleAlignPicker } from "./ZaicodeLayoutSettings.js";
import {
  useZaicodeSidebarPrefs,
  ZAICODE_LIVE_HOLD_MS,
  ZAICODE_SIDEBAR_ICON_SIZES,
  ZAICODE_SIDEBAR_TEXT_SIZES,
  ZAICODE_SLOT_GROUPS,
  ZAICODE_PROJECT_TITLE_FONTS,
  normalizeZaicodeSidebarColor,
  type ZaicodeSessionsCondition,
  type ZaicodeSidebarIconSize,
  type ZaicodeSidebarTextSize,
  type ZaicodeSlotGroup,
  type ZaicodeProjectTitleFont,
} from "@/zaicode/zaicodeSidebarPrefs.js";

/**
 * Settings -> Sidebar (T-65, SRC-049): ONE section that owns everything
 * sidebar - every block listed, with visibility, order, font, colour, size,
 * position and condition controls, applied live and persisted per profile
 * (the sidebar prefs ride in every profile bundle).
 */

function Block({
  title,
  hint,
  children,
  testId,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
  testId: string;
}) {
  return (
    <section
      className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs"
      data-zaicode-sidebar-settings={testId}
    >
      <div>
        <h2 className="text-ui-lg text-foreground">{title}</h2>
        <p className="mt-1 max-w-[580px] text-foreground-subtle">{hint}</p>
      </div>
      {children}
    </section>
  );
}

const SEGMENT_CLASS = "border border-border px-1.5 leading-5";

function SegmentRow<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-40 shrink-0 text-foreground-subtle">{label}</span>
      <span className="flex gap-px" role="radiogroup" aria-label={label}>
        {options.map((option) => (
          <button
            key={String(option.value)}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            title={option.hint ?? option.label}
            className={cn(
              SEGMENT_CLASS,
              value === option.value
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "text-foreground-subtle hover:text-foreground",
            )}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </span>
    </div>
  );
}

export function ZaicodeSidebarSettings() {
  const { intl } = useZCodeIntl();
  const prefs = useZaicodeSidebarPrefs();
  const setColor = (key: ZaicodeSlotGroup | "LIVE", hex: string | null) => {
    const next = { ...prefs.slotColors };
    const normalized = hex === null || hex === "" ? undefined : normalizeZaicodeSidebarColor(hex);
    if (normalized) next[key] = normalized;
    else delete next[key];
    prefs.update({ slotColors: next });
  };
  const setProjectColor = (key: "projectOnColor" | "projectOffColor", hex: string | null) => {
    prefs.update({ [key]: (hex && normalizeZaicodeSidebarColor(hex)) || "" });
  };
  return (
    <div className="flex flex-col gap-4" data-zaicode-sidebar-settings-root>
      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.text.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.text.hint" })}
        testId="text"
      >
        <ZaicodePrefCheck checked={prefs.sidebarsSwapped} onChange={(sidebarsSwapped) => prefs.update({ sidebarsSwapped })} label={intl.formatMessage({ id: "zaicode.sidebar.swapSidebars" })} />
        <SegmentRow<ZaicodeSidebarTextSize>
          label={intl.formatMessage({ id: "zaicode.sidebar.textSize" })}
          value={prefs.textSize}
          options={ZAICODE_SIDEBAR_TEXT_SIZES.map((size) => ({ value: size, label: `${size}px` }))}
          onChange={(textSize) => prefs.update({ textSize })}
        />
        <SegmentRow<ZaicodeSidebarIconSize>
          label={intl.formatMessage({ id: "zaicode.sidebar.icons" })}
          value={prefs.iconSize}
          options={ZAICODE_SIDEBAR_ICON_SIZES.map((size) => ({
            value: size,
            label:
              size === "small"
                ? intl.formatMessage({ id: "zaicode.sidebar.icon.small" })
                : size === "normal"
                  ? intl.formatMessage({ id: "zaicode.sidebar.icon.normal" })
                  : intl.formatMessage({ id: "zaicode.sidebar.icon.large" }),
          }))}
          onChange={(iconSize) => prefs.update({ iconSize })}
        />
        <ZaicodePrefCheck
          checked={prefs.showSubscriptionQuotas}
          onChange={(showSubscriptionQuotas) => prefs.update({ showSubscriptionQuotas })}
          label={intl.formatMessage({ id: "zaicode.sidebar.showQuotas" })}
          hint={intl.formatMessage({ id: "zaicode.sidebar.showQuotasHint" })}
        />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.projectState.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.projectState.hint" })}
        testId="project-state-style"
      >
        <SegmentRow<ZaicodeProjectTitleFont>
          label={intl.formatMessage({ id: "zaicode.sidebar.projectFont" })}
          value={prefs.projectTitleFont}
          options={ZAICODE_PROJECT_TITLE_FONTS.map((font) => ({
            value: font,
            label: font === "ui" ? intl.formatMessage({ id: "zaicode.sidebar.font.interface" }) : font[0]!.toUpperCase() + font.slice(1),
          }))}
          onChange={(projectTitleFont) => prefs.update({ projectTitleFont })}
        />
        <SegmentRow
          label={intl.formatMessage({ id: "zaicode.sidebar.projectSize" })}
          value={prefs.projectTitleSize}
          options={[10, 11, 12, 13, 14, 16, 18].map((size) => ({
            value: size,
            label: `${size}px`,
          }))}
          onChange={(projectTitleSize) => prefs.update({ projectTitleSize })}
        />
        <div className="flex flex-wrap gap-4">
          <ZaicodePrefCheck
            checked={prefs.projectTitleBold}
            onChange={(projectTitleBold) => prefs.update({ projectTitleBold })}
            label={intl.formatMessage({ id: "zaicode.sidebar.boldProjects" })}
          />
          <ZaicodePrefCheck
            checked={prefs.projectTitleUnderline}
            onChange={(projectTitleUnderline) => prefs.update({ projectTitleUnderline })}
            label={intl.formatMessage({ id: "zaicode.sidebar.underlineProjects" })}
          />
        </div>
        <div className="grid max-w-[560px] gap-2 sm:grid-cols-2">
          {(
            [
              ["zaicode.sidebar.onLabel", "projectOnColor", "projectOnOpacity"],
              ["zaicode.sidebar.offLabel", "projectOffColor", "projectOffOpacity"],
            ] as const
          ).map(([labelId, colorKey, opacityKey]) => (
            <div key={labelId} className="flex flex-col gap-1 border border-border p-2">
              <span className="text-foreground">{intl.formatMessage({ id: labelId })}</span>
              <ColorField
                value={prefs[colorKey]}
                title={intl.formatMessage({ id: "zaicode.sidebar.projectColour" }, { state: intl.formatMessage({ id: labelId }) })}
                onChange={(hex) => setProjectColor(colorKey, hex)}
              />
              <SegmentRow
                label={intl.formatMessage({ id: "zaicode.sidebar.opacity" })}
                value={prefs[opacityKey]}
                options={[35, 55, 75, 100].map((value) => ({ value, label: `${value}%` }))}
                onChange={(value) => prefs.update({ [opacityKey]: value })}
              />
            </div>
          ))}
        </div>
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.header.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.header.hint" })}
        testId="header"
      >
        <ZaicodeHeaderToolsEditor />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.layout.titleBar.title" })}
        hint={intl.formatMessage({ id: "zaicode.layout.titleBar.hint" })}
        testId="title-tools"
      >
        <ZaicodeTitleToolsEditor />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.footer.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.footer.hint" })}
        testId="footer"
      >
        <ZaicodeFooterEditor />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.menu.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.menu.hint" })}
        testId="menu"
      >
        <div className="flex flex-wrap gap-4">
          <ZaicodeNavItemsEditor />
          <ZaicodePrefCheck
            checked={prefs.navOpen}
            onChange={(navOpen) => prefs.update({ navOpen })}
            label={intl.formatMessage({ id: "zaicode.sidebar.navOpen" })}
          />
        </div>
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebarBlock.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebarBlock.hint" })}
        testId="blocks"
      >
        <div className="flex flex-wrap gap-4">
          <ZaicodeSidebarBlockViewSegment block="automationView" />
          <ZaicodeSidebarBlockViewSegment block="engineView" />
          <ZaicodeProjectToolsViewSegment />
        </div>
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.list.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.list.hint" })}
        testId="list"
      >
        <div className="flex max-w-[560px] flex-col gap-1.5">
          <ZaicodePrefCheck
            checked={prefs.compact}
            onChange={(compact) => prefs.update({ compact })}
            label={intl.formatMessage({ id: "zaicode.sidebar.compact" })}
          />
          <ZaicodePrefCheck
            checked={prefs.slots}
            onChange={(slots) => prefs.update({ slots })}
            label={intl.formatMessage({ id: "zaicode.sidebar.slots" })}
          />
          <ZaicodePrefCheck
            checked={prefs.projectIsMain}
            onChange={(projectIsMain) => prefs.update({ projectIsMain })}
            label={intl.formatMessage({ id: "zaicode.sidebar.projectIsMain" })}
          />
          <ZaicodePrefCheck
            checked={prefs.liveFirst}
            onChange={(liveFirst) => prefs.update({ liveFirst })}
            label={intl.formatMessage({ id: "zaicode.sidebar.liveFirst" })}
          />
        </div>
        <div className="mt-1 border-t border-border pt-2">
          <span className="mb-1 block text-foreground-subtle">{intl.formatMessage({ id: "zaicode.sidebar.titlePosition" })}</span>
          <ZaicodeTitleAlignPicker />
        </div>
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.slots.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.slots.hint" })}
        testId="slots"
      >
        <div className="grid gap-1 sm:grid-cols-2">
          {(["LIVE", ...ZAICODE_SLOT_GROUPS] as const).map((group) => (
            <div key={group} className="flex items-center gap-2">
              <span className="w-16 shrink-0 text-foreground-subtle">{group}</span>
              <ColorField
                value={prefs.slotColors[group] ?? ""}
                title={intl.formatMessage({ id: "zaicode.sidebar.accent" }, { group })}
                onChange={(hex) => setColor(group, hex)}
              />
              <button
                type="button"
                className={cn(SEGMENT_CLASS, "text-foreground-subtle hover:text-foreground")}
                disabled={!prefs.slotColors[group]}
                onClick={() => setColor(group, null)}
              >
                {intl.formatMessage({ id: "zaicode.sidebar.theme" })}
              </button>
            </div>
          ))}
        </div>
        <div className="mt-2 flex max-w-[560px] flex-col gap-1.5">
          <ZaicodePrefCheck
            checked={prefs.tintMainSlots}
            onChange={(tintMainSlots) => prefs.update({ tintMainSlots })}
              label={intl.formatMessage({ id: "zaicode.sidebar.tintMain" })}
          />
          <ZaicodePrefCheck
            checked={prefs.showSlotCounts}
            onChange={(showSlotCounts) => prefs.update({ showSlotCounts })}
              label={intl.formatMessage({ id: "zaicode.sidebar.showSlotCounts" })}
          />
          <ZaicodePrefCheck
            checked={prefs.hideEmptySlots}
            onChange={(hideEmptySlots) => prefs.update({ hideEmptySlots })}
              label={intl.formatMessage({ id: "zaicode.sidebar.hideEmptySlots" })}
          />
        </div>
        <SegmentRow
          label={intl.formatMessage({ id: "zaicode.sidebar.headerNamePosition" })}
          value={prefs.slotLabelAlign}
          options={[
            { value: "left", label: intl.formatMessage({ id: "zaicode.sidebar.align.left" }) },
            { value: "center", label: intl.formatMessage({ id: "zaicode.sidebar.align.center" }) },
            { value: "right", label: intl.formatMessage({ id: "zaicode.sidebar.align.right" }) },
          ]}
          onChange={(slotLabelAlign) => prefs.update({ slotLabelAlign })}
        />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.live.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.live.hint" })}
        testId="live"
      >
        <div className="flex max-w-[560px] flex-col gap-1.5">
          <ZaicodePrefCheck
            checked={prefs.liveProjectIndicator}
            onChange={(liveProjectIndicator) => prefs.update({ liveProjectIndicator })}
            label={intl.formatMessage({ id: "zaicode.sidebar.liveIndicator" })}
          />
          <ZaicodePrefCheck
            checked={prefs.liveIncludeWaiting}
            onChange={(liveIncludeWaiting) => prefs.update({ liveIncludeWaiting })}
            label={intl.formatMessage({ id: "zaicode.sidebar.liveWaiting" })}
          />
          <ZaicodePrefCheck
            checked={prefs.liveDimIdle}
            onChange={(liveDimIdle) => prefs.update({ liveDimIdle })}
            label={intl.formatMessage({ id: "zaicode.sidebar.liveDimIdle" })}
          />
        </div>
        <SegmentRow
          label={intl.formatMessage({ id: "zaicode.sidebar.liveOrder" })}
          value={prefs.liveOrder}
          options={[
            {
              value: "recent",
              label: intl.formatMessage({ id: "zaicode.sidebar.liveOrder.recent" }),
              hint: intl.formatMessage({ id: "zaicode.sidebar.liveOrder.recentHint" }),
            },
            { value: "closest", label: intl.formatMessage({ id: "zaicode.sidebar.liveOrder.closest" }), hint: intl.formatMessage({ id: "zaicode.sidebar.liveOrder.closestHint" }) },
            { value: "furthest", label: intl.formatMessage({ id: "zaicode.sidebar.liveOrder.furthest" }) },
          ]}
          onChange={(liveOrder) => prefs.update({ liveOrder })}
        />
        <SegmentRow
          label={intl.formatMessage({ id: "zaicode.sidebar.stayLiveFor" })}
          value={prefs.liveHoldMs}
          options={ZAICODE_LIVE_HOLD_MS.map((ms) => ({
            value: ms,
            label:
              ms === 0
                ? intl.formatMessage({ id: "zaicode.sidebar.noHold" })
                : ms < 60_000
                  ? `${ms / 1000}s`
                  : ms < 3_600_000
                    ? `${ms / 60_000}m`
                    : `${ms / 3_600_000}h`,
            hint: intl.formatMessage({ id: "zaicode.sidebar.liveHoldHint" }),
          }))}
          onChange={(liveHoldMs) => prefs.update({ liveHoldMs })}
        />
        <ZaicodePrefCheck
          checked={prefs.liveRemainInPosition}
          onChange={(liveRemainInPosition) => prefs.update({ liveRemainInPosition })}
          label={intl.formatMessage({ id: "zaicode.sidebar.liveRemain" })}
          hint={intl.formatMessage({ id: "zaicode.sidebar.liveRemainHint" })}
          disabled={!prefs.liveFirst}
        />
        <SegmentRow
          label={intl.formatMessage({ id: "zaicode.sidebar.livePlacement" })}
          value={prefs.liveScope}
          options={[
            { value: "slot", label: intl.formatMessage({ id: "zaicode.sidebar.livePlacement.slot" }) },
            { value: "global", label: intl.formatMessage({ id: "zaicode.sidebar.livePlacement.global" }) },
          ]}
          onChange={(liveScope) => prefs.update({ liveScope })}
        />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.freshness.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.freshness.hint" })}
        testId="freshness"
      >
        <SegmentRow
          label={intl.formatMessage({ id: "zaicode.sidebar.showFreshness" })}
          value={prefs.projectFreshness}
          options={[
            { value: "off", label: intl.formatMessage({ id: "zaicode.sidebar.freshness.off" }) },
            { value: "dot", label: intl.formatMessage({ id: "zaicode.sidebar.freshness.dot" }), hint: intl.formatMessage({ id: "zaicode.sidebar.freshness.dotHint" }) },
            { value: "tint", label: intl.formatMessage({ id: "zaicode.sidebar.freshness.tint" }), hint: intl.formatMessage({ id: "zaicode.sidebar.freshness.tintHint" }) },
          ]}
          onChange={(projectFreshness) => prefs.update({ projectFreshness })}
        />
        <ZaicodePrefCheck checked={prefs.showAuditMarks} onChange={(showAuditMarks) => prefs.update({ showAuditMarks })} label={intl.formatMessage({ id: "zaicode.sidebar.showAuditMarks" })} hint={intl.formatMessage({ id: "zaicode.sidebar.showAuditMarksHint" })} />
      </Block>

      <Block
        title={intl.formatMessage({ id: "zaicode.sidebar.block.sessions.title" })}
        hint={intl.formatMessage({ id: "zaicode.sidebar.block.sessions.hint" })}
        testId="sessions"
      >
        <SegmentRow<ZaicodeSessionsCondition>
          label={intl.formatMessage({ id: "zaicode.sidebar.listSessions" })}
          value={prefs.sessionsCondition}
          options={[
            { value: "always", label: intl.formatMessage({ id: "zaicode.sidebar.sessions.always" }), hint: intl.formatMessage({ id: "zaicode.sidebar.sessions.alwaysHint" }) },
            { value: "working", label: intl.formatMessage({ id: "zaicode.sidebar.sessions.working" }), hint: intl.formatMessage({ id: "zaicode.sidebar.sessions.workingHint" }) },
            {
              value: "working-or-waiting",
              label: intl.formatMessage({ id: "zaicode.sidebar.sessions.workingOrWaiting" }),
              hint: intl.formatMessage({ id: "zaicode.sidebar.sessions.workingOrWaitingHint" }),
            },
          ]}
          onChange={(sessionsCondition) => prefs.update({ sessionsCondition })}
        />
      </Block>
    </div>
  );
}
