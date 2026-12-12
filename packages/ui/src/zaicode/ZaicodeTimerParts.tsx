import { formatZaicodeTimeOfDay } from "@zcode/shared";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeSoundPicker } from "./ZaicodeSoundPicker.js";
import { ZaicodeTimeField } from "./ZaicodeTimeFields.js";
import { playZaicodeSoundFile } from "./zaicodeSoundEvents.js";
import {
  ZAICODE_TIMER_MAX_SOUND_RULES,
  type ZaicodeTimer,
  type ZaicodeTimerSoundRule,
} from "./zaicodeTimers.js";

/** Shared pieces of the Timers window (FastPrompter's timer dialog, one look). */

export function TimerButton({ className, active, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "border px-1.5 py-px leading-4 disabled:opacity-40",
        active
          ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
          : "border-border bg-card text-foreground hover:bg-hover",
        className,
      )}
    />
  );
}

export function TimerGroup({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <fieldset className={cn("flex min-w-0 flex-col gap-1.5 border border-border px-2 pb-2 pt-1", className)}>
      <legend className="px-1 text-foreground-subtle">{title}</legend>
      {children}
    </fieldset>
  );
}

export const timerInputClass = "min-w-0 border border-border bg-background px-1 py-0.5 text-foreground";

export function TimerCheck({ checked, onChange, label, title }: { checked: boolean; onChange: (checked: boolean) => void; label: string; title?: string }) {
  return (
    <label className="flex items-center gap-1.5 text-foreground cursor-pointer select-none" title={title}>
      <Checkbox checked={checked} onCheckedChange={(val) => onChange(Boolean(val))} />
      {label}
    </label>
  );
}

export function TimerVolume({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const { intl } = useZCodeIntl();
  return (
    <label className="flex items-center gap-1 text-foreground-subtle" title={intl.formatMessage({ id: "zaicode.timers.volumeTitle" })}>
      {intl.formatMessage({ id: "zaicode.timers.volShort" })}
      <input
        type="number"
        min={0}
        max={1}
        step={0.05}
        className={cn(timerInputClass, "w-16")}
        value={value.toFixed(2)}
        onChange={(event) => {
          const next = Number(event.target.value);
          if (Number.isFinite(next)) onChange(Math.max(0, Math.min(1, next)));
        }}
      />
    </label>
  );
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Epoch ms -> value of an <input type="datetime-local">. */
export function toDateTimeLocal(epoch: number): string {
  const date = new Date(epoch);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromDateTimeLocal(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5])).getTime();
}

