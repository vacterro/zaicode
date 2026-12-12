import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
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
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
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
          ? fmt("zaicode.settings.context.followsWindow")
          : fmt("zaicode.settings.context.autoCompact", { window: Math.round(tokens / 1000) }),
      );
    } catch (error) {
      logger.warn("[settings] 更新压缩上限失败", { error: String(error) });
      toast(fmt("zaicode.settings.context.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const applyCustom = () => {
    const parsed = parseZaicodeCompactCeilingThousands(customK);
    if (!parsed.ok) {
      toast(
        parsed.reason === "not_whole"
          ? fmt("zaicode.settings.context.enterWhole")
          : fmt("zaicode.settings.context.enterRange", { min: ZAICODE_COMPACT_CEILING_MIN_TOKENS / 1000, max: ZAICODE_COMPACT_CEILING_MAX_TOKENS / 1000 }),
      );
      return;
    }
    void save(parsed.tokens);
  };

  return (
    <section className="border border-border bg-card p-4" data-zaicode-context-settings>
      <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.context.title")}</h2>
      <p className="mt-1 max-w-[620px] text-ui-xs text-foreground-subtle">
        {fmt("zaicode.contextSettings.autoCompactPlansAgainstThe")}{" "}
        <strong className="font-normal text-foreground">{fmt("zaicode.settings.context.modelWindow")}</strong> {fmt("zaicode.contextSettings.meansA1mModelIs")}
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-px" role="group" aria-label={fmt("zaicode.settings.context.compactionCeiling")}>
        {ZAICODE_COMPACT_CEILING_PRESETS.map((preset) => (
          <button
            key={preset.value}
            type="button"
            title={fmt(preset.titleId)}
            disabled={saving || !settings}
            className={cn(
              "border px-2 py-0.5 text-ui-xs",
              preset.value === ceiling
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
            )}
            onClick={() => void save(preset.value)}
          >
            {preset.value === ZAICODE_COMPACT_CEILING_MODEL_WINDOW ? fmt("zaicode.settings.contextCeiling.modelWindow") : preset.label}
          </button>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-ui-xs">
        <label className="text-foreground-subtle" htmlFor="zaicode-compact-ceiling-k">
          {fmt("zaicode.settings.context.customCeiling")}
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
          {saving ? fmt("zaicode.settings.context.saving") : fmt("zaicode.settings.context.apply")}
        </Button>
      </div>
      <p className="mt-2 text-ui-xs text-foreground-subtle">
        {fmt("zaicode.settings.context.minimumNote", { min: ZAICODE_COMPACT_CEILING_MIN_TOKENS / 1000 })}
      </p>
    </section>
  );
}
