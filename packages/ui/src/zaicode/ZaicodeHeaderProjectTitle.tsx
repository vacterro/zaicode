import { create } from "zustand";
import { cn } from "@/components/lib/utils.js";
import { ZAICODE_CODE_FONT_OPTIONS, ZAICODE_UI_FONT_OPTIONS } from "./zaicodeAppearance.js";
import { ZaicodeFontSelect, useZaicodeSystemFonts, zaicodeFontNeedsTypedName } from "./ZaicodeFontSelect.js";
import { zaicodeProjectColor } from "./ZaicodeGroupedRowDecor.js";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodePrefStepper, ZaicodeRightClickSettings } from "./ZaicodePrefControls.js";
import { readZaicodeSetting } from "./zaicodeSettingsSnapshot.js";
import { useZaicodeSidebarPrefs } from "./zaicodeSidebarPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * The project's name in big letters in the title bar (SRC-044): the header
 * used to show only the session title ("PHASE BUILD T-124"), so with many
 * projects open you could not tell at a glance whose session it is. Where it
 * sits, font, size, weight, capitals, spacing and colour are the operator's
 * (right-click it, or Settings -> Layout & home -> Title bar).
 */

export type ZaicodeHeaderTitleAlign = "start" | "center";
export type ZaicodeHeaderTitleColor = "accent" | "text" | "project";

export interface ZaicodeHeaderTitlePrefs {
  showProject: boolean;
  align: ZaicodeHeaderTitleAlign;
  /** ZAICODE_UI_FONT_OPTIONS / ZAICODE_CODE_FONT_OPTIONS id, or "custom". */
  font: string;
  customFont: string;
  size: number;
  bold: boolean;
  uppercase: boolean;
  letterSpacing: number;
  color: ZaicodeHeaderTitleColor;
  showSession: boolean;
  sessionSize: number;
}

export const ZAICODE_HEADER_TITLE_DEFAULTS: ZaicodeHeaderTitlePrefs = {
  showProject: true,
  align: "start",
  font: "verdana",
  customFont: "",
  size: 20,
  bold: true,
  uppercase: true,
  letterSpacing: 1,
  color: "accent",
  showSession: true,
  sessionSize: 13,
};

const STORAGE_KEY = "zaicode-header-title-v1";
const FONT_OPTIONS = [...ZAICODE_UI_FONT_OPTIONS.filter((option) => option.id !== "custom"), ...ZAICODE_CODE_FONT_OPTIONS];

export function normalizeZaicodeHeaderTitlePrefs(raw: unknown): ZaicodeHeaderTitlePrefs {
  const d = ZAICODE_HEADER_TITLE_DEFAULTS;
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof ZaicodeHeaderTitlePrefs, unknown>>;
  const flag = (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback);
  const int = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
  return {
    showProject: flag(r.showProject, d.showProject),
    align: r.align === "center" ? "center" : "start",
    font: typeof r.font === "string" && (r.font === "custom" || FONT_OPTIONS.some((option) => option.id === r.font)) ? r.font : d.font,
    customFont: typeof r.customFont === "string" ? r.customFont.slice(0, 200) : d.customFont,
    size: int(r.size, 10, 40, d.size),
    bold: flag(r.bold, d.bold),
    uppercase: flag(r.uppercase, d.uppercase),
    letterSpacing: int(r.letterSpacing, 0, 8, d.letterSpacing),
    color: r.color === "text" || r.color === "project" ? r.color : "accent",
    showSession: flag(r.showSession, d.showSession),
    sessionSize: int(r.sessionSize, 10, 24, d.sessionSize),
  };
}

function load(): ZaicodeHeaderTitlePrefs {
  try {
    return normalizeZaicodeHeaderTitlePrefs(JSON.parse(readZaicodeSetting(STORAGE_KEY) ?? "null"));
  } catch {
    return normalizeZaicodeHeaderTitlePrefs(null);
  }
}