export function minuteToTime(minute: number): string {
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

export function timeToMinute(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  return match ? Math.min(1439, Number(match[1]) * 60 + Number(match[2])) : 0;
}

export function formatTimerMoment(epoch: number): string {
  const date = new Date(epoch);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${formatZaicodeTimeOfDay(date)}`;
}

export const REPEAT_LABELS: Record<ZaicodeTimer["repeat"], string> = {
  once: "Once",
  interval: "Interval",
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
  yearly: "Yearly",
};

export const REPEAT_LABEL_IDS: Record<ZaicodeTimer["repeat"], string> = {
  once: "zaicode.timers.repeat.once",
  interval: "zaicode.timers.repeat.interval",
  daily: "zaicode.timers.repeat.daily",
  weekly: "zaicode.timers.repeat.weekly",
  monthly: "zaicode.timers.repeat.monthly",
  yearly: "zaicode.timers.repeat.yearly",
};

/** The "Notification & Sound" block: flags, colour, volume, one sound or a random pool. */
export type TimerBehavior = Pick<
  ZaicodeTimer,
  "showNotification" | "showInTopBar" | "colorMode" | "color" | "volume" | "sound" | "soundMode" | "soundRules"
>;

export function TimerBehaviorEditor({ value, onChange }: { value: TimerBehavior; onChange: (patch: Partial<TimerBehavior>) => void }) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const setRule = (index: number, patch: Partial<ZaicodeTimerSoundRule>) =>
    onChange({ soundRules: value.soundRules.map((rule, current) => (current === index ? { ...rule, ...patch } : rule)) });
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <TimerCheck checked={value.showNotification} onChange={(showNotification) => onChange({ showNotification })} label={fmt("zaicode.timers.showNotification")} />
        <TimerCheck checked={value.showInTopBar} onChange={(showInTopBar) => onChange({ showInTopBar })} label={fmt("zaicode.timers.showInTopBar")} />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <TimerCheck
          checked={value.colorMode === "temperature"}
          onChange={(heat) => onChange({ colorMode: heat ? "temperature" : "static" })}
          label={fmt("zaicode.timers.heatColour")}
          title={fmt("zaicode.timers.heatColourTitle")}
        />
        {value.colorMode === "static" ? (
          <input type="color" value={value.color} onChange={(event) => onChange({ color: event.target.value })} title={fmt("zaicode.timers.colourTitle")} />
        ) : null}
        <TimerVolume value={value.volume} onChange={(volume) => onChange({ volume })} />
      </div>
      <TimerCheck
        checked={value.soundMode === "pool"}
        onChange={(pool) =>
          onChange({
            soundMode: pool ? "pool" : "single",
            ...(pool && value.soundRules.length === 0
              ? { soundRules: [{ sound: value.sound, enabled: true, allDay: true, startMinute: 0, endMinute: 0, volume: null }] }
              : {}),
          })
        }
        label={fmt("zaicode.timers.randomPool")}
        title={fmt("zaicode.timers.randomPoolTitle")}
      />
      {value.soundMode === "single" ? (
        <div className="flex items-center gap-1">
          <ZaicodeSoundPicker className="flex-1" value={value.sound} onChange={(sound) => onChange({ sound })} previewVolume={value.volume} />
          <TimerButton onClick={() => void playZaicodeSoundFile(value.sound, { volume: value.volume, preview: true, channel: "picker" })}>{fmt("zaicode.timers.test")}</TimerButton>
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <div className="grid grid-cols-[16px_minmax(0,1fr)_28px_48px_48px_46px_24px] items-center gap-1 text-foreground-subtlest">
            <span>{fmt("zaicode.timers.poolOn")}</span>
            <span>{fmt("zaicode.timers.poolSound")}</span>
            <span title={fmt("zaicode.timers.poolAllTitle")}>{fmt("zaicode.timers.poolAll")}</span>
            <span>{fmt("zaicode.timers.poolFrom")}</span>
            <span>{fmt("zaicode.timers.poolTo")}</span>
            <span title={fmt("zaicode.timers.poolVolTitle")}>{fmt("zaicode.timers.volShort")}</span>
            <span />
            {value.soundRules.map((rule, index) => (
              <PoolRow key={index} rule={rule} timerVolume={value.volume} onChange={(patch) => setRule(index, patch)} onRemove={() => onChange({ soundRules: value.soundRules.filter((_, current) => current !== index) })} />
            ))}
          </div>
          <div className="flex gap-1">
            <TimerButton
              disabled={value.soundRules.length >= ZAICODE_TIMER_MAX_SOUND_RULES}
              onClick={() =>
                onChange({
                  soundRules: [...value.soundRules, { sound: value.sound, enabled: true, allDay: true, startMinute: 0, endMinute: 0, volume: null }],
                })
              }
            >
              {fmt("zaicode.timers.addSound")}
            </TimerButton>
            <span className="text-foreground-subtlest">{fmt("zaicode.timers.poolHelp", { max: ZAICODE_TIMER_MAX_SOUND_RULES })}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function PoolRow({
  rule,
  timerVolume,
  onChange,
  onRemove,
}: {
  rule: ZaicodeTimerSoundRule;
  timerVolume: number;
  onChange: (patch: Partial<ZaicodeTimerSoundRule>) => void;
  onRemove: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  // All day is its own switch: 00:00 is an ordinary time (midnight), never "all day" in disguise.
  return (
    <>
      <Checkbox checked={rule.enabled} onCheckedChange={(val) => onChange({ enabled: Boolean(val) })} aria-label={fmt("zaicode.timers.enableRule")} />
      <ZaicodeSoundPicker value={rule.sound} onChange={(sound) => onChange({ sound })} previewVolume={rule.volume ?? timerVolume} />
      <Checkbox
        className="justify-self-center"
        checked={rule.allDay}
        title={fmt("zaicode.timers.allDayRowTitle")}
        aria-label={fmt("zaicode.timers.allDayAria")}
        onCheckedChange={(val) => {
          const checked = Boolean(val);
          onChange(
            // An empty window (From = To) would never play: unticking All starts from 09:00–18:00.
            !checked && rule.startMinute === rule.endMinute
              ? { allDay: false, startMinute: 9 * 60, endMinute: 18 * 60 }
              : { allDay: checked },
          );
        }}
      />
      <ZaicodeTimeField minute={rule.startMinute} disabled={rule.allDay} ariaLabel={fmt("zaicode.timers.playsFrom")} onChange={(startMinute) => onChange({ startMinute })} />
      <ZaicodeTimeField minute={rule.endMinute} disabled={rule.allDay} ariaLabel={fmt("zaicode.timers.playsUntil")} onChange={(endMinute) => onChange({ endMinute })} />
      <input
        type="number"
        min={0}
        max={1}
        step={0.05}
        placeholder={fmt("zaicode.timerParts.timer")}
        className={timerInputClass}
        value={rule.volume === null ? "" : rule.volume.toFixed(2)}
        onChange={(event) => onChange({ volume: event.target.value === "" ? null : Math.max(0, Math.min(1, Number(event.target.value) || 0)) })}
      />
      <TimerButton onClick={onRemove} title={fmt("zaicode.timers.removeRowTitle")}>
        ✕
      </TimerButton>
    </>
  );
}
