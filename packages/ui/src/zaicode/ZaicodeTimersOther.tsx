import { useState } from "react";
import { cn } from "@/components/lib/utils.js";
import { formatZaicodeRemaining } from "./zaicodeTimers.js";
import {
  formatZaicodeIntervalLength,
  newZaicodeIntervalRule,
  zaicodeIntervalNotice,
  zaicodeIntervalWhen,
  ZAICODE_INTERVAL_DEFAULT_RULE,
  ZAICODE_INTERVAL_PRESETS,
  type ZaicodeIntervalRule,
} from "./zaicodeIntervalRules.js";
import {
  acknowledgeZaicodeProductivity,
  applyZaicodeProductivityDurations,
  describeZaicodeProductivity,
  formatZaicodeClock,
  resetZaicodeProductivity,
  skipZaicodeProductivityPhase,
  toggleZaicodeProductivity,
  zaicodeProductivityProgress,
} from "./zaicodeProductivity.js";
import { readZaicodeTempTimer, useZaicodeTimers } from "./zaicodeTimerStore.js";
import { ZaicodeSoundPicker } from "./ZaicodeSoundPicker.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { playZaicodeSoundFile } from "./zaicodeSoundEvents.js";
import { useNowTick } from "./ZaicodeTimersAlarms.js";
import { ZaicodeTimeField } from "./ZaicodeTimeFields.js";
import {
  TimerButton,
  TimerCheck,
  TimerGroup,
  timerInputClass,
  TimerVolume,
} from "./ZaicodeTimerParts.js";

const test = (sound: string, volume: number) => void playZaicodeSoundFile(sound, { volume, preview: true, channel: "picker" });

// ---------------------------------------------------------------------------
// Interval reminders
// ---------------------------------------------------------------------------

