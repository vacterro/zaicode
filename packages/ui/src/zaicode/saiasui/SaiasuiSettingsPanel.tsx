import { useMemo } from "react";
import { Switch } from "@/components/ui/switch.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  SAIASUI_LIMITS,
  type SaiasuiConfig,
  type SaiasuiNumericKey,
  type SaiasuiPreset,
} from "./saiasuiConfig.js";

/**
 * The SAIASUI tuning panel: one declarative spec of collapsible groups drives
 * every control, so the shipped-defaults model, the in-game settings and the
 * Settings -> ZAICODE panel all read and write the same store. Common controls
 * lead; deterministic/debug controls live in Advanced, collapsed by default.
 *
 * Labels are i18n ids (`zaicode.saimail` pattern applied to SAIASUI):
 * fields carry `labelId` (`zaicode.saiasui.field.<key>`, select fields
 * `...field.<key>.label` + `...field.<key>.<option>`), groups carry
 * `titleId` (`zaicode.saiasui.group.<id>`); the panel formats them.
 */

type Field =
  | { key: SaiasuiNumericKey; labelId: string; unit?: string; kind: "num" }
  | { key: keyof SaiasuiConfig; labelId: string; kind: "bool" }
  | { key: keyof SaiasuiConfig; labelId: string; kind: "select"; options: { value: string; labelId: string }[] };

interface Group {
  id: string;
  titleId: string;
  advanced?: boolean;
  fields: Field[];
}

