import { useState, type KeyboardEvent } from "react";
import {
  ZAICODE_STREAK_MEASURES,
  formatZaicodeCompactCount,
  formatZaicodeDuration,
  zaicodeIntensity,
  zaicodeStreakValue,
  type ZaicodeHomeStats,
  type ZaicodeStatsActivity,
  type ZaicodeStatsDay,
  type ZaicodeStatsTotals,
  type ZaicodeStreakMeasure,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { openZaicodeWorkspaceView } from "../zaicodeActions.js";
import { projectNameOf } from "../zaicodeEngines.js";
import { ZaicodeHomeCard, ZaicodeTruthValue } from "./ZaicodeHomeCards.js";
import { ZaicodeUsageScope } from "./ZaicodeScopePanel.js";
import { zaicodeHomeIsNotEnoughData, formatZaicodePercent, formatZaicodeRatio, formatZaicodeRuntime, type ZaicodeHomeTruth } from "./zaicodeHomeModel.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeHomePrefs } from "./zaicodeHomePrefs.js";
import type { ZaicodeHomeJournalEvent } from "./zaicodeHomeJournal.js";

/**
 * SAIHOME statistics cards (T-56): token totals, the activity grid, the
 * derived numbers and the recent timeline. Every number here comes from the
 * local statistics service; its provenance is on the tooltip, and a
 * denominator of zero reads "not enough data", never 0 %.
 */

const MEASURE_LABEL_ID: Record<ZaicodeStreakMeasure, string> = {
  activity: "zaicode.home.widget.streak.label",
  tokens: "zaicode.home.settings.measure.tokens",
  tasks: "zaicode.home.settings.measure.tasks",
  runs: "zaicode.home.settings.measure.runs",
  runtime: "zaicode.home.settings.measure.runtime",
};

/** Format a model "not enough data" sentinel or a plain number string. */
type ZaicodeFmt = (id: string, values?: Record<string, string | number>) => string;
function fmtHomeValue(fmt: ZaicodeFmt, text: string): string {
  return zaicodeHomeIsNotEnoughData(text) ? fmt(text) : text;
}

function statsTruth(stats: ZaicodeHomeStats | null, error: string | null): ZaicodeHomeTruth {
  if (!stats) return "unavailable";
  if (error) return "stale";
  const agent = stats.sources.find((source) => source.source === "agent-db");
  return agent?.state === "fresh" ? "authoritative" : agent?.state === "stale" ? "stale" : "stale";
}

function exact(value: number): string {
  return value.toLocaleString("en-GB");
}

function TokenTile({ label, totals, truth }: { label: string; totals: ZaicodeStatsTotals; truth: ZaicodeHomeTruth }) {
  const { intl } = useZCodeIntl();
  const fmt: ZaicodeFmt = (id, values) => intl.formatMessage({ id }, values);
  return (
    <div
      className="flex min-w-[92px] flex-1 flex-col border border-border/70 bg-background px-1.5 py-1"
      title={fmt("zaicode.home.stats.tileTitle", { label, tokens: exact(totals.tokens), input: exact(totals.input), output: exact(totals.output), cacheRead: exact(totals.cacheRead), cacheWrite: exact(totals.cacheWrite), requests: exact(totals.requests), turns: exact(totals.turns), jobs: totals.jobsDone })}
    >
      <span className="text-[10px] tracking-wide text-foreground-subtlest">{label.toUpperCase()}</span>
      <ZaicodeTruthValue truth={truth} className="text-ui-base text-foreground">
        {formatZaicodeCompactCount(totals.tokens)}
      </ZaicodeTruthValue>
      <span className="truncate text-[10px] text-foreground-subtlest">
        {fmt("zaicode.home.stats.tileDone", { requests: formatZaicodeCompactCount(totals.requests), jobs: totals.jobsDone })}
      </span>
    </div>
  );
}

const RIBBON_PERIODS = [
  ["today", "zaicode.home.stats.ribbonToday"],
  ["yesterday", "zaicode.home.stats.ribbonYday"],
  ["week", "zaicode.home.stats.ribbonWeek"],
  ["month", "zaicode.home.stats.ribbonMonth"],
  ["all", "zaicode.home.stats.ribbonAll"],
] as const;

/**
 * T-52 (SRC-038): token totals in the SAIHOME title row, top left, whatever
 * preset is on. Same numbers and truth marks as the Tokens & work card.
 */
export function ZaicodeHomeTokenRibbon({ stats, error }: { stats: ZaicodeHomeStats | null; error: string | null }) {
  const { intl } = useZCodeIntl();
  if (!stats) return null;
  const truth = statsTruth(stats, error);
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 tabular-nums" data-zaicode-token-ribbon aria-label={intl.formatMessage({ id: "zaicode.home.settings.measure.tokens" })}>
      {RIBBON_PERIODS.map(([key, labelId]) => {
        const totals = stats.periods[key];
        const label = intl.formatMessage({ id: labelId });
        return (
          <span key={key} className="flex items-baseline gap-1" title={intl.formatMessage({ id: "zaicode.home.stats.ribbonTitle" }, { label, tokens: exact(totals.tokens), requests: exact(totals.requests) })}>
            <span className="text-[10px] tracking-wide text-foreground-subtlest">{label.toUpperCase()}</span>
            <ZaicodeTruthValue truth={truth} className="text-foreground">
              {formatZaicodeCompactCount(totals.tokens)}
            </ZaicodeTruthValue>
          </span>
        );
      })}
    </span>
  );
}

