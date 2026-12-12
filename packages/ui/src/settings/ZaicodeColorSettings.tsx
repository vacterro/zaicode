import { useMemo, useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { setZaicodePalette, setZaicodePresentation, useZaicodeAppearance } from "@/zaicode/zaicodeAppearance.js";
import { ZAICODE_PRESENTATIONS } from "@/zaicode/zaicodePresentation.js";
import { generateZaicodePalette, type ZaicodeColorAdjust } from "@/zaicode/zaicodeColorMath.js";
import {
  ZAICODE_COLOR_VARIABLES,
  ZAICODE_TOKEN_GROUPS,
  canUndoZaicodeColors,
  createZaicodeCustomPalette,
  deleteZaicodeCustomPalette,
  exportZaicodePalette,
  findAnyZaicodePalette,
  importZaicodePalette,
  isZaicodeCustomPalette,
  renameZaicodeCustomPalette,
  resetZaicodeColorStudioLayer,
  resetZaicodeCustomToken,
  setZaicodeColorAdjust,
  setZaicodeColorOverride,
  setZaicodeCustomToken,
  undoZaicodeColors,
  useZaicodeColorStudio,
  zaicodeAdjustedPalette,
  type ZaicodeCustomPalette,
} from "@/zaicode/zaicodeColorStudio.js";
import { ZAICODE_PALETTES, ZAICODE_PALETTE_NONE, findZaicodePalette, type ZaicodePaletteTokens } from "@/zaicode/zaicodePalettes.js";
import { ColorField, ContrastReport, StudioPreview, StudioSection, studioButton } from "./ZaicodeColorParts.js";
import { ZaicodeDiamondSettings } from "./ZaicodeDiamondSettings.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";


/**
 * Settings -> ZAICODE -> Colors: the Color Studio (SRC-035). Pick a theme,
 * make it your own, tune every colour, shift the whole palette at once, or
 * override single app colours. Everything applies live; Undo steps back.
 */

const ADJUSTERS: readonly { key: keyof ZaicodeColorAdjust; labelId: string; min: number; max: number; unit: string }[] = [
  { key: "hue", labelId: "zaicode.settings.colourStudio.adjustHue", min: -180, max: 180, unit: "°" },
  { key: "saturation", labelId: "zaicode.settings.colourStudio.adjustSaturation", min: -100, max: 100, unit: "" },
  { key: "lightness", labelId: "zaicode.settings.colourStudio.adjustLightness", min: -50, max: 50, unit: "" },
  { key: "contrast", labelId: "zaicode.settings.colourStudio.adjustContrast", min: -50, max: 50, unit: "" },
];

function readLiveVariable(name: string): string {
  if (typeof document === "undefined") return "";
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function ZaicodeColorSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const { palette: activeSlug, presentation } = useZaicodeAppearance();
  const studio = useZaicodeColorStudio();
  const active = findAnyZaicodePalette(activeSlug);
  const own = active && isZaicodeCustomPalette(active.slug) ? (active as ZaicodeCustomPalette) : null;
  const [seed, setSeed] = useState("#D3B57A");
  const [seedDark, setSeedDark] = useState(true);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [importText, setImportText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  // Live values come from CSS; the appearance listener re-applies before this renders.
  const live = useMemo(
    () => (studio && activeSlug ? Object.fromEntries(ZAICODE_COLOR_VARIABLES.map((name) => [name, readLiveVariable(name)])) : {}),
    [studio, activeSlug],
  ) as Record<string, string>;

  const themes = [...studio.customs, ...ZAICODE_PALETTES];
  const shownTokens: ZaicodePaletteTokens | null = active ? zaicodeAdjustedPalette(active, studio).tokens : null;

  /** Editing a built-in theme first makes the operator's own copy, so built-ins never change. */
  const editToken = (key: keyof ZaicodePaletteTokens, hex: string) => {
    if (!active) return;
    let slug = active.slug;
    if (!own) {
      const copy = createZaicodeCustomPalette(active.slug);
      if (!copy) return setMessage(fmt("zaicode.settings.colourStudio.tooManyThemes"));
      slug = copy;
      setZaicodePalette(copy);
      setMessage(fmt("zaicode.settings.colourStudio.builtInCopied", { label: active.label }));
    }
    setZaicodeCustomToken(slug, key, hex);
  };

  const flash = (text: string) => setMessage(text);

  return (
    <div className="flex flex-col gap-3 text-ui-xs" data-zaicode-color-studio>
      <StudioSection title={fmt("zaicode.settings.colourStudio.interfaceStyle")} hint={fmt("zaicode.settings.colourStudio.interfaceStyleHint")}>
        <div role="radiogroup" aria-label={fmt("zaicode.settings.colourStudio.interfaceStyle")} className="flex flex-wrap gap-1">
          {ZAICODE_PRESENTATIONS.map((preset) => <button key={preset.id} type="button" role="radio" aria-checked={presentation === preset.id} title={fmt(preset.hintId)} data-zaicode-style-preset={preset.id} className={cn(studioButton, presentation === preset.id && "bg-selected")} onClick={() => setZaicodePresentation(preset.id)}>{fmt(preset.labelId)}</button>)}
        </div>
      </StudioSection>
      <StudioSection
        title={fmt("zaicode.settings.colourStudio.title")}
        hint={fmt("zaicode.settings.colourStudio.intro")}
        right={
          <button type="button" className={studioButton} disabled={!canUndoZaicodeColors()} onClick={undoZaicodeColors} title={fmt("zaicode.settings.colourStudio.stepBack")}>
            {fmt("zaicode.settings.colourStudio.undo")}
          </button>
        }
      >
        <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-1" role="radiogroup" aria-label={fmt("zaicode.colorSettings.theme")}>
          {themes.map((theme) => (
            <button
              key={theme.slug}
              type="button"
              role="radio"
              aria-checked={activeSlug === theme.slug}
              className={cn(
                "flex min-w-0 items-center gap-1 border px-1 py-0.5 text-left",
                activeSlug === theme.slug ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected" : "border-border hover:bg-hover",
              )}
              onClick={() => setZaicodePalette(theme.slug)}
              title={isZaicodeCustomPalette(theme.slug) ? fmt("zaicode.settings.colourStudio.ownTheme") : fmt("zaicode.settings.colourStudio.builtInTheme")}
            >
              {(["background", "surface", "textPrimary", "borderHighlight"] as const).map((key) => (
                <span key={key} aria-hidden className="size-3 shrink-0 border border-black/60" style={{ background: theme.tokens[key] }} />
              ))}
              <span className="min-w-0 flex-1 truncate text-foreground">
                {isZaicodeCustomPalette(theme.slug) ? "★ " : ""}
                {theme.label}
              </span>
            </button>
          ))}
          <button
            type="button"
            role="radio"
            aria-checked={activeSlug === ZAICODE_PALETTE_NONE}
            className={cn("border px-1 py-0.5 text-left", activeSlug === ZAICODE_PALETTE_NONE ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected" : "border-border hover:bg-hover")}
            onClick={() => setZaicodePalette(ZAICODE_PALETTE_NONE)}
          >
            {fmt("zaicode.settings.colourStudio.upstreamColours")}
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={studioButton}
            disabled={!active}
            onClick={() => {
              const slug = active ? createZaicodeCustomPalette(active.slug) : null;
              if (slug) {
                setZaicodePalette(slug);
                flash(fmt("zaicode.settings.colourStudio.ownCopyMade"));
              }
            }}
          >
            {fmt("zaicode.settings.colourStudio.makeOwnCopy")}
          </button>
          {own ? (
            renaming === own.slug ? (
              <input
                autoFocus
                className="w-40 border border-border bg-background px-1 text-foreground"
                defaultValue={own.label}
                onBlur={(event) => {
                  renameZaicodeCustomPalette(own.slug, event.target.value);
                  setRenaming(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                  if (event.key === "Escape") setRenaming(null);
                }}
              />
            ) : (
              <button type="button" className={studioButton} onClick={() => setRenaming(own.slug)}>
                {fmt("zaicode.settings.colourStudio.rename")}
              </button>
            )
          ) : null}
          {own ? (
            confirmDelete ? (
              <span className="flex items-center gap-1">
                <span className="text-foreground-subtle">{fmt("zaicode.settings.colourStudio.deleteConfirm", { label: own.label })}</span>
                <button
                  type="button"
                  className="border border-destructive px-1.5 text-destructive hover:bg-hover"
                  onClick={() => {
                    setZaicodePalette(own.base);
                    deleteZaicodeCustomPalette(own.slug);
                    setConfirmDelete(false);
                  }}
                >
                  {fmt("zaicode.settings.colourStudio.delete")}
                </button>
                <button type="button" className={studioButton} onClick={() => setConfirmDelete(false)}>
                  {fmt("zaicode.settings.colourStudio.keep")}
                </button>
              </span>
            ) : (
              <button type="button" className={studioButton} onClick={() => setConfirmDelete(true)}>
                {fmt("zaicode.settings.colourStudio.deleteEllipsis")}
              </button>
            )
          ) : null}
          <button
            type="button"
            className={studioButton}
            disabled={!active}
            onClick={() => {
              const json = active ? exportZaicodePalette(active.slug) : null;
              if (!json) return;
              void navigator.clipboard?.writeText(json).then(
                () => flash(fmt("zaicode.settings.colourStudio.copiedJson")),
                () => setImportText(json),
              );
            }}
          >
            {fmt("zaicode.settings.colourStudio.exportCopyJson")}
          </button>
          <span className="mx-1 h-4 border-l border-border" />
          <span className="text-foreground-subtle">{fmt("zaicode.settings.colourStudio.fromOneColour")}</span>
          <input type="color" aria-label={fmt("zaicode.settings.colourStudio.seedColour")} className="h-5 w-7 border border-border p-0" value={seed.toLowerCase()} onChange={(event) => setSeed(event.target.value)} />
          <label className="flex items-center gap-1 text-foreground cursor-pointer select-none">
            <Checkbox checked={seedDark} onCheckedChange={(val) => setSeedDark(Boolean(val))} />
            {fmt("zaicode.settings.colourStudio.dark")}
          </label>
          <button
            type="button"
            className={studioButton}
            onClick={() => {
              const slug = createZaicodeCustomPalette(ZAICODE_PALETTES[0]!.slug, `From ${seed.toUpperCase()}`, generateZaicodePalette(seed, seedDark));
              if (slug) {
                setZaicodePalette(slug);
                flash(fmt("zaicode.settings.colourStudio.seedHint"));
              }
            }}
          >
            {fmt("zaicode.settings.colourStudio.create")}
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-start gap-1">
          <textarea
            className="h-12 min-w-[240px] flex-1 border border-border bg-background px-1 font-mono text-foreground"
            placeholder={fmt("zaicode.settings.colourStudio.importPlaceholder")}
            value={importText}
            onChange={(event) => setImportText(event.target.value)}
          />
          <button
            type="button"
            className={studioButton}
            disabled={!importText.trim()}
            onClick={() => {
              const result = importZaicodePalette(importText);
              if ("error" in result) return flash(result.error);
              setZaicodePalette(result.slug);
              setImportText("");
              flash(fmt("zaicode.settings.colourStudio.imported"));
            }}
          >
            {fmt("zaicode.settings.colourStudio.import")}
          </button>
        </div>
        {message ? (
          <p role="status" className="mt-1 text-foreground">
            {message}
          </p>
        ) : null}
      </StudioSection>

      {active && shownTokens ? (
        <StudioSection
          title={fmt("zaicode.settings.colourStudio.coloursOf", { label: active.label })}
          hint={own ? fmt("zaicode.settings.colourStudio.ownHint") : fmt("zaicode.settings.colourStudio.builtInHint")}
        >
          <ContrastReport tokens={shownTokens} />
          <div className="mt-2 grid gap-3 lg:grid-cols-2">
            {ZAICODE_TOKEN_GROUPS.map((group) => (
              <div key={group.titleId} className="flex flex-col gap-1">
                <span className="border-b border-border/60 text-foreground-subtle">{fmt(group.titleId)}</span>
                {group.tokens.map((token) => {
                  const baseColor = own ? findZaicodePalette(own.base)?.tokens[token.key] : null;
                  return (
                    <div key={token.key} className="grid grid-cols-[110px_auto_1fr] items-center gap-2" title={fmt(token.hintId)}>
                      <span className="truncate text-foreground">{fmt(token.labelId)}</span>
                      <ColorField value={active.tokens[token.key]} title={fmt(token.labelId)} onChange={(hex) => editToken(token.key, hex)} />
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate text-foreground-subtlest">{fmt(token.hintId)}</span>
                        {own && baseColor && baseColor !== own.tokens[token.key] ? (
                          <button type="button" className={studioButton} title={fmt("zaicode.settings.colourStudio.backTo", { base: baseColor })} onClick={() => resetZaicodeCustomToken(own.slug, token.key)}>
                            ↺
                          </button>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </StudioSection>
      ) : null}

      <StudioSection
        title={fmt("zaicode.settings.colourStudio.shiftEverything")}
        hint={fmt("zaicode.settings.colourStudio.shiftHint")}
        right={
          <button type="button" className={studioButton} onClick={() => resetZaicodeColorStudioLayer("adjust")}>
            {fmt("zaicode.settings.colourStudio.resetShifts")}
          </button>
        }
      >
        <div className="grid grid-cols-[90px_1fr_48px] items-center gap-x-2 gap-y-1">
          {ADJUSTERS.map((adjuster) => (
            <div key={adjuster.key} className="contents">
              <span className="text-foreground-subtle">{fmt(adjuster.labelId)}</span>
              <input
                type="range"
                min={adjuster.min}
                max={adjuster.max}
                value={studio.adjust[adjuster.key]}
                aria-label={fmt(adjuster.labelId)}
                onChange={(event) => setZaicodeColorAdjust({ [adjuster.key]: Number(event.target.value) })}
                onDoubleClick={() => setZaicodeColorAdjust({ [adjuster.key]: 0 })}
              />
              <span className="text-right tabular-nums text-foreground">
                {studio.adjust[adjuster.key] > 0 ? "+" : ""}
                {studio.adjust[adjuster.key]}
                {adjuster.unit}
              </span>
            </div>
          ))}
        </div>
        <p className="mt-1 text-foreground-subtlest">{fmt("zaicode.settings.colourStudio.sliderNote")}</p>
      </StudioSection>

      <StudioSection
        title={fmt("zaicode.settings.colourStudio.singleColours")}
        hint={fmt("zaicode.settings.colourStudio.singleHint")}
        right={
          <>
            <span className="text-foreground-subtle">{fmt("zaicode.settings.colourStudio.overriddenCount", { count: Object.keys(studio.overrides).length })}</span>
            <button type="button" className={studioButton} disabled={Object.keys(studio.overrides).length === 0} onClick={() => resetZaicodeColorStudioLayer("overrides")}>
              {fmt("zaicode.settings.colourStudio.clearAll")}
            </button>
          </>
        }
      >
        <input
          className="mb-1 w-full border border-border bg-background px-1 text-foreground"
          placeholder={fmt("zaicode.settings.colourStudio.filterPlaceholder")}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="grid max-h-[320px] grid-cols-1 gap-x-4 gap-y-0.5 overflow-y-auto lg:grid-cols-2">
          {ZAICODE_COLOR_VARIABLES.filter((name) => name.toLowerCase().includes(filter.trim().toLowerCase())).map((name) => {
            const overridden = studio.overrides[name];
            return (
              <div key={name} className="grid grid-cols-[1fr_auto_auto] items-center gap-1">
                <span className={cn("truncate font-mono", overridden ? "text-foreground" : "text-foreground-subtle")} title={name}>
                  {name.replace(/^--(color-)?/, "")}
                </span>
                <ColorField value={overridden ?? live[name] ?? ""} title={name} onChange={(hex) => setZaicodeColorOverride(name, hex)} />
                <button type="button" className={cn(studioButton, !overridden && "invisible")} title={fmt("zaicode.settings.colourStudio.removeOverride")} onClick={() => setZaicodeColorOverride(name, null)}>
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      </StudioSection>

      <ZaicodeDiamondSettings />

      <StudioSection title={fmt("zaicode.settings.colourStudio.preview")} hint={fmt("zaicode.settings.colourStudio.previewNote")}>
        <StudioPreview />
      </StudioSection>
    </div>
  );
}