const GROUPS: Group[] = [
  {
    id: "gameplay",
    titleId: "zaicode.saiasui.group.gameplay",
    fields: [
      { key: "enabled", labelId: "zaicode.saiasui.field.enabled", kind: "bool" },
      {
        key: "pacing",
        labelId: "zaicode.saiasui.field.pacing.label",
        kind: "select",
        options: [
          { value: "linear", labelId: "zaicode.saiasui.field.pacing.linear" },
          { value: "step", labelId: "zaicode.saiasui.field.pacing.step" },
        ],
      },
      { key: "initialInterval", labelId: "zaicode.saiasui.field.initialInterval", unit: "s", kind: "num" },
      { key: "minInterval", labelId: "zaicode.saiasui.field.minInterval", unit: "s", kind: "num" },
      { key: "accelRate", labelId: "zaicode.saiasui.field.accelRate", kind: "num" },
      { key: "stepAmount", labelId: "zaicode.saiasui.field.stepAmount", kind: "num" },
      { key: "targetLifetime", labelId: "zaicode.saiasui.field.targetLifetime", unit: "×", kind: "num" },
      { key: "runDuration", labelId: "zaicode.saiasui.field.runDuration", unit: "s", kind: "num" },
      { key: "hpActivateHits", labelId: "zaicode.saiasui.field.hpActivateHits", kind: "num" },
      { key: "startHp", labelId: "zaicode.saiasui.field.startHp", kind: "num" },
      { key: "maxHp", labelId: "zaicode.saiasui.field.maxHp", kind: "num" },
      { key: "hpDrain", labelId: "zaicode.saiasui.field.hpDrain", unit: "/s", kind: "num" },
      { key: "missDamage", labelId: "zaicode.saiasui.field.missDamage", unit: "HP", kind: "num" },
      { key: "targetMissDamage", labelId: "zaicode.saiasui.field.targetMissDamage", kind: "bool" },
      { key: "blankMiss", labelId: "zaicode.saiasui.field.blankMiss", kind: "bool" },
      { key: "blankDamage", labelId: "zaicode.saiasui.field.blankDamage", unit: "HP", kind: "num" },
      { key: "comboResetOnMiss", labelId: "zaicode.saiasui.field.comboResetOnMiss", kind: "bool" },
      { key: "gameOverHp", labelId: "zaicode.saiasui.field.gameOverHp", kind: "num" },
    ],
  },
  {
    id: "targets",
    titleId: "zaicode.saiasui.group.targets",
    fields: [
      { key: "targetSize", labelId: "zaicode.saiasui.field.targetSize", unit: "px", kind: "num" },
      { key: "sizeVariation", labelId: "zaicode.saiasui.field.sizeVariation", kind: "num" },
      { key: "ringSize", labelId: "zaicode.saiasui.field.ringSize", unit: "px", kind: "num" },
      { key: "ringDuration", labelId: "zaicode.saiasui.field.ringDuration", unit: "px", kind: "num" },
      { key: "movementEnabled", labelId: "zaicode.saiasui.field.movementEnabled", kind: "bool" },
      { key: "movementSpeed", labelId: "zaicode.saiasui.field.movementSpeed", kind: "num" },
      { key: "movementAmount", labelId: "zaicode.saiasui.field.movementAmount", kind: "num" },
      { key: "tinyEnabled", labelId: "zaicode.saiasui.field.tinyEnabled", kind: "bool" },
      { key: "tinyFrequency", labelId: "zaicode.saiasui.field.tinyFrequency", kind: "num" },
      { key: "tinySize", labelId: "zaicode.saiasui.field.tinySize", unit: "px", kind: "num" },
      { key: "tinyHeal", labelId: "zaicode.saiasui.field.tinyHeal", unit: "HP", kind: "num" },
    ],
  },
  {
    id: "visuals",
    titleId: "zaicode.saiasui.group.visuals",
    fields: [
      {
        key: "bodyStyle",
        labelId: "zaicode.saiasui.field.bodyStyle.label",
        kind: "select",
        options: [
          { value: "filled", labelId: "zaicode.saiasui.field.bodyStyle.filled" },
          { value: "hollow", labelId: "zaicode.saiasui.field.bodyStyle.hollow" },
        ],
      },
      {
        key: "colorMode",
        labelId: "zaicode.saiasui.field.colorMode.label",
        kind: "select",
        options: [
          { value: "highlight", labelId: "zaicode.saiasui.field.colorMode.highlight" },
          { value: "mono", labelId: "zaicode.saiasui.field.colorMode.mono" },
        ],
      },
      { key: "targetOutline", labelId: "zaicode.saiasui.field.targetOutline", kind: "bool" },
      { key: "ringVisible", labelId: "zaicode.saiasui.field.ringVisible", kind: "bool" },
      { key: "ringThickness", labelId: "zaicode.saiasui.field.ringThickness", unit: "px", kind: "num" },
      { key: "targetOpacity", labelId: "zaicode.saiasui.field.targetOpacity", kind: "num" },
      { key: "animIntensity", labelId: "zaicode.saiasui.field.animIntensity", kind: "num" },
      { key: "hitFeedback", labelId: "zaicode.saiasui.field.hitFeedback", kind: "bool" },
      { key: "missFeedback", labelId: "zaicode.saiasui.field.missFeedback", kind: "bool" },
      { key: "hudVisible", labelId: "zaicode.saiasui.field.hudVisible", kind: "bool" },
      { key: "showHp", labelId: "zaicode.saiasui.field.showHp", kind: "bool" },
      { key: "showScore", labelId: "zaicode.saiasui.field.showScore", kind: "bool" },
      { key: "showCombo", labelId: "zaicode.saiasui.field.showCombo", kind: "bool" },
      { key: "showGrade", labelId: "zaicode.saiasui.field.showGrade", kind: "bool" },
    ],
  },
  {
    id: "events",
    titleId: "zaicode.saiasui.group.events",
    fields: [
      { key: "slowEnabled", labelId: "zaicode.saiasui.field.slowEnabled", kind: "bool" },
      { key: "slowDuration", labelId: "zaicode.saiasui.field.slowDuration", unit: "s", kind: "num" },
      { key: "slowStrength", labelId: "zaicode.saiasui.field.slowStrength", kind: "num" },
      { key: "godEnabled", labelId: "zaicode.saiasui.field.godEnabled", kind: "bool" },
      { key: "godDuration", labelId: "zaicode.saiasui.field.godDuration", unit: "s", kind: "num" },
      { key: "fullEnabled", labelId: "zaicode.saiasui.field.fullEnabled", kind: "bool" },
      { key: "movingEventEnabled", labelId: "zaicode.saiasui.field.movingEventEnabled", kind: "bool" },
      { key: "eventIntervalMin", labelId: "zaicode.saiasui.field.eventIntervalMin", kind: "num" },
      { key: "eventIntervalMax", labelId: "zaicode.saiasui.field.eventIntervalMax", kind: "num" },
    ],
  },
  {
    id: "audio",
    titleId: "zaicode.saiasui.group.audio",
    fields: [
      { key: "audioEnabled", labelId: "zaicode.saiasui.field.audioEnabled", kind: "bool" },
      { key: "volume", labelId: "zaicode.saiasui.field.volume", unit: "%", kind: "num" },
      { key: "hitSound", labelId: "zaicode.saiasui.field.hitSound", kind: "bool" },
      { key: "missSound", labelId: "zaicode.saiasui.field.missSound", kind: "bool" },
      { key: "eventSound", labelId: "zaicode.saiasui.field.eventSound", kind: "bool" },
      { key: "gameOverSound", labelId: "zaicode.saiasui.field.gameOverSound", kind: "bool" },
    ],
  },
];

