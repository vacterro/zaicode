import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

// T22: the widest "used" texts a window can show; "888.8K" is wider than "1.2M" in every compact locale.
const WIDEST_USED_SAMPLES = [888, 88_800, 888_800, 8_880_000];

/**
 * T-812: the toolbar's readable context size, "43K/128K". Either side the Host
 * does not know reads as a dash (UI.md: an unknown number is a dash) instead of
 * hiding the whole indicator: a custom model without a declared context window
 * left the operator with no context size at all.
 *
 * T22: `widthCh` is the width, in monospace characters, of the widest readout
 * this window can produce ("—/1M" and "454.3K/1M" occupy the same box), so the
 * toolbar buttons beside it do not move as the session fills.
 */
export function formatContextUsageReadout(
  taskUsage: { used: number; size: number } | null,
  locale: string,
): { used: number | null; size: number | null; text: string; widthCh: number } {
  const known = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
  const used = known(taskUsage?.used);
  const size = known(taskUsage?.size);
  const usedText = used === null ? "—" : formatCompactTokenNumber(locale, used);
  const sizeText =
    size === null ? "—" : formatCompactTokenNumber(locale, size, { maximumFractionDigits: 0 });
  const text = `${usedText}/${sizeText}`;
  const widestUsed = Math.max(
    usedText.length,
    ...WIDEST_USED_SAMPLES.filter((sample) => size === null || sample <= size).map(
      (sample) => formatCompactTokenNumber(locale, sample).length,
    ),
  );
  return { used, size, text, widthCh: Math.max(text.length, widestUsed + 1 + sizeText.length) };
}