export function ZaicodeIntervalTab() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const store = useZaicodeTimers();
  const rules = store.intervalRules;
  const [selectedId, setSelectedId] = useState<string | null>(rules[0]?.id ?? null);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const selected = rules.find((rule) => rule.id === selectedId) ?? null;
  const update = (patch: Partial<ZaicodeIntervalRule>) => {
    if (!selected) return;
    store.setIntervalRules(rules.map((rule) => (rule.id === selected.id ? { ...rule, ...patch } : rule)));
  };
  const move = (direction: -1 | 1) => {
    const index = rules.findIndex((rule) => rule.id === selectedId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= rules.length) return;
    const next = [...rules];
    [next[index], next[target]] = [next[target]!, next[index]!];
    store.setIntervalRules(next);
  };
  return (
    <div className="grid grid-cols-[1fr_1.2fr] gap-2">
      <TimerGroup title={fmt("zaicode.timers.periodicTitle")}>
        <div className="max-h-[220px] min-h-[120px] overflow-y-auto border border-border bg-background">
          {rules.length === 0 ? <div className="px-1 text-foreground-subtlest">{fmt("zaicode.timers.noReminders")}</div> : null}
          {rules.map((rule) => (
            <button
              key={rule.id}
              type="button"
              className={cn("grid w-full grid-cols-[30px_1fr_auto] gap-1 px-1 text-left hover:bg-hover", rule.id === selectedId && "bg-selected")}
              onClick={() => setSelectedId(rule.id)}
            >
              <span className={rule.enabled ? "text-[#8fd46a]" : "text-foreground-subtlest"}>{fmt(rule.enabled ? "zaicode.automationStatus.onWord" : "zaicode.automationStatus.offWord")}</span>
              <span className="truncate text-foreground">{rule.name}</span>
              <span className="text-right tabular-nums text-foreground-subtle">{zaicodeIntervalWhen(rule, fmt)}</span>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-1">
          <TimerButton
            onClick={() => {
              const rule = newZaicodeIntervalRule();
              store.setIntervalRules([...rules, rule]);
              setSelectedId(rule.id);
            }}
          >
            {fmt("zaicode.timers.new")}
          </TimerButton>
          <TimerButton disabled={!selected} onClick={() => selected && store.setIntervalRules(rules.filter((rule) => rule.id !== selected.id))}>{fmt("zaicode.timers.delete")}</TimerButton>
          <TimerButton disabled={!selected} onClick={() => move(-1)} title={fmt("zaicode.timers.higherPriorityTitle")}>▲</TimerButton>
          <TimerButton disabled={!selected} onClick={() => move(1)} title={fmt("zaicode.timers.lowerPriorityTitle")}>▼</TimerButton>
          <TimerButton title={fmt("zaicode.timers.defaultsTitle")} onClick={() => store.setIntervalRules([{ ...ZAICODE_INTERVAL_DEFAULT_RULE }])}>{fmt("zaicode.timers.defaults")}</TimerButton>
          <TimerButton active={presetsOpen} onClick={() => setPresetsOpen((open) => !open)}>{fmt("zaicode.timers.presetsEllipsis")}</TimerButton>
        </div>
        {presetsOpen ? (
          <div className="flex flex-col gap-px border border-border p-1">
            {ZAICODE_INTERVAL_PRESETS.map((preset) => (
              <TimerButton
                key={preset.id}
                className="text-left"
                onClick={() => {
                  const next = preset.rules();
                  store.setIntervalRules(next);
                  setSelectedId(next[0]?.id ?? null);
                  setPresetsOpen(false);
                }}
              >
                {fmt(preset.labelId)}
              </TimerButton>
            ))}
          </div>
        ) : null}
      </TimerGroup>
      <TimerGroup title={fmt("zaicode.timers.intervalConfigTitle")}>
        {selected ? (
          <>
            <div className="flex items-center gap-1">
              <input className={cn(timerInputClass, "flex-1")} value={selected.name} placeholder={fmt("zaicode.timers.everyNewHourPlaceholder")} onChange={(event) => update({ name: event.target.value })} />
              <TimerCheck checked={selected.enabled} onChange={(enabled) => update({ enabled })} label={fmt("zaicode.timers.enabled")} />
            </div>
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-foreground-subtle">{fmt("zaicode.timers.everyLabel")}</span>
              <input type="number" min={1} className={cn(timerInputClass, "w-16")} value={selected.minutes} onChange={(event) => update({ minutes: Math.max(1, Number(event.target.value) || 1) })} />
              <span className="text-foreground-subtle">{fmt("zaicode.timers.minutesUnit")}</span>
              {[15, 30, 45, 60, 90, 120, 240].map((minutes) => (
                <TimerButton key={minutes} active={selected.minutes === minutes} onClick={() => update({ minutes })}>
                  {minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`}
                </TimerButton>
              ))}
            </div>
            <div className="flex gap-1">
              <TimerButton active={selected.alignMode === "clock"} onClick={() => update({ alignMode: "clock" })} title={fmt("zaicode.timers.onTheClockTitle")}>
                {fmt("zaicode.timers.onTheClock")}
              </TimerButton>
              <TimerButton active={selected.alignMode === "elapsed"} onClick={() => update({ alignMode: "elapsed", lastFired: 0 })} title={fmt("zaicode.timers.everyNMinutesTitle")}>
                {fmt("zaicode.timers.everyNMinutes")}
              </TimerButton>
            </div>
            <span className="text-foreground-subtlest">
              {selected.alignMode === "clock"
                ? fmt("zaicode.timers.ringsClockLine", { when: zaicodeIntervalWhen(selected, fmt), title: zaicodeIntervalNotice(selected, new Date(2026, 0, 1, 14, 0), fmt).title })
                : fmt("zaicode.timers.ringsElapsedLine", { length: formatZaicodeIntervalLength(selected.minutes, fmt), title: zaicodeIntervalNotice(selected, new Date(), fmt).title })}
            </span>
            <div className="flex flex-wrap items-center gap-1">
              <TimerCheck checked={selected.allDay} onChange={(allDay) => update({ allDay })} label={fmt("zaicode.timers.allDay247")} />
              <span className={cn("text-foreground-subtle", selected.allDay && "opacity-40")}>{fmt("zaicode.timers.poolFrom")}</span>
              <ZaicodeTimeField minute={selected.startMinute} disabled={selected.allDay} ariaLabel={fmt("zaicode.timers.remindsFrom")} onChange={(startMinute) => update({ startMinute })} />
              <span className={cn("text-foreground-subtle", selected.allDay && "opacity-40")}>{fmt("zaicode.timers.poolTo")}</span>
              <ZaicodeTimeField minute={selected.endMinute} disabled={selected.allDay} ariaLabel={fmt("zaicode.timers.remindsUntil")} onChange={(endMinute) => update({ endMinute })} />
            </div>
            <div className="flex items-center gap-1">
              <ZaicodeSoundPicker className="flex-1" value={selected.sound} onChange={(sound) => update({ sound })} previewVolume={selected.volume} />
              <TimerVolume value={selected.volume} onChange={(volume) => update({ volume })} />
              <TimerButton onClick={() => test(selected.sound, selected.volume)}>{fmt("zaicode.timers.test")}</TimerButton>
            </div>
            <div className="flex flex-wrap gap-x-3">
              <TimerCheck checked={selected.showNotification} onChange={(showNotification) => update({ showNotification })} label={fmt("zaicode.timers.showNotificationCard")} />
              <TimerCheck checked={selected.showInTopBar} onChange={(showInTopBar) => update({ showInTopBar })} label={fmt("zaicode.timers.showInTopBar")} />
            </div>
            <span className="text-foreground-subtlest">{fmt("zaicode.timers.changesApplyAtOnce")}</span>
          </>
        ) : (
          <span className="text-foreground-subtlest">{fmt("zaicode.timers.selectReminderLeft")}</span>
        )}
      </TimerGroup>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Temp Timer
// ---------------------------------------------------------------------------

export function ZaicodeTempTab() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const store = useZaicodeTimers();
  const now = useNowTick();
  const temp = store.temp;
  const live = readZaicodeTempTimer(store.timers);
  return (
    <div className="grid grid-cols-2 gap-2">
      <TimerGroup title={fmt("zaicode.timers.tempTitle")}>
        <input className={timerInputClass} value={temp.name} placeholder={fmt("zaicode.timers.tempNamePlaceholder")} onChange={(event) => store.setTemp({ name: event.target.value })} />
        <input className={timerInputClass} value={temp.description} placeholder={fmt("zaicode.timers.tempDescPlaceholder")} onChange={(event) => store.setTemp({ description: event.target.value })} />
        <span className="text-foreground-subtle">{fmt("zaicode.timers.addNow")}</span>
        <div className="grid grid-cols-6 gap-px">
          {[1, 5, 10, 15, 30, 60].map((minutes) => (
            <TimerButton key={minutes} title={fmt("zaicode.timers.addMinutesTitle", { minutes })} onClick={() => store.addTempTimer(minutes)}>
              +{minutes}m
            </TimerButton>
          ))}
        </div>
        <label className="flex items-center gap-1 text-foreground-subtle" title={fmt("zaicode.timers.defaultAddTitle")}>
          {fmt("zaicode.timers.defaultAdd")}
          <input type="number" min={1} className={cn(timerInputClass, "w-16")} value={temp.incrementMinutes} onChange={(event) => store.setTemp({ incrementMinutes: Number(event.target.value) || 1 })} />
          {fmt("zaicode.timers.minutesUnit")}
        </label>
        <TimerCheck checked={temp.deleteAfterFire} onChange={(deleteAfterFire) => store.setTemp({ deleteAfterFire })} label={fmt("zaicode.timers.deleteAfterFire")} />
        <div className="border border-border bg-background px-1.5 py-1 text-ui-sm tabular-nums text-foreground" data-zaicode-temp-status>
          {live ? fmt("zaicode.timers.tempStatusRunning", { name: live.name, rest: live.fired ? fmt("zaicode.timers.tempDone") : formatZaicodeRemaining((live.target - now) / 1000) }) : fmt("zaicode.timers.tempNoneRunning")}
        </div>
        <div className="flex gap-1">
          <TimerButton active onClick={() => store.addTempTimer()}>{fmt("zaicode.timers.tempStartAdd")}</TimerButton>
          <TimerButton disabled={!live} onClick={store.removeTempTimer}>{fmt("zaicode.timers.tempRemove")}</TimerButton>
          <TimerButton
            title={fmt("zaicode.timers.tempTestTitle")}
            onClick={() => store.addTimer({ name: temp.name, description: temp.description, target: Date.now() + 3000, sound: temp.sound, volume: temp.volume, deleteAfterFire: true, showInTopBar: false })}
          >
            {fmt("zaicode.timers.test")}
          </TimerButton>
        </div>
        <span className="text-foreground-subtlest">{fmt("zaicode.timers.tempShiftClickHelp", { minutes: temp.incrementMinutes })}</span>
      </TimerGroup>
      <TimerGroup title={fmt("zaicode.timers.notificationSoundTitle")}>
        <TimerCheck checked={temp.showNotification} onChange={(showNotification) => store.setTemp({ showNotification })} label={fmt("zaicode.timers.showNotification")} />
        <TimerCheck checked={temp.showInTopBar} onChange={(showInTopBar) => store.setTemp({ showInTopBar })} label={fmt("zaicode.timers.showInTopBar")} />
        <div className="flex items-center gap-1">
          <ZaicodeSoundPicker className="flex-1" value={temp.sound} onChange={(sound) => store.setTemp({ sound })} previewVolume={temp.volume} />
          <TimerButton onClick={() => test(temp.sound, temp.volume)}>{fmt("zaicode.timers.test")}</TimerButton>
        </div>
        <TimerVolume value={temp.volume} onChange={(volume) => store.setTemp({ volume })} />
      </TimerGroup>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Productivity (work / break)
// ---------------------------------------------------------------------------

function MinSec({ label, seconds, onChange }: { label: string; seconds: number; onChange: (seconds: number) => void }) {
  const { intl } = useZCodeIntl();
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return (
    <div className="flex items-center gap-1">
      <span className="w-12 text-foreground-subtle">{label}</span>
      <input type="number" min={0} className={cn(timerInputClass, "w-16")} value={minutes} onChange={(event) => onChange(Math.max(0, Number(event.target.value) || 0) * 60 + rest)} />
      <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.timers.minutesUnit" })}</span>
      <input type="number" min={0} max={59} className={cn(timerInputClass, "w-14")} value={rest} onChange={(event) => onChange(minutes * 60 + Math.max(0, Math.min(59, Number(event.target.value) || 0)))} />
      <span className="text-foreground-subtle">{intl.formatMessage({ id: "zaicode.timers.secondsUnit" })}</span>
    </div>
  );
}

export function ZaicodeProductivityTab() {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const store = useZaicodeTimers();
  const timer = store.productivity;
  const set = store.setProductivity;
  const progress = zaicodeProductivityProgress(timer);
  return (
    <div className="grid grid-cols-2 gap-2">
      <TimerGroup title={fmt("zaicode.timers.workBreakTitle")}>
        <div className="flex items-baseline gap-2">
          <span className="text-[28px] leading-none tabular-nums text-foreground">{formatZaicodeClock(timer.remaining)}</span>
          <span className={timer.phase === "work" ? "text-[#f0c850]" : "text-[#8fd46a]"}>{fmt(timer.phase === "work" ? "zaicode.timers.phaseWork" : "zaicode.timers.phaseBreak")}</span>
        </div>
        <span className="relative block h-1.5 border border-border bg-background">
          <span className="absolute inset-y-0 left-0" style={{ width: `${Math.round(progress * 100)}%`, background: timer.phase === "work" ? "#f0c850" : "#8fd46a" }} />
        </span>
        <span className={timer.alarmPending ? "text-[#ff9a66]" : "text-foreground-subtle"}>{describeZaicodeProductivity(timer, fmt)}</span>
        <MinSec label={fmt("zaicode.timers.phaseWorkLabel")} seconds={timer.workSeconds} onChange={(seconds) => set((current) => applyZaicodeProductivityDurations(current, seconds))} />
        <MinSec label={fmt("zaicode.timers.phaseBreakLabel")} seconds={timer.breakSeconds} onChange={(seconds) => set((current) => applyZaicodeProductivityDurations(current, undefined, seconds))} />
        <div className="flex flex-wrap gap-x-3">
          <TimerCheck checked={timer.breaksEnabled} onChange={(breaksEnabled) => set((current) => ({ ...current, breaksEnabled }))} label={fmt("zaicode.timers.takeBreaks")} />
          <TimerCheck checked={timer.repeatAlarm} onChange={(repeatAlarm) => set((current) => ({ ...current, repeatAlarm }))} label={fmt("zaicode.timers.keepRinging")} title={fmt("zaicode.timers.keepRingingTitle")} />
        </div>
        <div className="flex flex-wrap gap-1">
          <TimerButton active onClick={() => set(toggleZaicodeProductivity)}>{timer.state === "running" ? fmt("zaicode.timers.pause") : timer.state === "idle" ? fmt("zaicode.timers.start") : fmt("zaicode.timers.resume")}</TimerButton>
          <TimerButton disabled={!timer.alarmPending} onClick={() => set(acknowledgeZaicodeProductivity)}>{fmt("zaicode.timers.silence")}</TimerButton>
          <TimerButton onClick={() => set(skipZaicodeProductivityPhase)}>{fmt("zaicode.timers.skipPhase")}</TimerButton>
          <TimerButton onClick={() => set(resetZaicodeProductivity)}>{fmt("zaicode.timers.reset")}</TimerButton>
        </div>
      </TimerGroup>
      <TimerGroup title={fmt("zaicode.timers.phaseSoundsTitle")}>
        <TimerCheck checked={timer.soundEnabled} onChange={(soundEnabled) => set((current) => ({ ...current, soundEnabled }))} label={fmt("zaicode.timers.playSoundOnComplete")} />
        {(["work", "break"] as const).map((phase) => {
          const sound = phase === "work" ? timer.workSound : timer.breakSound;
          return (
            <div key={phase} className="flex items-center gap-1">
              <span className="w-12 text-foreground-subtle">{phase === "work" ? fmt("zaicode.timers.phaseWorkLabel") : fmt("zaicode.timers.phaseBreakLabel")}</span>
              <ZaicodeSoundPicker
                className="flex-1"
                value={sound}
                previewVolume={timer.volume}
                onChange={(next) => set((current) => (phase === "work" ? { ...current, workSound: next } : { ...current, breakSound: next }))}
              />
              <TimerButton onClick={() => test(sound, timer.volume)}>{fmt("zaicode.timers.test")}</TimerButton>
            </div>
          );
        })}
        <TimerVolume value={timer.volume} onChange={(volume) => set((current) => ({ ...current, volume }))} />
        <TimerCheck checked={timer.showNotification} onChange={(showNotification) => set((current) => ({ ...current, showNotification }))} label={fmt("zaicode.timers.showCardOnPhaseEnd")} />
        <TimerCheck checked={timer.showInTopBar} onChange={(showInTopBar) => set((current) => ({ ...current, showInTopBar }))} label={fmt("zaicode.timers.showInTopBarWhileRunning")} />
      </TimerGroup>
    </div>
  );
}
