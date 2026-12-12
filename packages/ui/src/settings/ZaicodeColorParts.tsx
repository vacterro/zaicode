import { useEffect, useState, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { normalizeZaicodeHex, zaicodeContrastRatio } from "@/zaicode/zaicodeColorMath.js";
import type { ZaicodePaletteTokens } from "@/zaicode/zaicodePalettes.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** Small building blocks of the Color Studio page. */

export const studioButton = "border border-border px-1.5 leading-5 text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-50";

export function StudioSection({ title, hint, right, children }: { title: string; hint?: string; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="border border-border bg-card p-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-ui-lg text-foreground">{title}</h2>
          {hint ? <p className="text-foreground-subtle">{hint}</p> : null}
        </div>
        {right ? <div className="flex flex-wrap items-center gap-1">{right}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** Swatch + native picker + hex field; commits only valid colours, Enter or blur for typed ones. */
export function ColorField({ value, onChange, title }: { value: string; onChange: (hex: string) => void; title?: string }) {
  const { intl } = useZCodeIntl();
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const hex = normalizeZaicodeHex(draft);
    if (hex && hex !== value) onChange(hex);
    else setDraft(value);
  };
  const safe = normalizeZaicodeHex(value) ?? "#000000";
  return (
    <span className="flex items-center gap-1" title={title}>
      <input
        type="color"
        aria-label={title ?? intl.formatMessage({ id: "zaicode.settings.colour.pick" })}
        className="h-5 w-7 cursor-pointer border border-border bg-transparent p-0"
        value={safe.toLowerCase()}
        onChange={(event) => onChange(event.target.value)}
      />
      <input
        type="text"
        spellCheck={false}
        aria-label={title ? intl.formatMessage({ id: "zaicode.settings.colour.colourHex" }, { title }) : intl.formatMessage({ id: "zaicode.settings.colour.colourHex" }, { title: intl.formatMessage({ id: "zaicode.settings.protrail.colourLabel" }) })}
        className="w-[72px] border border-border bg-background px-1 font-mono text-foreground"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setDraft(value);
        }}
      />
    </span>
  );
}

const CONTRAST_PAIRS: readonly { fg: keyof ZaicodePaletteTokens; bg: keyof ZaicodePaletteTokens; labelId: string }[] = [
  { fg: "textPrimary", bg: "background", labelId: "zaicode.settings.colour.pairTextWindow" },
  { fg: "textPrimary", bg: "surface", labelId: "zaicode.settings.colour.pairTextCards" },
  { fg: "textSecondary", bg: "background", labelId: "zaicode.settings.colour.pairSecondary" },
  { fg: "textMuted", bg: "background", labelId: "zaicode.settings.colour.pairMuted" },
  { fg: "borderHighlight", bg: "background", labelId: "zaicode.settings.colour.highlight" },
  { fg: "dangerText", bg: "surface", labelId: "zaicode.settings.colour.pairError" },
];

/** Readability check: 4.5 is comfortable body text, 3 is the floor for large text and hints. */
export function ContrastReport({ tokens }: { tokens: ZaicodePaletteTokens }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1" data-zaicode-contrast-report>
      {CONTRAST_PAIRS.map((pair) => {
        const ratio = zaicodeContrastRatio(tokens[pair.fg], tokens[pair.bg]);
        const verdict = ratio >= 4.5 ? "ok" : ratio >= 3 ? "weak" : "poor";
        const pairLabel = fmt(pair.labelId);
        return (
          <span
            key={pair.labelId}
            className={cn(
              "border px-1 tabular-nums",
              verdict === "ok" ? "border-border text-foreground-subtle" : verdict === "weak" ? "border-[var(--color-warning)] text-foreground" : "border-destructive text-destructive",
            )}
            title={fmt("zaicode.settings.colour.contrastLine", { label: pairLabel, ratio: ratio.toFixed(1) })}
          >
            {verdict === "ok" ? "✓" : verdict === "weak" ? "!" : "✗"} {pairLabel} {ratio.toFixed(1)}
          </span>
        );
      })}
    </div>
  );
}

/** A small piece of ZAICODE drawn with the live app colours: every change shows here and everywhere. */
export function StudioPreview() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string) => intl.formatMessage({ id });
  return (
    <div className="grid gap-2 border border-border bg-background p-2 sm:grid-cols-2" data-zaicode-color-preview>
      <div className="flex flex-col gap-1 border border-border bg-card p-2">
        <span className="text-foreground">{fmt("zaicode.settings.colour.previewCardTitle")}</span>
        <span className="text-foreground-subtle">{fmt("zaicode.settings.colour.previewSecondary")}</span>
        <span className="text-foreground-subtlest">{fmt("zaicode.settings.colour.previewMuted")}</span>
        <span className="bg-hover px-1 text-foreground">{fmt("zaicode.settings.colour.previewHovered")}</span>
        <span className="bg-selected px-1 text-foreground">{fmt("zaicode.settings.colour.previewSelected")}</span>
        <span className="border border-[var(--zaicode-highlight,var(--color-border-hover))] px-1 text-foreground">{fmt("zaicode.settings.colour.previewHighlighted")}</span>
      </div>
      <div className="flex flex-col gap-1 p-1">
        <span className="flex gap-1">
          <span className="border border-border bg-secondary px-1.5 text-foreground">{fmt("zaicode.settings.colour.previewButton")}</span>
          <span className="bg-primary px-1.5 text-primary-foreground">{fmt("zaicode.settings.colour.previewPrimary")}</span>
        </span>
        <span className="border border-input-border bg-input px-1 text-foreground-subtle">{fmt("zaicode.settings.colour.previewInput")}</span>
        <span className="flex flex-wrap gap-1">
          <span className="border border-[var(--color-success)] px-1 text-[var(--color-success)]">{fmt("zaicode.settings.colour.previewDone")}</span>
          <span className="border border-[var(--color-warning)] px-1 text-[var(--color-warning)]">{fmt("zaicode.settings.colour.previewPending")}</span>
          <span className="border border-destructive px-1 text-destructive">{fmt("zaicode.settings.colour.previewBlocked")}</span>
        </span>
        <span className="text-[var(--color-tooltip-tag-foreground)] underline">{fmt("zaicode.settings.colour.previewLink")}</span>
        <span className="bg-popover px-1 text-popover-foreground">{fmt("zaicode.settings.colour.previewMenu")}</span>
      </div>
    </div>
  );
}