export function ZaicodeHomeStats({ stats, error }: { stats: ZaicodeHomeStats | null; error: string | null }) {
  const { intl } = useZCodeIntl();
  const fmt: ZaicodeFmt = (id, values) => intl.formatMessage({ id }, values);
  const M = (id: string, values?: Record<string, string | number>) => fmt(id, values);
  const range = useZaicodeHomePrefs((state) => state.statsRange);
  const update = useZaicodeHomePrefs((state) => state.update);
  const truth = statsTruth(stats, error);
  if (!stats) {
    return (
      <ZaicodeHomeCard title={M("zaicode.home.widget.stats.label")} widget="stats">
        <span className="text-foreground-subtle">{error ? M("zaicode.home.stats.unavailableError", { error }) : M("zaicode.home.stats.reading")}</span>
      </ZaicodeHomeCard>
    );
  }
  if (stats.eventCount === 0) {
    return (
      <ZaicodeHomeCard title={M("zaicode.home.widget.stats.label")} widget="stats">
        <span className="text-foreground-subtle">{M("zaicode.home.stats.startLocally")}</span>
      </ZaicodeHomeCard>
    );
  }
  const period = range === "today" ? stats.periods.today : range === "week" ? stats.periods.week : range === "month" ? stats.periods.month : stats.periods.all;
  const coverage = stats.coverage.share;
  return (
    <ZaicodeHomeCard
      title={M("zaicode.home.widget.stats.label")}
      widget="stats"
      right={coverage !== null && coverage < 0.995 ? M("zaicode.home.stats.measuredSuffix", { percent: fmtHomeValue(M, formatZaicodePercent(coverage)) }) : M("zaicode.home.stats.measuredPlain")}
    >
      <div className="flex flex-wrap gap-1">
        <TokenTile label={M("zaicode.home.stats.ribbonToday")} totals={stats.periods.today} truth={truth} />
        <TokenTile label={M("zaicode.home.stats.ribbonYday")} totals={stats.periods.yesterday} truth={truth} />
        <TokenTile label={M("zaicode.home.stats.ribbonWeek")} totals={stats.periods.week} truth={truth} />
        <TokenTile label={M("zaicode.home.stats.ribbonMonth")} totals={stats.periods.month} truth={truth} />
        <TokenTile label={fmt("zaicode.homeStatsCards.allTime")} totals={stats.periods.all} truth={truth} />
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-foreground-subtle">
        <span role="group" aria-label={M("zaicode.home.stats.rangeAria")} className="flex gap-px">
          {(["today", "week", "month", "all"] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={range === value}
              className={cn("border px-1", range === value ? "border-[var(--zaicode-highlight,var(--color-border-hover))] text-foreground" : "border-border hover:text-foreground")}
              onClick={() => update({ statsRange: value })}
            >
              {M(`zaicode.home.stats.range${value[0]!.toUpperCase()}${value.slice(1)}`)}
            </button>
          ))}
        </span>
        <span title={M("zaicode.home.stats.ioHint")}>
          {M("zaicode.home.stats.ioLine", { input: formatZaicodeCompactCount(period.input), output: formatZaicodeCompactCount(period.output), cache: formatZaicodeCompactCount(period.cacheRead) })}
        </span>
        <span title={M("zaicode.home.stats.agentRuntimeHint")}>
          {M("zaicode.home.stats.agentRuntimeLine", { agent: formatZaicodeRuntime(period.agentMs), model: formatZaicodeRuntime(period.modelMs) })}
        </span>
        <span>
          {M("zaicode.home.stats.jobsLine", { done: period.jobsDone, failed: period.jobsFailed, workers: period.workerSessions })}
        </span>
      </div>
      <ZaicodeUsageScope />
      <span className="text-[10px] text-foreground-subtlest" title={stats.sources.map((source) => `${source.label}: ${source.state} — ${source.detail}`).join("\n")}>
        {M("zaicode.home.stats.localNote")}
        {stats.coverage.unmeasuredMs > 0 ? M("zaicode.home.stats.unmeasuredSuffix", { duration: formatZaicodeRuntime(stats.coverage.unmeasuredMs) }) : ""}.
      </span>
    </ZaicodeHomeCard>
  );
}

