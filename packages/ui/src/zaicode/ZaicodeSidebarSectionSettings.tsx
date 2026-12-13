import { ChevronDown, ChevronRight } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import {
  ZaicodePrefCheck,
  ZaicodePrefHeading,
  ZaicodePrefSegment,
  ZaicodeRightClickSettings,
} from "./ZaicodePrefControls.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_SLOT_GROUPS,
  useZaicodeSidebarPrefs,
  type ZaicodeProjectSectionGroup,
  type ZaicodeSlotGroup,
} from "./zaicodeSidebarPrefs.js";

const toggleClass = (on: boolean) =>
  cn(
    "border px-1 leading-4",
    on
      ? "border-border bg-selected text-foreground"
      : "border-transparent text-foreground-subtlest hover:text-foreground",
  );

const SLOT_OPTIONS = ZAICODE_SLOT_GROUPS.map((group) => ({ value: group, label: group }));

/** SLOTS toggle in the Projects header. Left click: on/off. Right click: every slot option. */
export function ZaicodeSlotsToggle() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeSidebarPrefs();
  return (
    <ZaicodeRightClickSettings
      title={fmt("zaicode.sidebar.slotsTitle")}
      preferenceKey="sidebarSections"
      hint={fmt("zaicode.sidebar.slotsHint")}
      panel={
        <>
          <ZaicodePrefCheck
            checked={prefs.slots}
            onChange={(slots) => prefs.update({ slots })}
            label={fmt("zaicode.sidebar.groupIntoSlots")}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.slotNamePosition")}
            value={prefs.slotLabelAlign}
            options={[
              { value: "left", label: fmt("zaicode.sidebar.alignLeft") },
              { value: "center", label: fmt("zaicode.sidebar.alignCenter") },
              { value: "right", label: fmt("zaicode.sidebar.alignRight") },
            ]}
            onChange={(slotLabelAlign) => prefs.update({ slotLabelAlign })}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.projectNamePosition")}
            value={prefs.projectTitleAlign}
            options={[
              { value: "left", label: fmt("zaicode.sidebar.alignLeftArrow") },
              { value: "center", label: fmt("zaicode.sidebar.alignMiddleArrow") },
              { value: "right", label: fmt("zaicode.sidebar.alignRightArrow") },
            ]}
            onChange={(projectTitleAlign) => prefs.update({ projectTitleAlign })}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.sessionTitlePosition")}
            value={prefs.sessionTitleAlign}
            options={[
              { value: "left", label: fmt("zaicode.sidebar.alignLeftArrow") },
              { value: "center", label: fmt("zaicode.sidebar.alignMiddleArrow") },
              { value: "right", label: fmt("zaicode.sidebar.alignRightArrow") },
            ]}
            onChange={(sessionTitleAlign) => prefs.update({ sessionTitleAlign })}
          />
          <ZaicodePrefCheck
            checked={prefs.hideEmptySlots}
            onChange={(hideEmptySlots) => prefs.update({ hideEmptySlots })}
            label={fmt("zaicode.sidebar.hideEmptySlots")}
            hint={fmt("zaicode.sidebar.hideEmptySlotsHint")}
          />
          <ZaicodePrefCheck
            checked={prefs.showSlotCounts}
            onChange={(showSlotCounts) => prefs.update({ showSlotCounts })}
            label={fmt("zaicode.sidebar.showSlotCounts")}
          />
          <ZaicodePrefCheck
            checked={prefs.tintMainSlots}
            onChange={(tintMainSlots) => prefs.update({ tintMainSlots })}
            label={fmt("zaicode.sidebar.highlightMainSlots")}
          />
          <ZaicodePrefCheck
            checked={prefs.compact}
            onChange={(compact) => prefs.update({ compact })}
            label={fmt("zaicode.sidebar.compactRows")}
          />
          <ZaicodePrefHeading>{fmt("zaicode.sidebar.movingProjectsHeading")}</ZaicodePrefHeading>
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.ctrlClickSendsTo")}
            value={prefs.ctrlClickSlot}
            options={SLOT_OPTIONS}
            onChange={(ctrlClickSlot) => prefs.update({ ctrlClickSlot })}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.newProjectsLiveIn")}
            value={prefs.defaultSlot}
            options={SLOT_OPTIONS}
            onChange={(defaultSlot) => prefs.update({ defaultSlot })}
          />
          <ZaicodePrefHeading>{fmt("zaicode.sidebar.foldedSlotsHeading")}</ZaicodePrefHeading>
          <div className="flex flex-wrap gap-px">
            {ZAICODE_SLOT_GROUPS.map((group) => {
              const folded = prefs.collapsedSlots.includes(group);
              return (
                <button
                  key={group}
                  type="button"
                  aria-pressed={folded}
                  className={toggleClass(folded)}
                  onClick={() => prefs.toggleSlotCollapsed(group)}
                >
                  {folded ? "▸" : "▾"} {group}
                </button>
              );
            })}
          </div>
          <div className="mt-1 flex justify-end">
            <button
              type="button"
              className="border border-border px-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground"
              title={fmt("zaicode.sidebar.resetSlotsTitle")}
              onClick={() => prefs.resetGroups()}
            >
              {fmt("zaicode.sidebar.resetAllSlots")}
            </button>
          </div>
        </>
      }
    >
      <button
        type="button"
        aria-pressed={prefs.slots}
        title={fmt("zaicode.sidebar.slotsButtonTitle")}
        className={toggleClass(prefs.slots)}
        onClick={() => prefs.update({ slots: !prefs.slots })}
      >
        {fmt("zaicode.sidebar.slotsTitle")}
      </button>
    </ZaicodeRightClickSettings>
  );
}

