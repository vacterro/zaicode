import type { ReactNode } from "react";
import { ZaicodePrefCheck, ZaicodePrefSegment, ZaicodePrefStepper } from "@/zaicode/ZaicodePrefControls.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  ZAICODE_HEADING_RULES,
  ZAICODE_LINE_STYLES,
  ZAICODE_LINK_UNDERLINES,
  ZAICODE_LIST_BULLETS,
  ZAICODE_LIST_NUMBERS,
  ZAICODE_TEXT_ALIGNS,
  ZAICODE_TEXT_CASES,
  ZAICODE_TEXT_DECORATIONS,
  ZAICODE_TEXT_FONTS,
  type ZaicodeSessionTextPrefs,
  type ZaicodeTextStyle,
} from "@/zaicode/zaicodeSessionTextModel.js";

/**
 * The controls of Settings -> Session text (SRC-062): one generic editor for
 * the knobs every element has (font, size, weight, italic, underline and its
 * look, colour, highlighter, letter case, spacing, space above / below) and
 * the extras of each element. "As the app" everywhere means "not changed".
 */


export function ZaicodeTextColor({
  label,
  value,
  onChange,
  fallback = "#c0b080",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  fallback?: string;
}) {
  const { intl } = useZCodeIntl();
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-foreground-subtle">{label}</span>
      <span className="flex items-center gap-1">
        <input
          type="color"
          className="h-5 w-8 cursor-pointer border border-border bg-card p-0"
          value={value || fallback}
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          className="border border-border px-1 text-foreground-subtlest hover:bg-hover hover:text-foreground disabled:opacity-40"
          disabled={!value}
          title={intl.formatMessage({ id: "zaicode.sessionText.backToThemeTitle" })}
          onClick={() => onChange("")}
        >
          {intl.formatMessage({ id: "zaicode.sessionText.theme" })}
        </button>
      </span>
    </label>
  );
}

function Select<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <label className="flex items-center justify-between gap-2">
      <span className="text-foreground-subtle">{label}</span>
      <select
        className="max-w-[60%] border border-border bg-background px-1 py-0.5 text-foreground"
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

const DECORATION_LABEL_IDS: Record<(typeof ZAICODE_TEXT_DECORATIONS)[number], string> = {
  inherit: "zaicode.sessionText.decoration.inherit",
  none: "zaicode.sessionText.decoration.none",
  solid: "zaicode.sessionText.decoration.solid",
  dotted: "zaicode.sessionText.decoration.dotted",
  dashed: "zaicode.sessionText.decoration.dashed",
  double: "zaicode.sessionText.decoration.double",
  wavy: "zaicode.sessionText.decoration.wavy",
};
const CASE_LABEL_IDS: Record<(typeof ZAICODE_TEXT_CASES)[number], string> = {
  inherit: "zaicode.sessionText.case.inherit",
  none: "zaicode.sessionText.case.none",
  uppercase: "zaicode.sessionText.case.uppercase",
  lowercase: "zaicode.sessionText.case.lowercase",
  capitalize: "zaicode.sessionText.case.capitalize",
  "small-caps": "zaicode.sessionText.case.smallCaps",
};

/** Size, spacing and margins keep 0 / -1 as "as app"; a first step lands on a sensible value. */
function optional(value: number, sentinel: number, first: number, next: number): number {
  return value === sentinel && next !== sentinel ? first : next;
}