/** Format a day count via bundle ids: "request" | "turn" | "worker session". */
export function zaicodeCountId(count: number, kind: "request" | "turn" | "workerSession"): string {
  return kind === "request" ? "zaicode.home.stats.countRequest" : kind === "turn" ? "zaicode.home.stats.countTurn" : "zaicode.home.stats.countWorkerSession";
}

/** Day tooltip ids + values (the caller formats them). */
export function dayTitleParts(day: ZaicodeStatsDay, measure: ZaicodeStreakMeasure): { id: string; values: Record<string, string | number> } {
  const t = day.totals;
  const base = {
    date: day.date,
    tokens: exact(t.tokens),
    requests: zaicodeCountId(t.requests, "request"),
    turns: zaicodeCountId(t.turns, "turn"),
    jobs: t.jobsDone,
    workers: zaicodeCountId(t.workerSessions, "workerSession"),
    runtime: formatZaicodeRuntime(t.agentMs + t.modelMs),
  };
  if (measure === "activity") return { id: "zaicode.home.stats.dayTitle", values: base };
  return { id: "zaicode.home.stats.dayTitleMeasure", values: { ...base, measure: MEASURE_LABEL_ID[measure], value: exact(zaicodeStreakValue(t, measure)) } };
}

const LEVEL_COLORS = [
  "var(--color-background)",
  "color-mix(in srgb, var(--color-success) 30%, var(--color-background))",
  "color-mix(in srgb, var(--color-success) 55%, var(--color-background))",
  "color-mix(in srgb, var(--color-success) 80%, var(--color-background))",
  "var(--color-success)",
];

