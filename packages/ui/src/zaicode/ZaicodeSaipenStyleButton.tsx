import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import {
  checkSaipenStyleValue,
  SAIPEN_STYLE_CHOICES,
  SAIPEN_STYLE_PRINCIPLES,
  type SaipenStyleChoiceKey,
  type SaipenStyleKey,
  type SaipenStyleScope,
  type SaipenV1Style,
  type ZaicodeSaipen0Read,
  type ZaicodeSaipenStyleChange,
} from "@zcode/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

interface StyleBridge {
  setZaicodeSaipenStyle?(change: ZaicodeSaipenStyleChange): Promise<ZaicodeSaipen0Read>;
}

function styleBridge(): StyleBridge | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as { zcode?: StyleBridge }).zcode;
}

export function canSetZaicodeSaipenStyle(): boolean {
  return Boolean(styleBridge()?.setZaicodeSaipenStyle);
}

/** What the style row shows for `key` now (SAIPEN's merged answer). */
function effectiveValue(style: SaipenV1Style | null, key: SaipenStyleChoiceKey): string | null {
  if (!style) return null;
  return style[key];
}

const CELL =
  "h-6 border border-border px-1.5 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-50";
const CELL_ON = "border-[var(--zaicode-highlight,var(--color-warning))] bg-selected text-foreground";

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-2" data-zaicode-saipen-style-row="">
      <span className="shrink-0 text-foreground-subtle">{label}</span>
      <div className="flex min-w-0 flex-wrap justify-end gap-1">{children}</div>
    </div>
  );
}

/**
 * The composer's STYLE button: SAIPEN's agent style (`style.md`) for all
 * projects (the user file) or for this project only (the store's file). Each
 * press writes one key through the desktop host, which keeps the rest of the
 * file as it was; SAIPEN applies it from the next brief on.
 */