export function ZaicodeTextStyleEditor<T extends ZaicodeTextStyle>({
  style,
  onChange,
  firstSize = 14,
  children,
}: {
  style: T;
  onChange: (patch: Partial<T>) => void;
  firstSize?: number;
  children?: ReactNode;
}) {
  const { intl } = useZCodeIntl();
  const asApp = intl.formatMessage({ id: "zaicode.sessionText.asApp" });
  const underlined = style.decoration !== "inherit" && style.decoration !== "none";
  return (
    <div className="flex flex-col gap-1.5" data-zaicode-text-style-editor>
      <Select
        label={intl.formatMessage({ id: "zaicode.sessionText.font" })}
        value={style.font}
        options={ZAICODE_TEXT_FONTS.map((font) => ({ value: font.id, label: intl.formatMessage({ id: font.labelId }) }))}
        onChange={(font) => onChange({ font } as Partial<T>)}
      />
      {style.font === "custom" ? (
        <label className="flex items-center justify-between gap-2">
          <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.sessionText.installedFontName" })}</span>
          <input
            className="w-40 border border-border bg-background px-1 py-0.5 text-foreground"
            maxLength={60}
            value={style.customFont}
            placeholder={intl.formatMessage({ id: "zaicode.sessionText.customFontPlaceholder" })}
            onChange={(event) => onChange({ customFont: event.target.value } as Partial<T>)}
          />
        </label>
      ) : null}
      <ZaicodePrefStepper
        label={intl.formatMessage({ id: "zaicode.sessionText.size" })}
        value={style.sizePx}
        min={0}
        max={72}
        format={(px) => (px === 0 ? asApp : `${px}px`)}
        onChange={(px) => onChange({ sizePx: px > 0 && px < 8 ? (style.sizePx === 0 ? firstSize : 0) : optional(style.sizePx, 0, firstSize, px) } as Partial<T>)}
      />
      <Select
        label={intl.formatMessage({ id: "zaicode.sessionText.weight" })}
        value={String(style.weight)}
        options={[
          { value: "0", label: intl.formatMessage({ id: "zaicode.sessionText.weight.asApp" }) },
          ...[300, 400, 500, 600, 700, 800, 900].map((weight) => ({
            value: String(weight),
            label: `${weight}${weight === 400 ? intl.formatMessage({ id: "zaicode.sessionText.weight.normalSuffix" }) : weight === 700 ? intl.formatMessage({ id: "zaicode.sessionText.weight.boldSuffix" }) : ""}`,
          })),
        ]}
        onChange={(weight) => onChange({ weight: Number(weight) } as Partial<T>)}
      />
      <ZaicodePrefSegment
        label={intl.formatMessage({ id: "zaicode.sessionText.italic" })}
        value={style.italic}
        options={[
          { value: "inherit", label: intl.formatMessage({ id: "zaicode.sessionText.italic.inherit" }) },
          { value: "on", label: intl.formatMessage({ id: "zaicode.sessionText.italic.on" }) },
          { value: "off", label: intl.formatMessage({ id: "zaicode.sessionText.italic.off" }) },
        ]}
        onChange={(italic) => onChange({ italic } as Partial<T>)}
      />
      <Select
        label={intl.formatMessage({ id: "zaicode.sessionText.underline" })}
        value={style.decoration}
        options={ZAICODE_TEXT_DECORATIONS.map((value) => ({ value, label: intl.formatMessage({ id: DECORATION_LABEL_IDS[value] }) }))}
        onChange={(decoration) => onChange({ decoration } as Partial<T>)}
      />
      {underlined ? (
        <>
          <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.lineColour" })} value={style.decorationColor} onChange={(decorationColor) => onChange({ decorationColor } as Partial<T>)} />
          <ZaicodePrefStepper
            label={intl.formatMessage({ id: "zaicode.sessionText.lineThickness" })}
            value={style.decorationThickness}
            min={0}
            max={6}
            format={(px) => (px === 0 ? intl.formatMessage({ id: "zaicode.sessionText.auto" }) : `${px}px`)}
            onChange={(decorationThickness) => onChange({ decorationThickness } as Partial<T>)}
          />
          <ZaicodePrefStepper
            label={intl.formatMessage({ id: "zaicode.sessionText.lineBelowBy" })}
            value={style.underlineOffset}
            min={0}
            max={12}
            format={(px) => (px === 0 ? intl.formatMessage({ id: "zaicode.sessionText.auto" }) : `${px}px`)}
            onChange={(underlineOffset) => onChange({ underlineOffset } as Partial<T>)}
          />
        </>
      ) : null}
      <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.colour" })} value={style.color} onChange={(color) => onChange({ color } as Partial<T>)} />
      <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.highlighter" })} value={style.background} fallback="#4a3a10" onChange={(background) => onChange({ background } as Partial<T>)} />
      <Select
        label={intl.formatMessage({ id: "zaicode.sessionText.letters" })}
        value={style.textCase}
        options={ZAICODE_TEXT_CASES.map((value) => ({ value, label: intl.formatMessage({ id: CASE_LABEL_IDS[value] }) }))}
        onChange={(textCase) => onChange({ textCase } as Partial<T>)}
      />
      <ZaicodePrefStepper
        label={intl.formatMessage({ id: "zaicode.sessionText.letterSpacing" })}
        value={style.letterSpacing}
        min={-10}
        max={40}
        format={(value) => (value === 0 ? asApp : `${value > 0 ? "+" : ""}${value / 100}em`)}
        onChange={(letterSpacing) => onChange({ letterSpacing } as Partial<T>)}
      />
      <ZaicodePrefStepper
        label={intl.formatMessage({ id: "zaicode.sessionText.spaceAbove" })}
        value={style.marginTop}
        min={-1}
        max={96}
        step={1}
        format={(px) => (px < 0 ? asApp : `${px}px`)}
        onChange={(px) => onChange({ marginTop: optional(style.marginTop, -1, 8, px) } as Partial<T>)}
      />
      <ZaicodePrefStepper
        label={intl.formatMessage({ id: "zaicode.sessionText.spaceBelow" })}
        value={style.marginBottom}
        min={-1}
        max={96}
        format={(px) => (px < 0 ? asApp : `${px}px`)}
        onChange={(px) => onChange({ marginBottom: optional(style.marginBottom, -1, 8, px) } as Partial<T>)}
      />
      {children}
    </div>
  );
}