/** LIVE toggle in the Projects header. Left click: on/off. Right click: live ordering options. */
export function ZaicodeLiveToggle() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeSidebarPrefs();
  return (
    <ZaicodeRightClickSettings
      title={fmt("zaicode.sidebar.liveTitle")}
      preferenceKey="sidebarSections"
      hint={fmt("zaicode.sidebar.liveHint")}
      panel={
        <>
          <ZaicodePrefCheck
            checked={prefs.liveFirst}
            onChange={(liveFirst) => prefs.update({ liveFirst })}
            label={fmt("zaicode.sidebar.workingFirst")}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.whereTheyGo")}
            value={prefs.liveScope}
            disabled={!prefs.liveFirst}
            options={[
              { value: "slot", label: fmt("zaicode.sidebar.liveSlotTop"), hint: fmt("zaicode.sidebar.liveSlotTopHint") },
              { value: "global", label: fmt("zaicode.sidebar.liveGroupTop"), hint: fmt("zaicode.sidebar.liveGroupTopHint") },
            ]}
            onChange={(liveScope) => prefs.update({ liveScope })}
          />
          <ZaicodePrefSegment
            label={fmt("zaicode.sidebar.orderLabel")}
            value={prefs.liveOrder}
            disabled={!prefs.liveFirst}
            options={[
              { value: "closest", label: fmt("zaicode.sidebar.liveClosest"), hint: fmt("zaicode.sidebar.liveClosestHint") },
              { value: "furthest", label: fmt("zaicode.sidebar.liveFurthest"), hint: fmt("zaicode.sidebar.liveFurthestHint") },
              { value: "recent", label: fmt("zaicode.sidebar.liveRecent"), hint: fmt("zaicode.sidebar.liveRecentHint") },
            ]}
            onChange={(liveOrder) => prefs.update({ liveOrder })}
          />
          <ZaicodePrefCheck
            checked={prefs.liveIncludeWaiting}
            onChange={(liveIncludeWaiting) => prefs.update({ liveIncludeWaiting })}
            label={fmt("zaicode.sidebar.waitingCountsLive")}
            hint={fmt("zaicode.sidebar.waitingCountsLiveHint")}
          />
          <ZaicodePrefHeading>{fmt("zaicode.sidebar.indicatorsHeading")}</ZaicodePrefHeading>
          <ZaicodePrefCheck
            checked={prefs.liveProjectIndicator}
            onChange={(liveProjectIndicator) => prefs.update({ liveProjectIndicator })}
            label={fmt("zaicode.sidebar.spinningIconLabel")}
          />
          <ZaicodePrefCheck
            checked={prefs.liveDimIdle}
            onChange={(liveDimIdle) => prefs.update({ liveDimIdle })}
            label={fmt("zaicode.sidebar.dimIdle")}
            disabled={!prefs.liveFirst}
          />
        </>
      }
    >
      <button
        type="button"
        aria-pressed={prefs.liveFirst}
        title={fmt("zaicode.sidebar.liveButtonTitle")}
        className={toggleClass(prefs.liveFirst)}
        onClick={() => prefs.update({ liveFirst: !prefs.liveFirst })}
      >
        {fmt("zaicode.sidebar.liveTitle")}
      </button>
    </ZaicodeRightClickSettings>
  );
}

/** The thin "——— MAIN0 ———" line above each slot's projects. Click folds the slot. */
export function ZaicodeSlotGroupHeader({
  group,
  count,
}: {
  group: ZaicodeProjectSectionGroup;
  count: number;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeSidebarPrefs();
  const slot = group === "LIVE" ? null : (group as ZaicodeSlotGroup);
  const folded = slot ? prefs.collapsedSlots.includes(slot) : false;
  const align = prefs.slotLabelAlign;
  const highlighted = group === "LIVE" || (prefs.tintMainSlots && group.startsWith("MAIN"));
  // Settings -> Sidebar (SRC-049): the operator's own accent for this header wins over the tint.
  const ownColor = prefs.slotColors[group];
  const Chevron = folded ? ChevronRight : ChevronDown;
  const label = (
    <span
      className={cn(
        "flex shrink-0 items-center gap-0.5",
        highlighted && !ownColor && count > 0 && "text-[var(--zaicode-highlight,var(--color-foreground))]",
      )}
      style={ownColor ? { color: ownColor } : undefined}
    >
      {slot && (folded || count > 0) ? <Chevron className="size-3" /> : null}
      {group}
      {(prefs.showSlotCounts || folded) && count > 0 ? (
        <span className="tabular-nums text-foreground-subtlest">·{count}</span>
      ) : null}
    </span>
  );
  const line = <span className="h-px min-w-3 flex-1 bg-border" />;
  return (
    <button
      type="button"
      className={cn(
        "flex w-full items-center gap-1.5 px-2 text-ui-xs tracking-wide",
        count > 0 ? "pt-1 text-foreground-subtle" : "text-foreground-subtlest/60",
        slot ? "cursor-pointer hover:text-foreground" : "cursor-default",
      )}
      data-zaicode-slot-group={group}
      data-zaicode-slot-count={count}
      aria-expanded={slot ? !folded : undefined}
      title={
        slot
          ? fmt("zaicode.sidebar.slotHeaderTitle", {
              group,
              count,
              action: fmt(folded ? "zaicode.sidebar.unfoldWord" : "zaicode.sidebar.foldWord"),
            })
          : fmt("zaicode.sidebar.liveHeaderTitle")
      }
      onClick={() => {
        if (slot) prefs.toggleSlotCollapsed(slot);
      }}
    >
      {align !== "left" ? line : null}
      {label}
      {align !== "right" ? line : null}
    </button>
  );
}