export function ZaicodeSaipenStyleButton({
  projectPath,
  style,
  hasProjectStore,
  disabled,
  onChanged,
}: {
  projectPath: string;
  style: SaipenV1Style | null;
  hasProjectStore: boolean;
  disabled?: boolean;
  onChanged: () => void;
}) {
  const { intl } = useZCodeIntl();
  const text = (id: string, defaultMessage: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id, defaultMessage }, values);
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<SaipenStyleScope>("user");
  const [busy, setBusy] = useState(false);
  const [maxLines, setMaxLines] = useState("");
  const [language, setLanguage] = useState("");
  useEffect(() => {
    if (!open) return;
    setMaxLines(style?.maxLines ? String(style.maxLines) : "");
    setLanguage(style?.replyLanguage ?? "");
  }, [open, style?.maxLines, style?.replyLanguage]);

  const write = async (key: SaipenStyleKey, value: string | null) => {
    const bridge = styleBridge();
    if (!bridge?.setZaicodeSaipenStyle || busy) return;
    const problem = value === null ? null : checkSaipenStyleValue(key, value);
    if (problem) {
      toast(problem, { variant: "warning" });
      return;
    }
    setBusy(true);
    try {
      await bridge.setZaicodeSaipenStyle({ projectPath, scope, key, value });
      onChanged();
    } catch (error) {
      toast(
        text("zaicode.saipenStyle.failed", "SAIPEN style was not saved: {reason}", {
          reason: error instanceof Error ? error.message : String(error),
        }),
        { variant: "warning" },
      );
    } finally {
      setBusy(false);
    }
  };

  const principles = new Set(style?.principles ?? []);
  const togglePrinciple = (name: string) => {
    const next = SAIPEN_STYLE_PRINCIPLES.filter((entry) => (entry === name ? !principles.has(entry) : principles.has(entry)));
    void write("principles", next.join(", "));
  };
  const inherit =
    scope === "project"
      ? (key: SaipenStyleKey) => (
          <button
            type="button"
            className={CELL}
            disabled={busy}
            title={text("zaicode.saipenStyle.inheritTitle", "Remove this key from the project's style.md: the user style applies")}
            onClick={() => void write(key, null)}
          >
            {text("zaicode.saipenStyle.inherit", "inherit")}
          </button>
        )
      : () => null;
  const choiceLabel: Record<SaipenStyleChoiceKey, string> = {
    implementation: text("zaicode.saipenStyle.implementation", "Implementation"),
    communication: text("zaicode.saipenStyle.communication", "Communication"),
    personality: text("zaicode.saipenStyle.personality", "Personality"),
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="flex h-6 shrink-0 items-center gap-1 border border-border px-1.5 text-ui-xs text-foreground hover:bg-hover disabled:opacity-50"
          aria-expanded={open}
          aria-label={text("zaicode.saipenStyle.aria", "SAIPEN agent style")}
          title={
            style
              ? [style.implementation, style.communication, style.personality].filter(Boolean).join(" · ")
              : text("zaicode.saipenStyle.aria", "SAIPEN agent style")
          }
          data-zaicode-saipen-style=""
        >
          <span data-zaicode-action-word>{text("zaicode.saipenStyle.word", "STYLE")}</span>
          <ChevronDown className="size-3" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" className="w-[26rem] max-w-[92vw] gap-1.5 rounded-none p-2 text-ui-xs">
        <Row label={text("zaicode.saipenStyle.scope", "Write to")}>
          <button
            type="button"
            className={`${CELL} ${scope === "user" ? CELL_ON : ""}`}
            aria-pressed={scope === "user"}
            onClick={() => setScope("user")}
            title={text("zaicode.saipenStyle.userTitle", "The user style.md: every project")}
          >
            {text("zaicode.saipenStyle.user", "all projects")}
          </button>
          <button
            type="button"
            className={`${CELL} ${scope === "project" ? CELL_ON : ""}`}
            aria-pressed={scope === "project"}
            disabled={!hasProjectStore}
            onClick={() => setScope("project")}
            title={text("zaicode.saipenStyle.projectTitle", "The project's .saipen/style.md: overrides the user style key by key")}
          >
            {text("zaicode.saipenStyle.project", "this project")}
          </button>
        </Row>
        {(Object.keys(SAIPEN_STYLE_CHOICES) as SaipenStyleChoiceKey[]).map((key) => (
          <Row key={key} label={choiceLabel[key]}>
            {SAIPEN_STYLE_CHOICES[key].map((value) => (
              <button
                key={value}
                type="button"
                className={`${CELL} ${effectiveValue(style, key) === value ? CELL_ON : ""}`}
                aria-pressed={effectiveValue(style, key) === value}
                disabled={busy}
                onClick={() => void write(key, value)}
                data-zaicode-saipen-style-value={`${key}=${value}`}
                data-zaicode-sound="saipen.mode"
              >
                {value}
              </button>
            ))}
            {inherit(key)}
          </Row>
        ))}
        <Row label={text("zaicode.saipenStyle.principles", "Principles")}>
          {SAIPEN_STYLE_PRINCIPLES.map((name) => (
            <button
              key={name}
              type="button"
              className={`${CELL} ${principles.has(name) ? CELL_ON : ""}`}
              aria-pressed={principles.has(name)}
              disabled={busy}
              onClick={() => togglePrinciple(name)}
            >
              {name}
            </button>
          ))}
          {inherit("principles")}
        </Row>
        <Row label={text("zaicode.saipenStyle.maxLines", "Max report lines")}>
          <input
            className="h-6 w-14 border border-border bg-transparent px-1 text-ui-xs tabular-nums text-foreground"
            inputMode="numeric"
            value={maxLines}
            onChange={(event) => setMaxLines(event.target.value.replace(/[^\d]/g, ""))}
            onKeyDown={(event) => {
              if (event.key === "Enter") void write("max_lines", maxLines);
            }}
          />
          <button type="button" className={CELL} disabled={busy || !maxLines} onClick={() => void write("max_lines", maxLines)}>
            {text("zaicode.saipenStyle.set", "set")}
          </button>
          {inherit("max_lines")}
        </Row>
        <Row label={text("zaicode.saipenStyle.replyLanguage", "Reply language")}>
          <input
            className="h-6 w-28 border border-border bg-transparent px-1 text-ui-xs text-foreground"
            value={language}
            placeholder={text("zaicode.saipenStyle.languageAny", "the user's")}
            onChange={(event) => setLanguage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void write("reply_language", language.trim() || null);
            }}
          />
          <button
            type="button"
            className={CELL}
            disabled={busy}
            onClick={() => void write("reply_language", language.trim() || null)}
          >
            {text("zaicode.saipenStyle.set", "set")}
          </button>
        </Row>
        {style?.warnings.length ? (
          <div className="break-words text-destructive">{style.warnings.join("\n")}</div>
        ) : null}
        <div className="break-all text-foreground-subtlest" data-zaicode-saipen-style-sources="">
          {style?.sources.length
            ? style.sources.join(" + ")
            : text("zaicode.saipenStyle.noFile", "No style.md yet: SAIPEN's defaults apply")}
        </div>
      </PopoverContent>
    </Popover>
  );
}
