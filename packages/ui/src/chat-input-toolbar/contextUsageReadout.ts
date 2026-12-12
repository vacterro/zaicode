import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

/**
 * T-812: the toolbar's readable context size, "43K/128K". Either side the Host
 * does not know reads as a dash (UI.md: an unknown number is a dash) instead of
 * hiding the whole indicator: a custom model without a declared context window
 * left the operator with no context size at all.
 */
export function formatContextUsageReadout(
  taskUsage: { used: number; size: number } | null,
  locale: string,
): { used: number | null; size: number | null; text: string } {
  const known = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
  const used = known(taskUsage?.used);
  const size = known(taskUsage?.size);
  const usedText = used === null ? "—" : formatCompactTokenNumber(locale, used);
  const sizeText =
    size === null ? "—" : formatCompactTokenNumber(locale, size, { maximumFractionDigits: 0 });
  return { used, size, text: `${usedText}/${sizeText}` };
}
