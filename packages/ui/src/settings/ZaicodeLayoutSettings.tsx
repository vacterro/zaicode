import type { ReactNode } from "react";
import {
  FolderOpen,
  MessageSquare,
  TextAlignCenter,
  TextAlignEnd,
  TextAlignStart,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { ZaicodeGreetingSettingsPanel } from "@/zaicode/ZaicodeHomeScreen.js";
import { ZaicodeHomeSettingsPanel } from "@/zaicode/home/ZaicodeHomeSettings.js";
import {
  useZaicodeSidebarPrefs,
  type ZaicodeSlotLabelAlign,
} from "@/zaicode/zaicodeSidebarPrefs.js";
import { ZaicodeFancyZonesSettings } from "./ZaicodeFancyZonesSettings.js";
import { ZaicodeResourceMonitorSettings } from "./ZaicodeResourceMonitorSettings.js";
import { ZaicodeInterfaceLevelPanel } from "@/zaicode/ZaicodeInterfaceLevelControls.js";
import { ZaicodeComposerPartsPanel } from "@/zaicode/ZaicodeComposerPartsPanel.js";
import { ZaicodeHeaderTitleSettingsPanel } from "@/zaicode/ZaicodeHeaderProjectTitle.js";
import { ZaicodePrefCheck, ZaicodePrefSegment } from "@/zaicode/ZaicodePrefControls.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  isZaicodeCalm,
  useZaicodeUiPrefs,
  ZAICODE_SAIPEN_PANEL_LEVELS,
  type ZaicodeClearMode,
  type ZaicodeSaipenPanelLevel,
} from "@/zaicode/zaicodeUiPrefs.js";
import { ZaicodeSaipenStatusSettingsPanel } from "@/zaicode/ZaicodeSaipenStatusSettings.js";
import {
  ZAICODE_SIDE_PANE_VISIBILITY_LABEL_IDS,
  ZAICODE_SIDE_PANE_VISIBILITY_MODES,
  type ZaicodeSidePaneVisibilityMode,
} from "@/zaicode/zaicodeSidePaneVisibility.js";

/**
 * Settings -> Layout & home: SAIHOME (the operator home), what the sidebar
 * header and menu hold, how the project list is arranged, what the New task
 * screen says, and window zones. Every block here is also editable in place
 * with a right-click on the thing itself.
 */

function Block({
  title,
  hint,
  children,
  testId,
}: {
  title: string;
  hint: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <section
      className="flex flex-col gap-2 border border-border bg-card p-4 text-ui-xs"
      data-zaicode-layout-block={testId}
    >
      <div>
        <h2 className="text-ui-lg text-foreground">{title}</h2>
        <p className="mt-1 max-w-[580px] text-foreground-subtle">{hint}</p>
      </div>
      {children}
    </section>
  );
}

const ALIGNS: readonly {
  value: ZaicodeSlotLabelAlign;
  labelId: string;
  Icon: typeof TextAlignStart;
}[] = [
  { value: "left", labelId: "zaicode.settings.layout.alignLeft", Icon: TextAlignStart },
  { value: "center", labelId: "zaicode.settings.layout.alignMiddle", Icon: TextAlignCenter },
  { value: "right", labelId: "zaicode.settings.layout.alignRight", Icon: TextAlignEnd },
];

