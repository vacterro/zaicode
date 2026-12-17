import { useState } from "react";
import {
  formatModelPickerValue,
  isZaicodeTrustedFreeRoute,
  parseModelPickerValue,
  ZAICODE_FALLBACK_LEVELS,
} from "@zcode/shared";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { DirectorModelSelect } from "@/zaicode/director/DirectorModelSelect.js";
import { modelChoicesFrom } from "@/zaicode/director/directorConfig.js";

/** The order after one level changed; an emptied level lets the later ones move up. */
export function withZaicodeFallbackLevel(
  chain: readonly string[],
  level: number,
  picked: string,
): string[] {
  const next = [...chain];
  next[level] = picked;
  return [...new Set(next.filter(Boolean))].slice(0, ZAICODE_FALLBACK_LEVELS);
}

/** Settings -> where work goes when its model is spent: up to three free models, first to last. */
export function ZaicodeFallbackSettings() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, number>) => intl.formatMessage({ id }, values);
  const { settings, update } = useSettings();
  const { state } = useModelSelectionServiceView(useServices().modelSelectionService);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = state.status === "ready";
  const free = ready
    ? modelChoicesFrom(state.view).filter(({ id }) => {
        const { providerId, modelId } = parseModelPickerValue(id);
        const provider = state.view.providers.find((item) => item.providerId === providerId);
        return provider && isZaicodeTrustedFreeRoute(provider, modelId);
      })
    : [];
  const chain = (settings?.zaicodeFallbackModels ?? []).map(formatModelPickerValue);
  const pick = (level: number, picked: string) => {
    setSaving(true);
    setError(null);
    const zaicodeFallbackModels = withZaicodeFallbackLevel(chain, level, picked).map(parseModelPickerValue);
    update({ zaicodeFallbackModels })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setSaving(false));
  };
  return (
    <section className="flex flex-col gap-2 border border-border bg-card p-4" data-zaicode-fallback-settings>
      <h2 className="text-ui-lg text-foreground">{fmt("zaicode.settings.fallback.title")}</h2>
      <p className="max-w-[580px] text-foreground-subtle">{fmt("zaicode.settings.fallback.hint")}</p>
      {Array.from({ length: ZAICODE_FALLBACK_LEVELS }, (_, level) => (
        <DirectorModelSelect
          key={level}
          label={fmt("zaicode.settings.fallback.level", { level: level + 1 })}
          emptyLabel={fmt("zaicode.settings.fallback.none")}
          models={free.filter(({ id }) => chain[level] === id || !chain.includes(id))}
          value={chain[level] ?? ""}
          disabled={!settings || !ready || saving || level > chain.length}
          testId={`zaicode-fallback-level-${level + 1}`}
          onPick={(picked) => pick(level, picked)}
        />
      ))}
      <p className="max-w-[580px] text-foreground-subtlest">
        {fmt(
          chain.length > 0
            ? "zaicode.settings.fallback.only"
            : ready && free.length === 0
              ? "zaicode.settings.fallback.noFree"
              : "zaicode.settings.fallback.auto",
        )}
      </p>
      {error ? <p role="alert" className="text-error">{error}</p> : null}
    </section>
  );
}
