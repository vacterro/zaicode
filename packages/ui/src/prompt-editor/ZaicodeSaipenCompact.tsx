import { ChevronsDownUp, ChevronsUpDown } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { ZaicodeComposerPartsPanel } from "@/zaicode/ZaicodeComposerPartsPanel.js";
import { ZaicodeRightClickSettings } from "@/zaicode/ZaicodePrefControls.js";
import { useZaicodeComposerPrefs } from "@/zaicode/zaicodeComposerPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** Compact <-> full; right-click lists every part of the strip. */
export function ZaicodeComposerCompactToggle() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);

  const compact = useZaicodeComposerPrefs((state) => state.compact);
  const update = useZaicodeComposerPrefs((state) => state.update);
  return (
    <ZaicodeRightClickSettings
      title={fmt("zaicode.saipenCompact.messageBox")}
      preferenceKey="composer"
      hint={fmt("zaicode.saipenCompact.messageBoxHint")}
      side="top"
      align="end"
      panel={<ZaicodeComposerPartsPanel />}
      className="shrink-0"
    >
      <button
        type="button"
        className="flex size-6 shrink-0 items-center justify-center border border-border text-foreground-subtle hover:bg-hover hover:text-foreground"
        title={
          compact
            ? fmt("zaicode.saipenCompact.fullStripTitle")
            : fmt("zaicode.saipenCompact.compactTitle")
        }
        aria-pressed={compact}
        onClick={() => update({ compact: !compact })}
        data-zaicode-compact-toggle
      >
        {compact ? (
          <ChevronsUpDown className="size-3.5" />
        ) : (
          <ChevronsDownUp className="size-3.5" />
        )}
      </button>
    </ZaicodeRightClickSettings>
  );
}

/** One status line under the strip: NEXT / THEN / LAST. */
export function ZaicodeSaipenLine({
  label,
  tag,
  text,
  strong,
}: {
  label: string;
  tag?: string;
  text: string;
  strong?: boolean;
}) {
  return (
    <div
      className="flex min-w-0 items-center gap-1.5 truncate text-foreground-subtlest"
      title={tag ? `${tag} ${text}` : text}
    >
      <span className="shrink-0 font-medium text-foreground-subtle">{label}:</span>
      {tag ? <span className="shrink-0 text-foreground-subtle">{tag}</span> : null}
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          strong ? "text-foreground" : "text-foreground-subtle",
        )}
      >
        {text}
      </span>
    </div>
  );
}