export function ZaicodeHomeStreak({ stats }: { stats: ZaicodeHomeStats | null }) {
  const { intl } = useZCodeIntl();
  const fmt: ZaicodeFmt = (id, values) => intl.formatMessage({ id }, values);
  const dayText = (day: ZaicodeStatsDay, m: ZaicodeStreakMeasure) => {
    const parts = dayTitleParts(day, m);
    const v = { ...parts.values };
    for (const k of ["requests", "turns", "workers"] as const) v[k] = fmt(String(v[k]), { count: (v[k] === "zaicode.home.stats.countRequest" ? day.totals.requests : v[k] === "zaicode.home.stats.countTurn" ? day.totals.turns : day.totals.workerSessions) });
    if (typeof v.measure === "string" && String(v.measure).startsWith("zaicode.")) v.measure = fmt(String(v.measure));
    return fmt(parts.id, v);
  };
  const measure = useZaicodeHomePrefs((state) => state.streakMeasure);
  const update = useZaicodeHomePrefs((state) => state.update);
  const [focus, setFocus] = useState<number | null>(null);
  if (!stats) return null;
  const days = stats.days;
  const values = days.map((day) => zaicodeStreakValue(day.totals, measure));
  const max = Math.max(0, ...values);
  // Columns are weeks, rows weekdays (first day of week on top), like developer activity calendars.
  const firstWeekday = (new Date(`${days[0]!.date}T12:00:00Z`).getUTCDay() - stats.weekStartsOn + 7) % 7;
  const cells: ({ day: ZaicodeStatsDay; index: number } | null)[] = [...Array.from({ length: firstWeekday }, () => null), ...days.map((day, index) => ({ day, index }))];
  const columns = Math.ceil(cells.length / 7);
  const detail = focus !== null ? days[focus] : days[days.length - 1];
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = focus ?? days.length - 1;
    const step = event.key === "ArrowLeft" ? -7 : event.key === "ArrowRight" ? 7 : event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    setFocus(Math.max(0, Math.min(days.length - 1, current + step)));
  };
  return (
    <ZaicodeHomeCard
      title={fmt("zaicode.home.widget.streak.label")}
      widget="streak"
      right={fmt("zaicode.home.stats.streakRight", { current: stats.streak.current, longest: stats.streak.longest, days: stats.streak.activeDays })}
    >
      <div className="flex flex-wrap items-center gap-1 text-foreground-subtle">
        <span>{fmt("zaicode.home.stats.measureLabel")}</span>
        {ZAICODE_STREAK_MEASURES.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={measure === value}
            className={cn("border px-1", measure === value ? "border-[var(--zaicode-highlight,var(--color-border-hover))] text-foreground" : "border-border hover:text-foreground")}
            onClick={() => update({ streakMeasure: value })}
          >
            {fmt(MEASURE_LABEL_ID[value])}
          </button>
        ))}
      </div>
      <div
        role="grid"
        aria-label={fmt("zaicode.home.stats.activityByDay", { measure: fmt(MEASURE_LABEL_ID[measure]) })}
        tabIndex={0}
        onKeyDown={onKey}
        className="grid w-max max-w-full gap-[2px] overflow-x-auto pb-0.5 outline-none focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--zaicode-highlight,var(--color-border-hover))]"
        style={{ gridTemplateRows: "repeat(7, 10px)", gridTemplateColumns: `repeat(${columns}, 10px)`, gridAutoFlow: "column" }}
      >
        {cells.map((cell, position) =>
          cell ? (
            <span
              key={cell.day.date}
              role="gridcell"
              aria-label={dayText(cell.day, measure)}
              title={dayText(cell.day, measure)}
              onMouseEnter={() => setFocus(cell.index)}
              className={cn("size-[10px] border", cell.index === days.length - 1 ? "border-[var(--zaicode-highlight,var(--color-warning))]" : "border-black/30", focus === cell.index && "outline outline-1 outline-foreground")}
              style={{ background: LEVEL_COLORS[zaicodeIntensity(values[cell.index] ?? 0, max)] }}
            />
          ) : (
            <span key={`gap-${position}`} aria-hidden />
          ),
        )}
      </div>
      {detail ? <span className="truncate text-foreground-subtle">{dayText(detail, measure)}</span> : null}
    </ZaicodeHomeCard>
  );
}

function Fact({ label, value, formula }: { label: string; value: string; formula: string }) {
  return (
    <div className="flex min-w-0 justify-between gap-2 border-b border-border/40 py-0.5 last:border-b-0" title={formula}>
      <span className="truncate text-foreground-subtle">{label}</span>
      <span className="shrink-0 tabular-nums text-foreground">{value}</span>
    </div>
  );
}