/** Extras only some elements have. */
export function ZaicodeSessionTextExtras({
  element,
  prefs,
  patch,
}: {
  element: string;
  prefs: ZaicodeSessionTextPrefs;
  patch: (next: ZaicodeSessionTextPrefs) => void;
}) {
  const { intl } = useZCodeIntl();
  const asApp = intl.formatMessage({ id: "zaicode.sessionText.asApp" });
  const heading = element.startsWith("h") && element.length === 2 ? (element as keyof ZaicodeSessionTextPrefs["headings"]) : null;
  if (element === "body") {
    const body = prefs.body;
    const set = (next: Partial<typeof body>) => patch({ ...prefs, body: { ...body, ...next } });
    return (
      <div className="flex flex-col gap-1.5">
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.lineSpacing" })} value={Math.round(body.lineHeight * 20)} min={0} max={60} format={(v) => (v === 0 ? asApp : `${(v / 20).toFixed(2)}`)} onChange={(v) => set({ lineHeight: v === 0 ? 0 : Math.max(1, v / 20) })} />
        <ZaicodePrefSegment label={intl.formatMessage({ id: "zaicode.sessionText.alignment" })} value={body.align} options={ZAICODE_TEXT_ALIGNS.map((value) => ({ value, label: value === "inherit" ? intl.formatMessage({ id: "zaicode.sessionText.align.inherit" }) : intl.formatMessage({ id: "zaicode.sessionText.align." + value }) }))} onChange={(align) => set({ align })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.lineLength" })} value={body.maxWidthCh} min={0} max={200} step={10} format={(ch) => (ch === 0 ? intl.formatMessage({ id: "zaicode.sessionText.fullWidth" }) : intl.formatMessage({ id: "zaicode.sessionText.lettersCount" }, { count: ch }))} onChange={(ch) => set({ maxWidthCh: ch > 0 && ch < 40 ? 40 : ch })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.firstLineIndent" })} value={body.indentPx} min={0} max={96} step={4} format={(px) => (px === 0 ? intl.formatMessage({ id: "zaicode.sessionText.none" }) : `${px}px`)} onChange={(indentPx) => set({ indentPx })} />
        <ZaicodePrefCheck checked={body.hyphens} onChange={(hyphens) => set({ hyphens })} label={intl.formatMessage({ id: "zaicode.sessionText.hyphenate" })} />
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.selectedText" })} value={body.selection} fallback="#5a4324" onChange={(selection) => set({ selection })} />
      </div>
    );
  }
  if (heading) {
    const style = prefs.headings[heading];
    const set = (next: Partial<typeof style>) => patch({ ...prefs, headings: { ...prefs.headings, [heading]: { ...style, ...next } } });
    return (
      <div className="flex flex-col gap-1.5">
        <Select
          label={intl.formatMessage({ id: "zaicode.sessionText.lineFrame" })}
          value={style.rule}
          options={ZAICODE_HEADING_RULES.map((value) => ({ value, label: intl.formatMessage({ id: "zaicode.sessionText.rule." + value }) }))}
          onChange={(rule) => set({ rule })}
        />
        {style.rule !== "none" ? <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.lineColour" })} value={style.ruleColor} onChange={(ruleColor) => set({ ruleColor })} /> : null}
        <ZaicodePrefCheck checked={prefs.numberHeadings} onChange={(numberHeadings) => patch({ ...prefs, numberHeadings })} label={intl.formatMessage({ id: "zaicode.sessionText.numberHeadings" })} />
      </div>
    );
  }
  if (element === "link") {
    const link = prefs.link;
    const set = (next: Partial<typeof link>) => patch({ ...prefs, link: { ...link, ...next } });
    return (
      <div className="flex flex-col gap-1.5">
        <ZaicodePrefSegment label={intl.formatMessage({ id: "zaicode.sessionText.underlined" })} value={link.underline} options={ZAICODE_LINK_UNDERLINES.map((value) => ({ value, label: value === "inherit" ? intl.formatMessage({ id: "zaicode.sessionText.align.inherit" }) : intl.formatMessage({ id: "zaicode.sessionText.linkUnderline." + value }) }))} onChange={(underline) => set({ underline })} />
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.colourUnderPointer" })} value={link.hoverColor} onChange={(hoverColor) => set({ hoverColor })} />
      </div>
    );
  }
  if (element === "inlineCode") {
    const code = prefs.inlineCode;
    const set = (next: Partial<typeof code>) => patch({ ...prefs, inlineCode: { ...code, ...next } });
    return (
      <div className="flex flex-col gap-1.5">
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.frame" })} value={code.border} onChange={(border) => set({ border })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.padding" })} value={code.paddingPx} min={-1} max={12} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(paddingPx) => set({ paddingPx })} />
      </div>
    );
  }
  if (element === "quote") {
    const quote = prefs.quote;
    const set = (next: Partial<typeof quote>) => patch({ ...prefs, quote: { ...quote, ...next } });
    return (
      <div className="flex flex-col gap-1.5">
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.barColour" })} value={quote.barColor} onChange={(barColor) => set({ barColor })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.barWidth" })} value={quote.barWidthPx} min={-1} max={12} format={(px) => (px < 0 ? asApp : px === 0 ? intl.formatMessage({ id: "zaicode.sessionText.noBar" }) : `${px}px`)} onChange={(barWidthPx) => set({ barWidthPx })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.indent" })} value={quote.indentPx} min={-1} max={64} step={2} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(px) => set({ indentPx: optional(quote.indentPx, -1, 12, px) })} />
      </div>
    );
  }
  if (element === "list") {
    const list = prefs.list;
    const set = (next: Partial<typeof list>) => patch({ ...prefs, list: { ...list, ...next } });
    return (
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-col gap-1">
          <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.sessionText.bullet" })}</span>
          <div className="flex flex-wrap gap-0.5">
            {ZAICODE_LIST_BULLETS.map((bullet) => (
              <button
                key={bullet}
                type="button"
                aria-pressed={list.bullet === bullet}
                className={`min-w-6 border px-1 ${list.bullet === bullet ? "border-[var(--zaicode-highlight,var(--color-warning))] text-foreground" : "border-border text-foreground-subtle hover:bg-hover"}`}
                onClick={() => set({ bullet })}
              >
                {bullet === "default" ? asApp : bullet}
              </button>
            ))}
          </div>
        </div>
        <Select label={intl.formatMessage({ id: "zaicode.sessionText.numbers" })} value={list.numbers} options={ZAICODE_LIST_NUMBERS.map((value) => ({ value, label: ({ default: intl.formatMessage({ id: "zaicode.sessionText.asTheApp" }), decimal: intl.formatMessage({ id: "zaicode.sessionText.numbers.decimal" }), "decimal-leading-zero": intl.formatMessage({ id: "zaicode.sessionText.numbers.decimalLeadingZero" }), "lower-alpha": intl.formatMessage({ id: "zaicode.sessionText.numbers.lowerAlpha" }), "upper-alpha": intl.formatMessage({ id: "zaicode.sessionText.numbers.upperAlpha" }), "lower-roman": intl.formatMessage({ id: "zaicode.sessionText.numbers.lowerRoman" }), "upper-roman": intl.formatMessage({ id: "zaicode.sessionText.numbers.upperRoman" }) })[value] }))} onChange={(numbers) => set({ numbers })} />
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.bulletNumberColour" })} value={list.markerColor} onChange={(markerColor) => set({ markerColor })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.indent" })} value={list.indentPx} min={-1} max={64} step={2} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(px) => set({ indentPx: optional(list.indentPx, -1, 20, px) })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.gapBetweenItems" })} value={list.gapPx} min={-1} max={32} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(gapPx) => set({ gapPx })} />
      </div>
    );
  }
  if (element === "table") {
    const table = prefs.table;
    const set = (next: Partial<typeof table>) => patch({ ...prefs, table: { ...table, ...next } });
    return (
      <div className="flex flex-col gap-1.5">
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.gridLines" })} value={table.borderColor} onChange={(borderColor) => set({ borderColor })} />
        <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.headerShading" })} value={table.headerBackground} fallback="#2b2111" onChange={(headerBackground) => set({ headerBackground })} />
        <ZaicodePrefCheck checked={table.zebra} onChange={(zebra) => set({ zebra })} label={intl.formatMessage({ id: "zaicode.sessionText.zebraRows" })} />
        <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.cellPadding" })} value={table.cellPaddingPx} min={-1} max={24} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(cellPaddingPx) => set({ cellPaddingPx })} />
      </div>
    );
  }
  return null;
}

