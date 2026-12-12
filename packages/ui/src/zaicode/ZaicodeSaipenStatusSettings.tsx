import type { ReactNode } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeUiPrefs, type ZaicodeSaipenStatusView } from "./zaicodeUiPrefs.js";
import {
  ZaicodePrefSegment,
  ZaicodePrefStepper,
  ZaicodeRightClickSettings,
} from "./ZaicodePrefControls.js";

/**
 * The live status strip's own settings: which shape it takes (or none at all)
 * and its font size. One panel, used twice -- in Settings -> Layout & home and
 * in the right-click popover of the strip itself -- so the two never disagree.
 */
export function ZaicodeSaipenStatusSettingsPanel() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const view = useZaicodeUiPrefs((state) => state.saipenStatusView);
  const fontSize = useZaicodeUiPrefs((state) => state.saipenStatusFontSize);
  const update = useZaicodeUiPrefs((state) => state.update);
  return (
    <div className="flex flex-col gap-1.5" data-zaicode-saipen-status-settings>
      <ZaicodePrefSegment<ZaicodeSaipenStatusView>
        label={fmt("zaicode.saipenStatusSettings.stripLabel")}
        value={view}
        onChange={(value) => update({ saipenStatusView: value })}
        options={[
          {
            value: "off",
            label: fmt("zaicode.saipenStatusSettings.offWord"),
            hint: fmt("zaicode.saipenStatusSettings.offHint"),
          },
          { value: "compact", label: fmt("zaicode.saipenStatusSettings.compactWord"), hint: fmt("zaicode.saipenStatusSettings.compactHint") },
          {
            value: "expanded",
            label: fmt("zaicode.saipenStatusSettings.expandedWord"),
            hint: fmt("zaicode.saipenStatusSettings.expandedHint"),
          },
          {
            value: "collapsed",
            label: fmt("zaicode.saipenStatusSettings.collapsedWord"),
            hint: fmt("zaicode.saipenStatusSettings.collapsedHint"),
          },
        ]}
      />
      <ZaicodePrefStepper
        label={fmt("zaicode.saipenStatusSettings.fontSize")}
        value={fontSize}
        min={8}
        max={20}
        suffix=" px"
        onChange={(value) => update({ saipenStatusFontSize: value })}
        disabled={view === "off"}
      />
    </div>
  );
}

/**
 * The strip inside its own right-click settings affordance (SRC-151: every
 * control owns its settings, one implementation). Full width, so the border-b
 * of the bar inside still spans the session.
 */
export function ZaicodeSaipenStatusShell({ children }: { children: ReactNode }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <ZaicodeRightClickSettings
      title={fmt("zaicode.saipenStatusSettings.title")}
      hint={fmt("zaicode.saipenStatusSettings.subtitle")}
      panel={<ZaicodeSaipenStatusSettingsPanel />}
      className="flex w-full shrink-0"
      preferenceKey="statusStrip"
    >
      {children}
    </ZaicodeRightClickSettings>
  );
}
