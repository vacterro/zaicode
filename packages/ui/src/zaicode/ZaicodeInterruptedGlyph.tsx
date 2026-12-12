import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/** ZAICODE (SRC-044): the mark of a session cut off mid-turn -- two amber bars, never the DONE dot. */
export function ZaicodeInterruptedGlyph({ className }: { className?: string }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  return (
    <span
      className={cn("flex size-4 shrink-0 items-center justify-center gap-[2px]", className)}
      title={fmt("zaicode.interruptedGlyph.hint")}
      aria-label={fmt("zaicode.interruptedGlyph.interrupted")}
      data-zaicode-interrupted=""
    >
      <span className="h-2 w-[2px] bg-[#e0a03c]" />
      <span className="h-2 w-[2px] bg-[#e0a03c]" />
    </span>
  );
}