export function ZaicodeHomeNerdStats({ stats }: { stats: ZaicodeHomeStats | null }) {
  const { intl } = useZCodeIntl();
  const fmt: ZaicodeFmt = (id, values) => intl.formatMessage({ id }, values);
  const ned = () => fmt("zaicode.home.stats.notEnoughData");
  if (!stats || stats.eventCount === 0) return null;
  const d = stats.derived;
  const hour = d.peakHour === null ? ned() : `${String(d.peakHour).padStart(2, "0")}:00–${String((d.peakHour + 1) % 24).padStart(2, "0")}:00`;
  return (
    <ZaicodeHomeCard title={fmt("zaicode.home.widget.nerd.label")} widget="nerd" right={fmt("zaicode.home.stats.hoverFormulaRight")}>
      <div className="flex flex-col">
        <Fact label={fmt("zaicode.home.stats.fact.streak.label")} value={`${stats.streak.current}d / ${stats.streak.longest}d`} formula={fmt("zaicode.home.stats.fact.streak.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.tokensVs.label")} value={fmtHomeValue(fmt, formatZaicodeRatio(d.tokensTodayVsYesterday))} formula={fmt("zaicode.home.stats.fact.tokensVs.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.weekVs.label")} value={fmtHomeValue(fmt, formatZaicodeRatio(d.tokensWeekVsPreviousWeek))} formula={fmt("zaicode.home.stats.fact.weekVs.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.queueSuccess.label")} value={fmtHomeValue(fmt, formatZaicodePercent(d.jobSuccessRate))} formula={fmt("zaicode.home.stats.fact.queueSuccess.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.requestFail.label")} value={fmtHomeValue(fmt, formatZaicodePercent(d.requestFailureRate))} formula={fmt("zaicode.home.stats.fact.requestFail.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.cacheShare.label")} value={fmtHomeValue(fmt, formatZaicodePercent(d.cacheShare))} formula={fmt("zaicode.home.stats.fact.cacheShare.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.tasksPer1m.label")} value={d.jobsPerMillionTokens === null ? ned() : d.jobsPerMillionTokens.toFixed(2)} formula={fmt("zaicode.home.stats.fact.tasksPer1m.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.recovered.label")} value={String(d.recoveredRuns)} formula={fmt("zaicode.home.stats.fact.recovered.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.averageRun.label")} value={formatZaicodeRuntime(d.averageJobMs)} formula={fmt("zaicode.home.stats.fact.averageRun.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.longestRun.label")} value={formatZaicodeRuntime(d.longestRunMs)} formula={fmt("zaicode.home.stats.fact.longestRun.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.peakHour.label")} value={hour} formula={fmt("zaicode.home.stats.fact.peakHour.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.busiestDay.label")} value={d.busiestDay ? `${d.busiestDay.date} · ${formatZaicodeCompactCount(d.busiestDay.tokens)}` : ned()} formula={fmt("zaicode.home.stats.fact.busiestDay.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.mostModel.label")} value={d.mostUsedModel ? d.mostUsedModel.key : ned()} formula={fmt("zaicode.home.stats.fact.mostModel.formula")} />
        <Fact label={fmt("zaicode.home.stats.fact.mostProject.label")} value={d.mostActiveProject ? projectNameOf(d.mostActiveProject.key) : ned()} formula={fmt("zaicode.home.stats.fact.mostProject.formula")} />
      </div>
    </ZaicodeHomeCard>
  );
}

export const JOURNAL_LABEL_ID: Record<string, string> = {
  "agent.done": "zaicode.home.stats.journal.agentDone",
  "agent.failed": "zaicode.home.stats.journal.agentFailed",
  "agent.question": "zaicode.home.stats.journal.agentQuestion",
  "agent.human": "zaicode.home.stats.journal.agentHuman",
  "limits.refill": "zaicode.home.stats.journal.limitsRefill",
  "limits.low": "zaicode.home.stats.journal.limitsLow",
  "autostart.fire": "zaicode.home.stats.journal.autostartFire",
  "autostart.missed": "zaicode.home.stats.journal.autostartMissed",
  "router.free": "zaicode.home.stats.journal.routerFree",
  "router.ready": "zaicode.home.stats.journal.routerReady",
  "saimail.new": "zaicode.home.stats.journal.saimailNew",
};

export interface ZaicodeHomeTimelineLine {
  key: string;
  at: number;
  /** Bundle id + values, or the raw title when the scenario has no label. */
  textId?: string;
  textValues?: Record<string, string | number>;
  text?: string;
  detail: string;
  bad: boolean;
  duration: number | null;
}