export const useZaicodeHeaderTitle = create<ZaicodeHeaderTitlePrefs & { update: (patch: Partial<ZaicodeHeaderTitlePrefs>) => void }>(
  (set, get) => ({
    ...load(),
    update: (patch) => {
      const next = normalizeZaicodeHeaderTitlePrefs({ ...get(), ...patch });
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // preference only
      }
      set(next);
    },
  }),
);

/** CSS font-family for the chosen face; empty = the interface font. */
export function zaicodeHeaderTitleFamily(prefs: Pick<ZaicodeHeaderTitlePrefs, "font" | "customFont">): string {
  // Quoted: an installed family such as "Terminus (TTF) for Windows" is not a valid bare CSS name.
  if (prefs.font === "custom") return prefs.customFont.trim() ? `${JSON.stringify(prefs.customFont.trim())}, sans-serif` : "";
  return FONT_OPTIONS.find((option) => option.id === prefs.font)?.family ?? "";
}

export function ZaicodeHeaderTitleSettingsPanel() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeHeaderTitle();
  const installed = useZaicodeSystemFonts();
  return (
    <div className="flex max-w-[480px] flex-col gap-1.5 text-ui-xs" data-zaicode-header-title-settings>
      <ZaicodePrefCheck checked={prefs.showProject} onChange={(showProject) => prefs.update({ showProject })} label={fmt("zaicode.headerTitle.showProject")} />
      <ZaicodePrefSegment
        label={fmt("zaicode.headerTitle.whereLabel")}
        value={prefs.align}
        options={[
          { value: "start", label: fmt("zaicode.headerTitle.alignStart") },
          { value: "center", label: fmt("zaicode.headerTitle.alignCenter") },
        ]}
        onChange={(align) => prefs.update({ align })}
      />
      <label className="flex items-center justify-between gap-2">
        <span className="text-foreground-subtle">{fmt("zaicode.headerTitle.fontLabel")}</span>
        <ZaicodeFontSelect
          className="min-w-0 border border-border bg-background px-1 py-0.5 text-foreground"
          presets={FONT_OPTIONS}
          id={prefs.font}
          custom={prefs.customFont}
          onChange={(choice) => prefs.update({ font: choice.id, ...(choice.custom !== undefined ? { customFont: choice.custom } : {}) })}
        />
      </label>
      {zaicodeFontNeedsTypedName(prefs.font, prefs.customFont, installed) ? (
        <input
          className="border border-border bg-background px-1 py-0.5 text-foreground"
          value={prefs.customFont}
          placeholder={fmt("zaicode.headerTitle.customFontPlaceholder")}
          onChange={(event) => prefs.update({ customFont: event.target.value })}
        />
      ) : null}
      <ZaicodePrefStepper label={fmt("zaicode.headerTitle.sizeLabel")} value={prefs.size} min={10} max={40} suffix={fmt("zaicode.headerTitle.pxSuffix")} onChange={(size) => prefs.update({ size })} />
      <ZaicodePrefStepper
        label={fmt("zaicode.headerTitle.letterSpacing")}
        value={prefs.letterSpacing}
        min={0}
        max={8}
        suffix={fmt("zaicode.headerTitle.pxSuffix")}
        onChange={(letterSpacing) => prefs.update({ letterSpacing })}
      />
      <ZaicodePrefCheck checked={prefs.bold} onChange={(bold) => prefs.update({ bold })} label={fmt("zaicode.headerTitle.bold")} />
      <ZaicodePrefCheck checked={prefs.uppercase} onChange={(uppercase) => prefs.update({ uppercase })} label={fmt("zaicode.headerTitle.capitals")} />
      <ZaicodePrefSegment
        label={fmt("zaicode.headerTitle.colourLabel")}
        value={prefs.color}
        options={[
          { value: "accent", label: fmt("zaicode.headerTitle.colourHighlight") },
          { value: "text", label: fmt("zaicode.headerTitle.colourText") },
          { value: "project", label: fmt("zaicode.headerTitle.colourProject"), hint: fmt("zaicode.headerTitle.colourProjectHint") },
        ]}
        onChange={(color) => prefs.update({ color })}
      />
      <ZaicodePrefCheck checked={prefs.showSession} onChange={(showSession) => prefs.update({ showSession })} label={fmt("zaicode.headerTitle.showSession")} />
      <ZaicodePrefStepper
        label={fmt("zaicode.headerTitle.sessionSize")}
        value={prefs.sessionSize}
        min={10}
        max={24}
        suffix={fmt("zaicode.headerTitle.pxSuffix")}
        disabled={!prefs.showSession}
        onChange={(sessionSize) => prefs.update({ sessionSize })}
      />
    </div>
  );
}

