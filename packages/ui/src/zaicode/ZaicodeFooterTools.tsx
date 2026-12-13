import type { ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { ZaicodeProblipButton } from "./ZaicodeAudioPanels.js";
import { isZaicodeCommonTool, useZaicodeCommonTools } from "./ZaicodeCommonTools.js";
import { useZaicodeLayoutBar } from "./ZaicodeLayoutBar.js";
import { ZaicodeLayoutBarEditor } from "./ZaicodeLayoutListEditor.js";
import { ZaicodeLayoutSurface } from "./ZaicodeLayoutSurface.js";
import { ZaicodeOverflowRow } from "./ZaicodeOverflowRow.js";
import { ZaicodePrefSegment } from "./ZaicodePrefControls.js";
import { openZaicodeSettings } from "./zaicodeActions.js";
import { useZaicodeLayout, type ZaicodeFooterToolId } from "./zaicodeLayoutPrefs.js";
import { useZaicodeProtrail } from "./protrail/zaicodeProtrailStore.js";
import { ZaicodeIcon } from "./zaicodeIconSlots.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * The sidebar footer's button row (SRC-062): "make the ProTrail on/off
 * visible next to Problip -- left click toggles, right click opens the full
 * settings -- and make the footer fully configurable: the profile can be just
 * the avatar, and the freed space takes my own buttons, as usual."
 */

export function ZaicodeProtrailFooterButton() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const enabled = useZaicodeProtrail((state) => state.config.enabled);
  const set = useZaicodeProtrail((state) => state.set);
  const title = fmt("zaicode.footerTools.protrailTitle", {
    state: fmt(enabled ? "zaicode.footerTools.onWord" : "zaicode.footerTools.offWord"),
    other: fmt(enabled ? "zaicode.footerTools.offWord" : "zaicode.footerTools.onWord"),
  });
  return (
    <ControlHintTooltip title={title} side="top">
      <button
        type="button"
        aria-label={fmt("zaicode.footerTools.protrailAria", { state: fmt(enabled ? "zaicode.footerTools.onWord" : "zaicode.footerTools.offWord") })}
        aria-pressed={enabled}
        onClick={() => set({ enabled: !enabled })}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openZaicodeSettings("zaicodeProtrail");
        }}
        className={cn(
          "flex size-8 items-center justify-center text-foreground-subtle hover:bg-hover hover:text-foreground",
          enabled && "text-[var(--color-success)]",
        )}
        data-zaicode-protrail-button={enabled ? "on" : "off"}
        data-zaicode-help="protrail"
      >
        <ZaicodeIcon slot="tool.protrail" />
      </button>
    </ControlHintTooltip>
  );
}

export function ZaicodeFooterEditor({ renameId = null }: { renameId?: string | null }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const profile = useZaicodeLayout((state) => state.footerProfile);
  const setProfile = useZaicodeLayout((state) => state.setFooterProfile);
  return (
    <div className="flex flex-col gap-2">
      <ZaicodePrefSegment
        label={fmt("zaicode.footerEditor.profileLabel")}
        value={profile}
        options={[
          { value: "full", label: fmt("zaicode.footerEditor.avatarAndName") },
          { value: "avatar", label: fmt("zaicode.footerEditor.avatarOnly"), hint: fmt("zaicode.footerEditor.avatarOnlyHint") },
        ]}
        onChange={setProfile}
      />
      <ZaicodeLayoutBarEditor bar="footer" renameId={renameId} />
    </div>
  );
}

/**
 * The row itself. `settingsButton` is the footer's own gear (it turns into
 * "back" inside Settings). With the avatar-only profile the row takes the
 * whole width and whatever does not fit moves into ⋯.
 */
export function ZaicodeFooterTools({ settingsButton }: { settingsButton: ReactNode }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const fill = useZaicodeLayout((state) => state.footerProfile === "avatar");
  const common = useZaicodeCommonTools("top");
  const render = (id: ZaicodeFooterToolId): ReactNode => {
    if (isZaicodeCommonTool(id)) return common(id);
    if (id === "problip") return <ZaicodeProblipButton key={id} />;
    if (id === "protrail") return <ZaicodeProtrailFooterButton key={id} />;
    if (id === "settings") return <span key={id} className="flex">{settingsButton}</span>;
    return null;
  };
  const { items, onPointerEnter, onPointerLeave } = useZaicodeLayoutBar<ZaicodeFooterToolId>("footer", render, { side: "top" });
  return (
    <ZaicodeLayoutSurface
      bar="footer"
      title={fmt("zaicode.footerTools.title")}
      preferenceKey="footer"
      hint={fmt("zaicode.footerTools.hint")}
      editor={(renameId) => <ZaicodeFooterEditor renameId={renameId} />}
      side="top"
      align="end"
      className={cn("items-center", fill ? "min-w-0 flex-1" : "shrink-0")}
    >
      <div className={cn("flex items-center", fill && "min-w-0 flex-1")} onPointerEnter={onPointerEnter} onPointerLeave={onPointerLeave}>
        {fill ? (
          <ZaicodeOverflowRow className="flex-1" items={items} />
        ) : (
          <div className="flex min-h-8 min-w-8 items-center gap-1.5" data-zaicode-footer-tools>
            {items.map((item) => item.node)}
          </div>
        )}
      </div>
    </ZaicodeLayoutSurface>
  );
}