/** SRC-038: where project names and session titles sit in their row, picked by looking at it. */
export function ZaicodeTitleAlignPicker() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  const projectAlign = useZaicodeSidebarPrefs((state) => state.projectTitleAlign);
  const sessionAlign = useZaicodeSidebarPrefs((state) => state.sessionTitleAlign);
  const update = useZaicodeSidebarPrefs((state) => state.update);
  const rows = [
    {
      key: "projectTitleAlign",
      label: fmt("zaicode.settings.layout.projectNames"),
      sample: "_ZAICODE",
      Icon: FolderOpen,
      value: projectAlign,
    },
    {
      key: "sessionTitleAlign",
      label: fmt("zaicode.settings.layout.sessionTitles"),
      sample: "PHASE BUILD T-49",
      Icon: MessageSquare,
      value: sessionAlign,
    },
  ] as const;
  return (
    <div className="flex flex-col gap-2" data-zaicode-title-align>
      {rows.map((row) => (
        <div key={row.key} className="flex flex-wrap items-center gap-2">
          <span className="w-28 shrink-0 text-foreground-subtle">{row.label}</span>
          <div className="flex gap-px" role="radiogroup" aria-label={row.label}>
            {ALIGNS.map(({ value, labelId, Icon }) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={row.value === value}
                title={fmt(labelId)}
                className={cn(
                  "flex size-7 items-center justify-center border",
                  row.value === value
                    ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                    : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
                )}
                onClick={() => update({ [row.key]: value })}
              >
                <Icon className="size-4" />
              </button>
            ))}
          </div>
          <span className="flex w-56 items-center gap-2 border border-border bg-background px-2 py-1 text-ui-base text-foreground">
            <row.Icon className="size-4 shrink-0 text-foreground-subtle" />
            <span className="min-w-0 flex-1 truncate" style={{ textAlign: row.value }}>
              {row.sample}
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}

export function ZaicodeLayoutSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const clearMode = useZaicodeUiPrefs((state) => state.clearMode);
  const noMotion = useZaicodeUiPrefs((state) => state.noMotion);
  const noDim = useZaicodeUiPrefs((state) => state.noDim);
  const noHoverPopups = useZaicodeUiPrefs((state) => state.noHoverPopups);
  const calm = { noMotion, noDim, noHoverPopups };
  const updateUiPrefs = useZaicodeUiPrefs((state) => state.update);
  const sidePaneVisibility = useZaicodeUiPrefs((state) => state.sidePaneVisibility);
  const saipenPanelLevel = useZaicodeUiPrefs((state) => state.saipenPanelLevel);
  const queueView = useZaicodeUiPrefs((state) => state.queueView);
  const transcriptFilterView = useZaicodeUiPrefs((state) => state.transcriptFilterView);
  return (
    <div className="flex flex-col gap-4" data-zaicode-layout-settings>
      <Block
        title={fmt("zaicode.interfaceLevel.title")}
        hint={fmt("zaicode.interfaceLevel.hint")}
        testId="interface-level"
      >
        <ZaicodeInterfaceLevelPanel />
      </Block>
      <Block
        title="SAIHOME"
        hint={fmt("zaicode.settings.layout.saihomeHint")}
        testId="saihome"
      >
        <ZaicodeHomeSettingsPanel />
      </Block>
      <Block title={fmt("zaicode.settings.layout.resourcesTitle")} hint={fmt("zaicode.settings.layout.resourcesHint")} testId="resources">
        <ZaicodeResourceMonitorSettings />
      </Block>
      <section
        className="border border-border bg-card p-4 text-ui-xs text-foreground-subtle"
        data-zaicode-moved-sidebar
      >
        {fmt("zaicode.settings.layout.movedSidebar", { strong: fmt("zaicode.settings.layout.sidebarWord") })}
      </section>
      <Block
        title={fmt("zaicode.settings.layout.titleBarTitle")}
        hint={fmt("zaicode.settings.layout.titleBarHint")}
        testId="title-bar"
      >
        <ZaicodeHeaderTitleSettingsPanel />
      </Block>
      <Block
        title={fmt("zaicode.settings.layout.newTaskTitle")}
        hint={fmt("zaicode.settings.layout.newTaskHint")}
        testId="home"
      >
        <div className="flex max-w-[420px] flex-col gap-1.5">
          <ZaicodeGreetingSettingsPanel />
        </div>
      </Block>
      <Block
        title={fmt("zaicode.settings.layout.calmTitle")}
        hint={fmt("zaicode.settings.layout.calmHint")}
        testId="calm"
      >
        <div className="flex max-w-[480px] flex-col gap-1.5">
          <ZaicodePrefCheck
            checked={isZaicodeCalm(calm)}
            onChange={(on) => updateUiPrefs({ noMotion: on, noDim: on, noHoverPopups: on })}
            label={fmt("zaicode.settings.layout.calmAll")}
          />
          <ZaicodePrefCheck
            checked={calm.noMotion}
            onChange={(on) => updateUiPrefs({ noMotion: on })}
            label={fmt("zaicode.settings.layout.noAnimations")}
            hint={fmt("zaicode.settings.layout.noAnimationsHint")}
          />
          <ZaicodePrefCheck
            checked={calm.noDim}
            onChange={(on) => updateUiPrefs({ noDim: on })}
            label={fmt("zaicode.settings.layout.noDim")}
            hint={fmt("zaicode.settings.layout.noDimHint")}
          />
          <ZaicodePrefCheck
            checked={calm.noHoverPopups}
            onChange={(on) => updateUiPrefs({ noHoverPopups: on })}
            label={fmt("zaicode.settings.layout.noPopups")}
            hint={fmt("zaicode.settings.layout.noPopupsHint")}
          />
        </div>
      </Block>
      <Block
        title={fmt("zaicode.settings.layout.messageBoxTitle")}
        hint={fmt("zaicode.settings.layout.messageBoxHint")}
        testId="composer"
      >
        <div className="max-w-[480px]">
          <ZaicodeComposerPartsPanel />
        </div>
        <ZaicodePrefSegment<ZaicodeClearMode>
          label={fmt("zaicode.settings.layout.clearLabel")}
          value={clearMode}
          onChange={(value) => updateUiPrefs({ clearMode: value })}
          options={[
            {
              value: "session",
              label: fmt("zaicode.settings.layout.clearSession"),
              hint: fmt("zaicode.settings.layout.clearSessionHint"),
            },
            {
              value: "new",
              label: fmt("zaicode.settings.layout.clearNew"),
              hint: fmt("zaicode.settings.layout.clearNewHint"),
            },
          ]}
        />
      </Block>
      <Block
        title={fmt("zaicode.settings.layout.saipenStripTitle")}
        hint={fmt("zaicode.settings.layout.saipenStripHint")}
        testId="saipen-status"
      >
        <div className="max-w-[480px]">
          <ZaicodeSaipenStatusSettingsPanel />
        </div>
      </Block>
      <Block
        title={fmt("zaicode.settings.layout.panelsTitle")}
        hint={fmt("zaicode.settings.layout.panelsHint")}
        testId="panels"
      >
        <div className="flex max-w-[480px] flex-col gap-2">
          <ZaicodePrefSegment<ZaicodeSaipenPanelLevel>
            label={fmt("zaicode.saipenPane.level")}
            value={saipenPanelLevel}
            onChange={(value) => updateUiPrefs({ saipenPanelLevel: value })}
            options={ZAICODE_SAIPEN_PANEL_LEVELS.map((value) => ({
              value,
              label: fmt(`zaicode.saipenPane.level.${value}`),
              hint: fmt(`zaicode.saipenPane.level.${value}Hint`),
            }))}
          />
          <ZaicodePrefCheck
            checked={queueView === "summary"}
            onChange={(on) => updateUiPrefs({ queueView: on ? "summary" : "list" })}
            label={fmt("zaicode.settings.layout.queueLine")}
            hint={fmt("zaicode.settings.layout.queueLineHint")}
          />
          <ZaicodePrefCheck
            checked={transcriptFilterView === "menu"}
            onChange={(on) => updateUiPrefs({ transcriptFilterView: on ? "menu" : "auto" })}
            label={fmt("chat.transcript.alwaysMenu")}
            hint={fmt("chat.transcript.alwaysMenuHint")}
          />
        </div>
      </Block>
      <Block
        title={fmt("zaicode.settings.layout.sidePaneTitle")}
        hint={fmt("zaicode.settings.layout.sidePaneHint")}
        testId="side-pane-memory"
      >
        <div className="max-w-[480px]">
          <ZaicodePrefSegment<ZaicodeSidePaneVisibilityMode>
            label={fmt("zaicode.settings.layout.sidePaneVisibilityLabel")}
            value={sidePaneVisibility.mode}
            onChange={(mode) =>
              updateUiPrefs({ sidePaneVisibility: { ...sidePaneVisibility, mode } })
            }
            options={ZAICODE_SIDE_PANE_VISIBILITY_MODES.map((mode) => ({
              value: mode,
              label: fmt(ZAICODE_SIDE_PANE_VISIBILITY_LABEL_IDS[mode].labelId),
              hint: fmt(ZAICODE_SIDE_PANE_VISIBILITY_LABEL_IDS[mode].hintId),
            }))}
          />
        </div>
      </Block>
      <ZaicodeFancyZonesSettings />
    </div>
  );
}