export function ZaicodeRuleEditor({ prefs, patch }: { prefs: ZaicodeSessionTextPrefs; patch: (next: ZaicodeSessionTextPrefs) => void }) {
  const { intl } = useZCodeIntl();
  const asApp = intl.formatMessage({ id: "zaicode.sessionText.asApp" });
  const hr = prefs.rule;
  const set = (next: Partial<typeof hr>) => patch({ ...prefs, rule: { ...hr, ...next } });
  return (
    <div className="flex flex-col gap-1.5">
      <ZaicodePrefSegment label={intl.formatMessage({ id: "zaicode.sessionText.line" })} value={hr.style} options={ZAICODE_LINE_STYLES.map((value) => ({ value, label: intl.formatMessage({ id: "zaicode.sessionText.lineStyle." + value }) }))} onChange={(style) => set({ style })} />
      <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.colour" })} value={hr.color} onChange={(color) => set({ color })} />
      <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.thickness" })} value={hr.thicknessPx} min={0} max={8} format={(px) => (px === 0 ? asApp : `${px}px`)} onChange={(thicknessPx) => set({ thicknessPx })} />
      <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.spaceAround" })} value={hr.marginPx} min={-1} max={96} step={2} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(px) => set({ marginPx: optional(hr.marginPx, -1, 16, px) })} />
    </div>
  );
}