/** The big project name itself. `placement` is where the header asks to draw it. */
/** The sidebar column is collapsed, so the top overlay owns the whole header band. */
function isSidebarPanelCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--workspace-sidebar-panel-width").trim();
  if (!raw) return false;
  return Number.parseFloat(raw) <= 8;
}

export function ZaicodeHeaderProjectTitle({
  projectName,
  workspacePath,
  placement,
}: {
  projectName: string;
  workspacePath: string;
  placement: ZaicodeHeaderTitleAlign;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const prefs = useZaicodeHeaderTitle();
  const sidebarRight = useZaicodeSidebarPrefs((state) => state.sidebarsSwapped);
  if (!prefs.showProject || !projectName || prefs.align !== placement) return null;
  const family = zaicodeHeaderTitleFamily(prefs);
  const color =
    prefs.color === "project"
      ? zaicodeProjectColor(workspacePath)
      : prefs.color === "text"
        ? "var(--color-foreground)"
        : "var(--zaicode-highlight, var(--color-foreground))";
  const title = (
    // T-133: the right-click wrapper is the flex item; without min-w-0 it kept the whole name's width, so a long name
    // ran under the title-bar widgets (only "ZAI" showed, no ellipsis) and pushed the session title out.
    <ZaicodeRightClickSettings title={fmt("zaicode.headerTitle.settingsTitle")} preferenceKey="projectTitle" panel={<ZaicodeHeaderTitleSettingsPanel />} className="min-w-0 shrink">
      <span
        className={cn(
          "min-w-0 max-w-[40vw] shrink truncate leading-none [app-region:no-drag]",
          placement === "center" && "pointer-events-auto",
        )}
        style={{
          fontSize: prefs.size,
          fontWeight: prefs.bold ? 700 : 400,
          letterSpacing: prefs.letterSpacing,
          textTransform: prefs.uppercase ? "uppercase" : "none",
          color,
          ...(family ? { fontFamily: family } : {}),
        }}
        title={fmt("zaicode.headerTitle.nameTitle", { name: projectName, path: workspacePath })}
        data-zaicode-header-project=""
        data-zaicode-pixel-snap
      >
        {projectName}
      </span>
    </ZaicodeRightClickSettings>
  );
  if (placement === "start") return title;
  // SRC-070 (F): with the sidebar collapsed the top overlay is `w-fit` from x=0,
  // so there is no free band left to centre a title in -- it painted underneath
  // the toolbar buttons. The band belongs to the toolbar. The same title is
  // still in the sidebar row and the `start` placement is untouched.
  if (isSidebarPanelCollapsed()) return null;
  return (
    // SRC-051: center on the optically free band, not the header's measured
    // midpoint — the toolbar owns the sidebar-wide band on the left and the
    // caption buttons own the right inset, so inset-x-0 put the title off to
    // one side on every asymmetric window.
    <div
      className="pointer-events-none absolute top-0 z-[1] flex h-12 items-center justify-center"
      style={{
        // A collapsed sidebar leaves the toolbar `w-fit` from x=0, so the free
        // band starts after it, not at the 4px collapsed width.
        left: sidebarRight ? "8px" : "var(--zaicode-top-overlay-width, var(--workspace-sidebar-panel-width, 0px))",
        right: sidebarRight ? "max(var(--zaicode-top-overlay-width, var(--workspace-sidebar-panel-width, 0px)), var(--windows-caption-controls-right-inset, 136px))" : "var(--windows-caption-controls-right-inset, 136px)",
      }}
      data-zaicode-header-project-center=""
    >
      {title}
    </div>
  );
}
