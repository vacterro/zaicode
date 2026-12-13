import { useState, type MouseEvent, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover.js";
import { isZaicodeComboClick, nextZaicodeCombo } from "./zaicodeCombo.js";
import { type ZaicodeRightClickPrefKey } from "./zaicodeUiPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

/**
 * Small, dense controls shared by the ZAICODE right-click settings panels
 * (SLOTS, LIVE, SAIMAIL envelope, ...). One visual language: a title bar, then
 * rows of checkboxes, segmented choices and +/- steppers.
 */

/**
 * Wraps a control so that a RIGHT click opens its settings panel next to it,
 * while a left click keeps doing whatever the control does.
 *
 * SRC-151:R011 — this is the ONE place the rule lives: "right-click a button,
 * get the settings for that button". Every control that owns settings wraps
 * itself here, so the behaviour, the panel chrome and the affordance are
 * identical everywhere instead of re-implemented per button. `preferenceKey`
 * names the control in the DOM (`data-zaicode-rightclick`).
 */
export function ZaicodeRightClickSettings({
  title,
  hint,
  children,
  panel,
  side = "bottom",
  align = "start",
  className,
  preferenceKey,
  open: openProp,
  onOpenChange,
  onElementMenu,
  yieldToInner = false,
  wide = false,
}: {
  title: string;
  hint?: string;
  /** The control itself (button, chip, ...). */
  children: ReactNode;
  /** The settings panel body. */
  panel: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  className?: string;
  /** Which registered control this is (ZAICODE_RIGHT_CLICK_CONTROLS). */
  preferenceKey?: ZaicodeRightClickPrefKey;
  /** T-802: for an owner that also opens the panel itself (a menu line "Arrange this bar..."). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /**
   * T-802: a panel that holds many elements gives each one its own menu. Asked
   * first; true = handled, the panel stays shut. With Shift it is asked before
   * the element's own right-click action, so a button that uses the right
   * button for work can still be arranged.
   */
  onElementMenu?: (event: MouseEvent<HTMLDivElement>) => boolean;
  /** T-802: for a whole block: a control inside that opened a menu of its own has already answered this click. */
  yieldToInner?: boolean;
  /** For a panel of rows that carry a name and several controls each. */
  wide?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [ownOpen, setOwnOpen] = useState(false);
  const open = openProp ?? ownOpen;
  const setOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <div
          className={cn("inline-flex", className)}
          data-zaicode-rightclick={preferenceKey}
          {...(onElementMenu
            ? {
                onContextMenuCapture: (event: MouseEvent<HTMLDivElement>) => {
                  if (!event.shiftKey || !onElementMenu(event)) return;
                  event.preventDefault();
                  event.stopPropagation();
                },
              }
            : {})}
          onContextMenu={(event) => {
            // SRC-162: a right-click on a settings-owning control always opens its panel. The
            // old "opens the app menu" choice pointed at a menu a button does not have in the
            // packaged app, so picking it left the right button dead on that control.
            if (yieldToInner && event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            if (onElementMenu?.(event)) return;
            setOpen(true);
          }}
        >
          {children}
        </div>
      </PopoverAnchor>
      <PopoverContent
        side={side}
        align={align}
        className={cn(
          "gap-2 border border-[var(--zaicode-highlight,var(--color-border))] p-2 text-ui-xs",
          wide ? "w-[27rem] max-w-[calc(100vw-1rem)]" : "w-80",
        )}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-baseline justify-between gap-2 border-b border-border pb-1">
          <strong className="text-ui-sm font-normal text-foreground">{title}</strong>
          <span className="text-foreground-subtlest">{fmt("zaicode.prefControls.rightClickOpens")}</span>
        </div>
        {hint ? <p className="text-foreground-subtle">{hint}</p> : null}
        <div className="flex max-h-[70vh] flex-col gap-1.5 overflow-y-auto">{panel}</div>
      </PopoverContent>
    </Popover>
  );
}

export function ZaicodePrefCheck({
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: ReactNode;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <label
      className={cn("flex items-start gap-1.5 text-foreground cursor-pointer select-none", disabled && "opacity-50 cursor-not-allowed")}
      title={hint}
    >
      <Checkbox
        className="mt-0.5 shrink-0"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(val) => onChange(Boolean(val))}
      />
      <span className="min-w-0">
        {label}
        {hint ? <span className="block text-foreground-subtlest">{hint}</span> : null}
      </span>
    </label>
  );
}

export function ZaicodePrefSegment<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: ReactNode;
  value: T;
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className={cn("flex flex-col gap-0.5", disabled && "opacity-50")}>
      <span className="text-foreground-subtle">{label}</span>
      <div className="flex flex-wrap gap-px" role="radiogroup">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            data-zaicode-pref-value={option.value}
            disabled={disabled}
            title={option.hint}
            className={cn(
              "border px-1.5 py-px leading-4",
              value === option.value
                ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
            )}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * A segmented choice that can also hold a mix (SRC-043): click picks one,
 * Shift / Ctrl + click adds the option to the mix or takes it out
 * (zaicodeCombo.ts). Every picked option is lit.
 */
export function ZaicodePrefCombo<T extends string>({
  label,
  values,
  options,
  onChange,
  neutral,
  max,
  disabled,
}: {
  label: ReactNode;
  values: readonly T[];
  options: readonly { value: T; label: string; hint?: string }[];
  onChange: (values: T[]) => void;
  /** The option that means "nothing mixed" (Steady, Still). */
  neutral?: T;
  max?: number;
  disabled?: boolean;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const mixed = values.length > 1;
  return (
    <div className={cn("flex flex-col gap-0.5", disabled && "opacity-50")} data-zaicode-pref-combo>
      <span className="text-foreground-subtle">
        {label}
        <span className="text-foreground-subtlest">
          {fmt("zaicode.prefControls.shiftClickMixes", { count: mixed ? fmt("zaicode.prefControls.mixSuffix", { count: values.length }) : "" })}
        </span>
      </span>
      <div className="flex flex-wrap gap-px" role="group">
        {options.map((option) => {
          const on = values.includes(option.value);
          return (
            <button
              key={option.value}
              type="button"
              role="checkbox"
              aria-checked={on}
              disabled={disabled}
              title={[option.hint, fmt("zaicode.prefControls.shiftClickMix")].filter(Boolean).join("\n")}
              className={cn(
                "border px-1.5 py-px leading-4",
                on
                  ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
                  : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
              )}
              onClick={(event) =>
                onChange(
                  nextZaicodeCombo(values, option.value, isZaicodeComboClick(event), {
                    ...(neutral !== undefined ? { neutral } : {}),
                    ...(max !== undefined ? { max } : {}),
                  }),
                )
              }
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ZaicodePrefStepper({
  label,
  value,
  min,
  max,
  step = 1,
  suffix,
  format,
  onChange,
  disabled,
}: {
  label: ReactNode;
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  format?: (value: number) => string;
  onChange: (value: number) => void;
  disabled?: boolean;
}) {
  const stepClass =
    "flex h-5 w-5 items-center justify-center border border-border bg-card text-foreground hover:bg-hover disabled:opacity-40";
  const clampValue = (next: number) => Math.min(max, Math.max(min, Math.round(next / step) * step));
  return (
    <div className={cn("flex items-center justify-between gap-2", disabled && "opacity-50")}>
      <span className="text-foreground-subtle">{label}</span>
      <span className="flex items-center gap-1">
        <button
          type="button"
          className={stepClass}
          disabled={disabled || value <= min}
          onClick={() => onChange(clampValue(value - step))}
        >
          −
        </button>
        <span className="min-w-12 text-center tabular-nums text-foreground">
          {format ? format(value) : value}
          {suffix}
        </span>
        <button
          type="button"
          className={stepClass}
          disabled={disabled || value >= max}
          onClick={() => onChange(clampValue(value + step))}
        >
          +
        </button>
      </span>
    </div>
  );
}

export function ZaicodePrefHeading({ children }: { children: ReactNode }) {
  return (
    <div className="mt-1 border-t border-border pt-1 text-[10px] tracking-wide text-foreground-subtlest">
      {children}
    </div>
  );
}
