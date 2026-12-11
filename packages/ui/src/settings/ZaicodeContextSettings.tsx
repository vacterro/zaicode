import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import {
  ZAICODE_COMPACT_CEILING_MAX_TOKENS,
  ZAICODE_COMPACT_CEILING_MIN_TOKENS,
  ZAICODE_COMPACT_CEILING_MODEL_WINDOW,
  ZAICODE_COMPACT_CEILING_PRESETS,
  isZaicodeCompactCeilingPreset,
  parseZaicodeCompactCeilingThousands,
} from "./zaicodeContextCeilingOptions.js";

/**
 * T-583 / SRC-423: the compaction ceiling is an operator choice, not a hidden 200k product
 * cap. Unset (or the explicit 0 preset) means "follow the model's own context window"; an
 * explicit ceiling only lowers it. The agent side owns the behaviour and reads the value at
 * spawn, so this screen writes the setting and renders the current choice honestly.
 */
export function ZaicodeContextSettings() {
  const { settings, update } = useSettings();
  const [customK, setCustomK] = useState("");
  const [saving, setSaving] = useState(false);

  const ceiling = settings?.compactContextCeilingTokens ?? ZAICODE_COMPACT_CEILING_MODEL_WINDOW;
  const isPreset = isZaicodeCompactCeilingPreset(ceiling);

  useEffect(() => {
    // A custom ceiling is shown in thousands so the input stays readable; presets leave it empty.
    setCustomK(isPreset ? "" : String(ceiling / 1000));
  }, [ceiling, isPreset]);

  const save = async (tokens: number) => {
    setSaving(true);
    try {
      await update({ compactContextCeilingTokens: tokens });
      toast(
        tokens === ZAICODE_COMPACT_CEILING_MODEL_WINDOW
          ? "Compaction now follows the model's own context window."
          : `Auto-compact now plans for a ${Math.round(tokens / 1000)}k window.`,
      );
    } catch (error) {
      logger.warn("[settings] 更新压缩上限失败", { error: String(error) });
      toast("Could not save the compaction ceiling.");
    } finally {
      setSaving(false);
    }
  };

  const applyCustom = () => {
    const parsed = parseZaicodeCompactCeilingThousands(customK);
    if (!parsed.ok) {
      toast(
        parsed.reason === "not_whole"
          ? "Enter a whole number of thousand tokens."
          : `Enter a whole number from ${ZAICODE_COMPACT_CEILING_MIN_TOKENS / 1000} to ${ZAICODE_COMPACT_CEILING_MAX_TOKENS / 1000} (thousand tokens).`,
      );
      return;
    }
    void save(parsed.tokens);
  };

  return (
    <section className="border border-border bg-card p-4" data-zaicode-context-settings>
      <h2 className="text-ui-lg text-foreground">Context &amp; compaction</h2>
      <p className="mt-1 max-w-[620px] text-ui-xs text-foreground-subtle">
        Auto-compact plans against the model&apos;s configured context window. An explicit
        ceiling can lower that window for economy; it never raises it. Leaving this on{" "}
        <strong className="font-normal text-foreground">Model window</strong> means a 1M model
        is allowed to use its 1M window. The agent reads it at start, so a change applies to the
        next agent process.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-px" role="group" aria-label="Compaction ceiling">
        {ZAICODE_COMPACT_CEILING_PRESETS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            title={preset.title}
            disabled={saving || !settings}
            className={cn(
              "border px-2 py-0.5 text-ui-xs",
              preset.value === ceiling
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
            )}
            onClick={() => void save(preset.value)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-ui-xs">
        <label className="text-foreground-subtle" htmlFor="zaicode-compact-ceiling-k">
          Custom ceiling (thousand tokens)
        </label>
        <input
          id="zaicode-compact-ceiling-k"
          type="number"
          min={ZAICODE_COMPACT_CEILING_MIN_TOKENS / 1000}
          max={ZAICODE_COMPACT_CEILING_MAX_TOKENS / 1000}
          step={1}
          className="w-24 border border-border bg-background px-1 py-0.5 text-foreground"
          value={customK}
          placeholder="200"
          disabled={saving || !settings}
          onChange={(event) => setCustomK(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              applyCustom();
            }
          }}
        />
        <Button size="sm" variant="outline" disabled={saving || !settings} onClick={applyCustom}>
          {saving ? "Saving…" : "Apply"}
        </Button>
      </div>
      <p className="mt-2 text-ui-xs text-foreground-subtle">
        Minimum {ZAICODE_COMPACT_CEILING_MIN_TOKENS / 1000}k. Press Enter or Apply to save a custom value.
      </p>
    </section>
  );
}