/**
 * The user's own messages (Wave 2): Default means the operator's text follows
 * the shared Session text theme, Separate gives them their own values, which
 * are the same style schema an agent element uses plus the bubble's own
 * frame, rounding and padding.
 */
export function ZaicodeUserTextEditor({
  prefs,
  patch,
}: {
  prefs: ZaicodeSessionTextPrefs;
  patch: (next: ZaicodeSessionTextPrefs) => void;
}) {
  const { intl } = useZCodeIntl();
  const asApp = intl.formatMessage({ id: "zaicode.sessionText.asApp" });
  const user = prefs.userMessage;
  const set = (next: Partial<typeof user>) => patch({ ...prefs, userMessage: { ...user, ...next } });
  const setStyle = (next: Partial<typeof user.style>) => set({ style: { ...user.style, ...next } });
  return (
    <div className="flex flex-col gap-1.5" data-zaicode-user-text-editor>
      <ZaicodePrefSegment
        label={intl.formatMessage({ id: "zaicode.sessionText.yourMessages" })}
        value={user.mode}
        options={[
          { value: "default", label: intl.formatMessage({ id: "zaicode.sessionText.mode.default" }) },
          { value: "separate", label: intl.formatMessage({ id: "zaicode.sessionText.mode.separate" }) },
        ]}
        onChange={(mode) => set({ mode })}
      />
      <p className="text-foreground-subtlest">
        {user.mode === "default"
          ? intl.formatMessage({ id: "zaicode.sessionText.mode.defaultNote" })
          : intl.formatMessage({ id: "zaicode.sessionText.mode.separateNote" })}
      </p>
      {user.mode === "separate" ? (
        <>
          <ZaicodeTextStyleEditor style={user.style} firstSize={15} onChange={setStyle}>
            <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.lineSpacing" })} value={Math.round(user.style.lineHeight * 20)} min={0} max={60} format={(v) => (v === 0 ? asApp : `${(v / 20).toFixed(2)}`)} onChange={(v) => setStyle({ lineHeight: v === 0 ? 0 : Math.max(1, v / 20) })} />
            <ZaicodePrefSegment label={intl.formatMessage({ id: "zaicode.sessionText.alignment" })} value={user.style.align} options={ZAICODE_TEXT_ALIGNS.map((value) => ({ value, label: value === "inherit" ? asApp : intl.formatMessage({ id: "zaicode.sessionText.align." + value }) }))} onChange={(align) => setStyle({ align })} />
            <ZaicodeTextColor label={intl.formatMessage({ id: "zaicode.sessionText.bubbleFrame" })} value={user.style.borderColor} onChange={(borderColor) => setStyle({ borderColor })} />
            <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.frameWidth" })} value={user.style.borderWidthPx} min={-1} max={12} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(borderWidthPx) => setStyle({ borderWidthPx })} />
            <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.cornerRounding" })} value={user.style.borderRadiusPx} min={-1} max={48} step={2} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(borderRadiusPx) => setStyle({ borderRadiusPx: optional(user.style.borderRadiusPx, -1, 2, borderRadiusPx) })} />
            <ZaicodePrefStepper label={intl.formatMessage({ id: "zaicode.sessionText.paddingInside" })} value={user.style.paddingPx} min={-1} max={48} step={2} format={(px) => (px < 0 ? asApp : `${px}px`)} onChange={(paddingPx) => setStyle({ paddingPx: optional(user.style.paddingPx, -1, 8, paddingPx) })} />
          </ZaicodeTextStyleEditor>
        </>
      ) : null}
    </div>
  );
}