export const SAIASUI_SETTING_GROUPS = GROUPS;

const PRESETS: { value: SaiasuiPreset; labelId: string }[] = [
  { value: "relaxed", labelId: "zaicode.saiasui.preset.relaxed" },
  { value: "default", labelId: "zaicode.saiasui.preset.default" },
  { value: "fast", labelId: "zaicode.saiasui.preset.fast" },
  { value: "brutal", labelId: "zaicode.saiasui.preset.brutal" },
  { value: "custom", labelId: "zaicode.saiasui.preset.custom" },
];

export function SaiasuiSettingsPanel({
  config,
  onChange,
  onPreset,
  onReset,
  open,
  onToggle,
}: {
  config: SaiasuiConfig;
  onChange: (patch: Partial<SaiasuiConfig>) => void;
  onPreset: (preset: SaiasuiPreset) => void;
  onReset: () => void;
  /** Which groups are expanded. Undefined = component uses its own defaults. */
  open?: Record<string, boolean>;
  onToggle?: (id: string, next: boolean) => void;
}) {
  const { intl } = useZCodeIntl();
  const isOpen = useMemo(
    () => (id: string, advanced?: boolean) => open?.[id] ?? !advanced,
    [open],
  );
  return (
    <div className="flex flex-col gap-2 text-ui-sm" data-saiasui-panel>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.saiasui.presetLabel" })}</span>
        <select
          className="border border-border bg-input px-2 py-1 text-ui-base"
          value={config.preset}
          onChange={(event) => onPreset(event.target.value as SaiasuiPreset)}
        >
          {PRESETS.map((preset) => (
            <option key={preset.value} value={preset.value}>
              {intl.formatMessage({ id: preset.labelId })}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="ml-auto border border-border px-2 py-1"
          onClick={onReset}
        >
          {intl.formatMessage({ id: "zaicode.saiasui.resetDefaults" })}
        </button>
      </div>
      {GROUPS.map((group) => (
        <fieldset key={group.id} className="border border-border bg-card">
          <button
            type="button"
            aria-expanded={isOpen(group.id, group.advanced)}
            className="flex w-full items-center justify-between px-3 py-2 text-ui-base"
            onClick={() => onToggle?.(group.id, !isOpen(group.id, group.advanced))}
          >
            <span>{intl.formatMessage({ id: group.titleId })}</span>
            <span aria-hidden>{isOpen(group.id, group.advanced) ? "▾" : "▸"}</span>
          </button>
          {isOpen(group.id, group.advanced) ? (
            <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
              {group.fields.map((field) => (
                <FieldRow key={field.key} field={field} config={config} onChange={onChange} onReset={onReset} />
              ))}
            </div>
          ) : null}
        </fieldset>
      ))}
    </div>
  );
}

function FieldRow({
  field,
  config,
  onChange,
}: {
  field: Field;
  config: SaiasuiConfig;
  onChange: (patch: Partial<SaiasuiConfig>) => void;
  onReset: () => void;
}) {
  const { intl } = useZCodeIntl();
  if (field.kind === "bool") {
    return (
      <label className="flex items-center justify-between gap-3">
        <span>{intl.formatMessage({ id: field.labelId })}</span>
        <Switch
          checked={config[field.key] as boolean}
          onCheckedChange={(value) => onChange({ [field.key]: value } as Partial<SaiasuiConfig>)}
        />
      </label>
    );
  }
  if (field.kind === "select") {
    return (
      <label className="flex items-center justify-between gap-3">
        <span>{intl.formatMessage({ id: field.labelId })}</span>
        <select
          className="border border-border bg-input px-2 py-1 text-ui-base"
          value={config[field.key] as string}
          onChange={(event) => onChange({ [field.key]: event.target.value } as Partial<SaiasuiConfig>)}
        >
          {field.options.map((option) => (
            <option key={option.value} value={option.value}>
              {intl.formatMessage({ id: option.labelId })}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const [min, max, step] = SAIASUI_LIMITS[field.key];
  const value = config[field.key] as number;
  return (
    <label className="flex flex-col gap-1">
      <span className="flex items-center justify-between">
        <span>{intl.formatMessage({ id: field.labelId })}</span>
        <span className="tabular-nums text-foreground-subtle">
          {value}
          {field.unit ? ` ${field.unit}` : ""}
        </span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={intl.formatMessage({ id: field.labelId })}
        onChange={(event) => onChange({ [field.key]: Number(event.target.value) } as Partial<SaiasuiConfig>)}
      />
    </label>
  );
}
