import { isThoughtLevelSwitch, type ZCodeConfigOption, type ZCodeProvider } from "@zcode/shared";
import type { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ZaicodeComposerMenuEntry } from "@/prompt-editor/zaicodeComposerMenuEntries.js";
import { getThoughtLevelLabel } from "./thoughtLevelOptions.js";

/** T-802: the thinking level as a ⋯ menu line; null exactly where the toolbar control draws nothing. */
export function thoughtLevelMenuEntry({
  intl,
  provider,
  option,
  disabled,
  onSelect,
}: {
  intl: ReturnType<typeof useZCodeIntl>["intl"];
  provider?: ZCodeProvider;
  option: ZCodeConfigOption;
  disabled: boolean;
  onSelect: (value: string) => void;
}): ZaicodeComposerMenuEntry | null {
  const entries = option.type === "select" ? (option.options ?? []) : [];
  if (entries.length === 0 || isThoughtLevelSwitch(entries.map((entry) => entry.value)))
    return null;
  const value = String(option.currentValue ?? "");
  const current = entries.find((entry) => entry.value === value);
  const label = (entry: (typeof entries)[number]) =>
    getThoughtLevelLabel(intl, provider, option, entry);
  return {
    label: intl.formatMessage({ id: "chat.toolbar.thoughtLevel.tooltip" }),
    current: current
      ? label(current)
      : intl.formatMessage({ id: "chat.toolbar.thoughtLevel.placeholder" }),
    // One level is a fact, not a choice: the line says it and opens nothing.
    disabled: disabled || (entries.length === 1 && current !== undefined),
    value,
    options: entries.map((entry) => ({ value: entry.value, label: label(entry) })),
    onSelect,
  };
}