/** Queue runs and worker sessions (statistics) merged with the app's own event journal, newest first. */
export function zaicodeHomeTimeline(
  activity: readonly ZaicodeStatsActivity[],
  journal: readonly ZaicodeHomeJournalEvent[],
): ZaicodeHomeTimelineLine[] {
  const lines: ZaicodeHomeTimelineLine[] = activity.map((entry) => {
    const project = entry.project ? projectNameOf(entry.project) : undefined;
    const base: Omit<ZaicodeHomeTimelineLine, "textId" | "textValues" | "text"> = {
      key: entry.id,
      at: entry.at,
      detail: [entry.failure, entry.project].filter(Boolean).join("\n"),
      bad: entry.result === "failed",
      duration: entry.durationMs,
    };
    if (entry.kind === "worker.session") {
      const workerLine: ZaicodeHomeTimelineLine = {
        ...base,
        textId: entry.result === "failed" ? "zaicode.home.stats.timeline.workerFailed" : "zaicode.home.stats.timeline.workerEnded",
        textValues: { engine: entry.engine ?? "zaicode.home.stats.timeline.workerFallback", project: project ?? "" },
      };
      return workerLine;
    }
    const id =
      entry.result === "completed"
        ? entry.recovered
          ? "zaicode.home.stats.timeline.runRecovered"
          : "zaicode.home.stats.timeline.runDone"
        : entry.result === "cancelled"
          ? "zaicode.home.stats.timeline.runCancelled"
          : "zaicode.home.stats.timeline.runFailed";
    const runLine: ZaicodeHomeTimelineLine = { ...base, textId: id, textValues: { project: project ?? "" } };
    return runLine;
  });
  for (const event of journal) {
    const repeats = event.count && event.count > 1 ? ` ×${event.count}` : "";
    lines.push({
      key: `j-${event.scenario}-${event.at}`,
      at: event.at,
      textId: "zaicode.home.stats.timeline.journalLine",
      textValues: { label: JOURNAL_LABEL_ID[event.scenario] ?? event.scenario, title: event.title, repeats },
      detail: event.body,
      bad: event.scenario === "agent.failed" || event.scenario === "autostart.missed" || event.scenario === "limits.low",
      duration: null,
    });
  }
  return lines.sort((left, right) => right.at - left.at);
}

export function ZaicodeHomeActivity({ lines, now }: { lines: readonly ZaicodeHomeTimelineLine[]; now: number }) {
  const { intl } = useZCodeIntl();
  const fmt: ZaicodeFmt = (id, values) => intl.formatMessage({ id }, values);
  const lineText = (line: ZaicodeHomeTimelineLine) => {
    if (!line.textId) return line.text ?? "";
    const v = { ...(line.textValues ?? {}) };
    if (typeof v.engine === "string" && String(v.engine).startsWith("zaicode.")) v.engine = fmt(String(v.engine));
    if (typeof v.label === "string" && String(v.label).startsWith("zaicode.")) v.label = fmt(String(v.label));
    const core = fmt(line.textId, v);
    return v.project ? `${core}${fmt("zaicode.home.stats.timeline.projectSuffix", { project: String(v.project) })}` : core;
  };
  if (lines.length === 0) return null;
  return (
    <ZaicodeHomeCard title={fmt("zaicode.home.widget.activity.label")} widget="activity" onOpen={() => void openZaicodeWorkspaceView()} openLabel={fmt("zaicode.home.scheduler.openWorkspace")}>
      <ul className="flex flex-col gap-0.5">
        {lines.slice(0, 12).map((line) => (
          <li key={line.key} className="flex min-w-0 gap-2" title={line.detail || undefined}>
            <span className="min-w-[64px] shrink-0 whitespace-nowrap tabular-nums text-foreground-subtlest">{fmt("zaicode.home.stats.timeline.ago", { duration: formatZaicodeDuration(Math.max(0, now - line.at)) })}</span>
            <span className={cn("min-w-0 flex-1 truncate", line.bad ? "text-destructive" : "text-foreground")}>{lineText(line)}</span>
            {line.duration !== null ? <span className="shrink-0 tabular-nums text-foreground-subtlest">{formatZaicodeRuntime(line.duration)}</span> : null}
          </li>
        ))}
      </ul>
    </ZaicodeHomeCard>
  );
}
