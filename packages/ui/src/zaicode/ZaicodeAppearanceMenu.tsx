import type { ReactNode } from "react";
import { Palette } from "lucide-react";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeInterfaceLevelMenuItems } from "./ZaicodeInterfaceLevelControls.js";
import { ZaicodeScreenMenuItems, ZaicodeSizeMenuItems } from "./ZaicodeScreenMenuItems.js";
import { openZaicodeIconEditor, openZaicodeSettings } from "./zaicodeActions.js";
import {
  setZaicodeBevelRows,
  setZaicodeBevels,
  setZaicodePalette,
  setZaicodePresentation,
  useZaicodeAppearance,
} from "./zaicodeAppearance.js";
import { setZaicodeProblip, useZaicodeProblipRunning } from "./zaicodeAudio.js";
import { useZaicodeColorStudio } from "./zaicodeColorStudio.js";
import { useZaicodeInterfaceLevelState } from "./zaicodeInterfaceLevelStore.js";
import { ZAICODE_PALETTES, ZAICODE_PALETTE_NONE } from "./zaicodePalettes.js";
import { ZAICODE_PRESENTATIONS, type ZaicodePresentation } from "./zaicodePresentation.js";
import { useZaicodeProtrail } from "./protrail/zaicodeProtrailStore.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";

/**
 * T-802: the appearance menu, one line per subject with what holds now beside
 * it; each opens one short list. It used to be a single list of about forty
 * lines, taller than a laptop screen. Every entry works as before.
 */
function Group({
  id,
  label,
  current,
  children,
}: {
  id: string;
  label: string;
  current?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-zaicode-appearance-group={id}>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {current ? (
          <span className="max-w-24 truncate text-foreground-subtle">{current}</span>
        ) : null}
      </DropdownMenuSubTrigger>
      {/* The menus scroll: without the portal the submenu is cut at their edge. */}
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="max-h-[min(70vh,var(--radix-dropdown-menu-content-available-height))] w-56 max-w-[90vw] overflow-y-auto">
          {children}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

/** The palette lines, shared by the footer sub-menu and the header Theme button (SRC-051). */
export function ZaicodePaletteMenuContent() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const look = useZaicodeAppearance();
  const { customs } = useZaicodeColorStudio();
  const level = useZaicodeInterfaceLevelState((state) => state.level);
  const noMotion = useZaicodeUiPrefs((state) => state.noMotion);
  const updateUiPrefs = useZaicodeUiPrefs((state) => state.update);
  const problip = useZaicodeProblipRunning();
  const protrail = useZaicodeProtrail((state) => state.config);
  const setProtrail = useZaicodeProtrail((state) => state.set);
  const palettes = [...customs, ...ZAICODE_PALETTES];
  const presentation = ZAICODE_PRESENTATIONS.find((preset) => preset.id === look.presentation);
  const stay = (event: Event) => event.preventDefault();
  return (
    <>
      <Group
        id="themes"
        label={fmt("zaicode.appearanceMenu.themes")}
        current={palettes.find((entry) => entry.slug === look.palette)?.label}
      >
        <DropdownMenuRadioGroup value={look.palette} onValueChange={setZaicodePalette}>
          {palettes.map((candidate) => (
            <DropdownMenuRadioItem key={candidate.slug} value={candidate.slug}>
              <span
                aria-hidden
                className="size-3 shrink-0 border border-border"
                style={{ background: candidate.tokens.background }}
              />
              <span
                aria-hidden
                className="size-3 shrink-0 border border-border"
                style={{ background: candidate.tokens.textPrimary }}
              />
              {candidate.label}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuRadioItem value={ZAICODE_PALETTE_NONE}>
            {fmt("zaicode.palette.none")}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </Group>
      <Group
        id="screen"
        label={fmt("zaicode.appearanceMenu.screen")}
        current={fmt(look.crisp ? "zaicode.screenMenu.nowPixels" : "zaicode.screenMenu.nowSmooth")}
      >
        <ZaicodeScreenMenuItems />
      </Group>
      <Group
        id="density"
        label={fmt("zaicode.appearanceMenu.density")}
        current={fmt(
          look.compact ? "zaicode.screenMenu.nowCompact" : "zaicode.screenMenu.nowNormal",
        )}
      >
        <ZaicodeSizeMenuItems />
      </Group>
      <Group
        id="style"
        label={fmt("zaicode.footerMenus.interfaceStyleLabel")}
        current={presentation ? fmt(presentation.labelId) : undefined}
      >
        <DropdownMenuRadioGroup
          value={look.presentation}
          onValueChange={(value) => setZaicodePresentation(value as ZaicodePresentation)}
        >
          {ZAICODE_PRESENTATIONS.map((preset) => (
            <DropdownMenuRadioItem key={preset.id} value={preset.id} title={fmt(preset.hintId)}>
              {fmt(preset.labelId)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </Group>
      <Group id="bevels" label={fmt("zaicode.appearanceMenu.bevels")}>
        <DropdownMenuCheckboxItem
          checked={look.bevels}
          onCheckedChange={(checked) => setZaicodeBevels(checked === true)}
          onSelect={stay}
          title={fmt("zaicode.footerMenus.wintageHint")}
        >
          {fmt("zaicode.footerMenus.hardBevelsWintage")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={look.bevelRows}
          onCheckedChange={(checked) => setZaicodeBevelRows(checked === true)}
          onSelect={stay}
          title={fmt("zaicode.footerMenus.raisedRowsHint")}
        >
          {fmt("zaicode.footerMenus.bevelsOnListRows")}
        </DropdownMenuCheckboxItem>
      </Group>
      <Group id="effects" label={fmt("zaicode.appearanceMenu.effects")}>
        <DropdownMenuCheckboxItem
          checked={protrail.enabled}
          onCheckedChange={(checked) => setProtrail({ enabled: checked === true })}
          onSelect={stay}
          title={fmt("zaicode.settings.protrail.onHint")}
        >
          {fmt("settings.zaicodeProtrail.title")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={problip}
          onCheckedChange={(checked) => setZaicodeProblip({ running: checked === true })}
          onSelect={stay}
        >
          {fmt("zaicode.audio.problip")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem
          checked={noMotion}
          onCheckedChange={(checked) => updateUiPrefs({ noMotion: checked === true })}
          onSelect={stay}
          title={fmt("zaicode.settings.layout.noAnimationsHint")}
        >
          {fmt("zaicode.settings.layout.noAnimations")}
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicodeProtrail")}>
          {fmt("zaicode.appearanceMenu.openPage", { page: fmt("settings.zaicodeProtrail.title") })}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicodeSounds")}>
          {fmt("zaicode.appearanceMenu.openPage", { page: fmt("settings.zaicodeSounds.title") })}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicodeLights")}>
          {fmt("zaicode.appearanceMenu.openPage", { page: fmt("settings.zaicodeLights.title") })}
        </DropdownMenuItem>
      </Group>
      <Group
        id="layout"
        label={fmt("zaicode.appearanceMenu.layout")}
        current={level ? fmt(`zaicode.interfaceLevel.${level}`) : undefined}
      >
        <ZaicodeInterfaceLevelMenuItems />
      </Group>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicodeColors")}>
        <Palette className="size-4" />
        {fmt("zaicode.footerMenus.colorStudio")}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void openZaicodeSettings("zaicode")}>
        {fmt("zaicode.appearanceMenu.fonts")}
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void openZaicodeIconEditor()}>
        {fmt("zaicode.appearanceMenu.icons")}
      </DropdownMenuItem>
    </>
  );
}
