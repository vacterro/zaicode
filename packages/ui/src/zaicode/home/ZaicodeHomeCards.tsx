import type { ReactNode } from "react";
import { AlertTriangle, CalendarClock, ChevronRight, Mail, Pause, Play, RefreshCw, Route } from "lucide-react";
import {
  ZAICODE_HIT_AND_GO_PROMPT,
  formatZaicodeDuration,
  formatZaicodeCompactCount,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { useServices } from "@/hooks/useServices.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { openZaicodeSettings } from "../zaicodeActions.js";
import { refreshZaicodeEngineLimits } from "../zaicodeEngines.js";
import { ZaicodeAccountLimits, useZaicodeClock } from "../ZaicodeLimitViews.js";
import { openZaicodeScheduler, useZaicodePreparedMeters } from "../ZaicodeSchedulerBits.js";
import { runZaicodeAutostartNow, updateZaicodeAutostartJob } from "../zaicodeAutostart.js";
import { describeZaicodeSchedule, type ZaicodeScheduleNext } from "../zaicodeScheduler.js";
import { useZaicodeRouter } from "../zaicodeRouter.js";
import { runZaicodeRouterSetup } from "../useZaicodeRouterAutoSetup.js";
import { useZaicodeRouterSetup } from "../zaicodeRouterSetup.js";
import { useZaicodeSaimailDesk } from "../zaicodeSaimail.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { openZaicodeSession, useZaicodeSessionNav } from "../zaicodeSessionNav.js";
import type { ZaicodeHomeActionItem, ZaicodeHomeLimitRow, ZaicodeHomeRouting, ZaicodeHomeTruth } from "./zaicodeHomeModel.js";

/**
 * SAIHOME operational cards (T-56): the frame every module uses, then Now,
 * Needs you, AI limits, Scheduler, Routing and SAIMAIL. Each reads the one
 * assembled snapshot it is given; none of them polls anything itself.
 */

export function ZaicodeHomeCard({
  title,
  right,
  onOpen,
  openLabel,
  children,
  className,
  widget,
}: {
  /** Already-formatted card title (callers pass intl text). */
  title: string;
  right?: ReactNode;
  /** The authoritative surface behind this card. */
  onOpen?: () => void;
  openLabel?: string;
  children: ReactNode;
  className?: string;
  widget: string;
}) {
  const { intl } = useZCodeIntl();
  return (
    <section
      className={cn("flex min-w-0 flex-col gap-1.5 border border-border bg-card p-2 text-ui-xs", className)}
      aria-label={title}
      data-zaicode-home-widget={widget}
    >
      <header className="flex min-w-0 items-center gap-2">
        {/* SRC-061: the title is the drag handle (SAIHOME reorders cards by drag and drop). */}
        <h2
          className="shrink-0 cursor-grab text-ui-xs tracking-wide text-foreground-subtle active:cursor-grabbing"
          title={intl.formatMessage({ id: "zaicode.home.card.dragTitle" })}
          data-zaicode-home-drag
        >
          {title.toUpperCase()}
        </h2>
        <span className="min-w-0 flex-1 truncate text-right text-foreground-subtlest">{right}</span>
        {onOpen ? (
          <button
            type="button"
            className="flex shrink-0 items-center text-foreground-subtle hover:text-foreground"
            title={openLabel ?? intl.formatMessage({ id: "zaicode.home.card.openTitle" }, { title })}
            aria-label={openLabel ?? intl.formatMessage({ id: "zaicode.home.card.openTitle" }, { title })}
            onClick={onOpen}
          >
            <ChevronRight className="size-3.5" />
          </button>
        ) : null}
      </header>
      {children}
    </section>
  );
}

/** A value with its provenance: stale / estimated / unavailable never look like a confident number. */
export function ZaicodeTruthValue({
  truth,
  children,
  title,
  className,
}: {
  truth: ZaicodeHomeTruth;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  const { intl } = useZCodeIntl();
  const note =
    truth === "stale"
      ? intl.formatMessage({ id: "zaicode.home.truth.staleNote" })
      : truth === "estimated"
        ? intl.formatMessage({ id: "zaicode.home.truth.estimatedNote" })
        : "";
  return (
    <span
      className={cn(
        "tabular-nums",
        truth === "stale" && "text-foreground-subtle italic",
        truth === "unavailable" && "text-foreground-subtlest",
        className,
      )}
      title={`${title ?? ""}${title ? "\n" : ""}${intl.formatMessage({ id: "zaicode.home.truth.title" }, { truth, note })}`}
      data-zaicode-truth={truth}
    >
      {truth === "unavailable" ? "—" : children}
    </span>
  );
}

export interface ZaicodeHomeNowFacts {
  sessionsRunning: number;
  sessionsWaiting: number;
  workersRunning: number;
  projectsWorking: number;
  queue: { running: number; ready: number; waiting: number; blocked: number } | null;
  today: { tokens: number | null; jobsDone: number | null; jobsFailed: number | null; agentMs: number | null; truth: ZaicodeHomeTruth };
  nextReset: { label: string; at: number } | null;
  nextSchedule: { label: string; at: number | null } | null;
  problems: number;
  now: number;
}

function Stat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: "bad" | "warn" | "good" }) {
  return (
    <div className="flex min-w-[112px] flex-1 flex-col border border-border/70 bg-background px-1.5 py-1" title={hint} data-zaicode-home-stat={label}>
      <span className="text-[10px] tracking-wide text-foreground-subtlest">{label}</span>
      <span
        className={cn(
          // T-133: a narrow card cut "0 run · 0 ready" to "0 run · 0 r..."; the value wraps instead of hiding its end.
          "break-words text-ui-sm leading-tight tabular-nums",
          tone === "bad" ? "text-destructive" : tone === "warn" ? "text-[var(--color-warning)]" : tone === "good" ? "text-[var(--color-success)]" : "text-foreground",
        )}
      >
        {value}
      </span>
    </div>
  );
}

/** The first answers: is anything working, broken, resetting, starting; how much happened today. */
export function ZaicodeHomeNow({ facts }: { facts: ZaicodeHomeNowFacts }) {
  const { intl } = useZCodeIntl();
  const queue = facts.queue;
  const working = facts.sessionsRunning + facts.workersRunning;
  return (
    <ZaicodeHomeCard title={intl.formatMessage({ id: "zaicode.home.widget.now.label" })} widget="now">
      <div className="flex flex-wrap gap-1">
        <Stat
          label={intl.formatMessage({ id: "zaicode.home.now.statWorking" })}
          value={working > 0 ? intl.formatMessage({ id: "zaicode.home.now.workingValue" }, { sessions: facts.sessionsRunning, workers: facts.workersRunning }) : intl.formatMessage({ id: "zaicode.home.now.idle" })}
          hint={intl.formatMessage({ id: "zaicode.home.now.workingHint" }, { sessions: facts.sessionsRunning, workers: facts.workersRunning, projects: facts.projectsWorking })}
          {...(working > 0 ? { tone: "good" as const } : {})}
        />
        <Stat
          label={intl.formatMessage({ id: "zaicode.home.now.statQueue" })}
          value={queue ? intl.formatMessage({ id: "zaicode.home.now.queueValue" }, { running: queue.running, ready: queue.ready }) : "—"}
          hint={queue ? intl.formatMessage({ id: "zaicode.home.now.queueHint" }, { running: queue.running, ready: queue.ready, waiting: queue.waiting, blocked: queue.blocked }) : intl.formatMessage({ id: "zaicode.home.now.queueUnavailableHint" })}
          {...(queue && queue.blocked > 0 ? { tone: "warn" as const } : {})}
        />
        <Stat
          label={intl.formatMessage({ id: "zaicode.home.now.statToday" })}
          value={
            <ZaicodeTruthValue truth={facts.today.truth}>
              {facts.today.tokens === null ? "—" : `${formatZaicodeCompactCount(facts.today.tokens)}${intl.formatMessage({ id: "zaicode.home.now.tokensSuffix" })}`}
              {facts.today.jobsDone !== null ? intl.formatMessage({ id: "zaicode.home.now.todayDoneSuffix" }, { count: facts.today.jobsDone }) : ""}
            </ZaicodeTruthValue>
          }
          hint={facts.today.jobsFailed ? intl.formatMessage({ id: "zaicode.home.now.todayHintWithFailures" }, { failed: facts.today.jobsFailed }) : intl.formatMessage({ id: "zaicode.home.now.todayHint" })}
        />
        <Stat
          label={intl.formatMessage({ id: "zaicode.home.now.statNextReset" })}
          value={facts.nextReset ? `${facts.nextReset.label} ${formatZaicodeDuration(Math.max(0, facts.nextReset.at - facts.now))}` : intl.formatMessage({ id: "zaicode.home.now.nonePending" })}
          hint={intl.formatMessage({ id: "zaicode.home.now.nextResetHint" })}
        />
        <Stat
          label={intl.formatMessage({ id: "zaicode.home.now.statNextStart" })}
          value={facts.nextSchedule ? `${facts.nextSchedule.label}${facts.nextSchedule.at ? ` ${formatZaicodeDuration(Math.max(0, facts.nextSchedule.at - facts.now))}` : intl.formatMessage({ id: "zaicode.home.now.nextStartAtReset" })}` : intl.formatMessage({ id: "zaicode.home.now.nothingArmed" })}
          hint={intl.formatMessage({ id: "zaicode.home.now.nextStartHint" })}
        />
        <Stat
          label={intl.formatMessage({ id: "zaicode.home.now.statHealth" })}
          value={facts.problems === 0 ? intl.formatMessage({ id: "zaicode.home.now.allClear" }) : intl.formatMessage({ id: "zaicode.home.now.problemsLooking" }, { count: facts.problems })}
          tone={facts.problems === 0 ? "good" : "bad"}
          hint={intl.formatMessage({ id: "zaicode.home.now.healthHint" })}
        />
      </div>
    </ZaicodeHomeCard>
  );
}

export function ZaicodeHomeActions({ items, onOpenProject }: { items: readonly ZaicodeHomeActionItem[]; onOpenProject: (path: string) => void }) {
  const { intl } = useZCodeIntl();
  const { providerSettingsService } = useServices();
  const waiting = useZaicodeSessionNav((state) => state.waiting);
  if (items.length === 0) return null;
  const run = (item: ZaicodeHomeActionItem) => {
    const { kind, target } = item.action;
    if (kind === "troubleshoot-router") void runZaicodeRouterSetup(providerSettingsService, "troubleshoot");
    else if (kind === "open-router") void openZaicodeSettings("zaicodeRouter");
    else if (kind === "open-engines") void openZaicodeSettings("zaicodeEngines");
    else if (kind === "read-engine") void refreshZaicodeEngineLimits(target);
    else if (kind === "open-project" && target) onOpenProject(target);
    else if (kind === "open-waiting" && waiting[0]) void openZaicodeSession(waiting[0]);
    else if (kind === "open-scheduler") openZaicodeScheduler();
    else if (kind === "open-home-settings") {
      setPendingSettingsSection("zaicodeLayout");
      void openZaicodeSettings("zaicodeLayout");
    }
  };
  return (
    <ZaicodeHomeCard title={intl.formatMessage({ id: "zaicode.home.widget.actions.label" })} right={intl.formatMessage({ id: "zaicode.home.actions.itemsRight" }, { count: items.length })} widget="actions" className="border-[var(--color-warning)]">
      <ul className="flex flex-col gap-1">
        {items.slice(0, 8).map((item) => (
          <li key={item.id} className="flex min-w-0 items-start gap-2 border border-border/70 bg-background px-1.5 py-1">
            <AlertTriangle className={cn("mt-0.5 size-3.5 shrink-0", item.severity === "blocking" ? "text-destructive" : "text-[var(--color-warning)]")} />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-foreground" title={intl.formatMessage({ id: item.whatId }, item.whatValues)}>{intl.formatMessage({ id: item.whatId }, item.whatValues)}</span>
              <span className="truncate text-foreground-subtle" title={intl.formatMessage({ id: "zaicode.home.actions.whyImpactTitle" }, { why: item.whyText ?? (item.whyId ? intl.formatMessage({ id: item.whyId }, item.whyValues) : ""), impact: intl.formatMessage({ id: item.impactId }, item.impactValues) })}>
                {item.whyText ?? (item.whyId ? intl.formatMessage({ id: item.whyId }, item.whyValues) : "")} · {intl.formatMessage({ id: item.impactId }, item.impactValues)}
              </span>
            </div>
            <button
              type="button"
              className="shrink-0 border border-border bg-card px-1.5 text-foreground hover:bg-hover"
              onClick={() => run(item)}
            >
              {intl.formatMessage({ id: item.action.labelId })}
            </button>
          </li>
        ))}
      </ul>
    </ZaicodeHomeCard>
  );
}

export function ZaicodeHomeLimits({
  rows,
  filtered,
  showAll,
  onShowAll,
  probing,
}: {
  rows: readonly ZaicodeHomeLimitRow[];
  filtered: number;
  showAll: boolean;
  onShowAll: (showAll: boolean) => void;
  probing: readonly string[];
}) {
  const { intl } = useZCodeIntl();
  const now = useZaicodeClock(30_000);
  const prepared = useZaicodePreparedMeters();
  const right =
    filtered > 0 || showAll ? (
      <button type="button" className="hover:text-foreground" onClick={() => onShowAll(!showAll)} title={intl.formatMessage({ id: "zaicode.home.limits.tempViewTitle" })}>
        {showAll ? intl.formatMessage({ id: "zaicode.home.limits.filteredView" }) : intl.formatMessage({ id: "zaicode.home.limits.showAll" }, { count: filtered })}
      </button>
    ) : (
      intl.formatMessage({ id: "zaicode.home.limits.enginesCount" }, { count: rows.length })
    );
  return (
    <ZaicodeHomeCard title={intl.formatMessage({ id: "zaicode.home.widget.limits.label" })} right={right} widget="limits" onOpen={() => void openZaicodeSettings("zaicodeEngines")} openLabel={intl.formatMessage({ id: "zaicode.home.action.enginesLimits" })}>
      {rows.length === 0 ? (
        <button type="button" className="self-start text-foreground-subtle hover:text-foreground" onClick={() => void openZaicodeSettings("zaicodeEngines")}>
          {intl.formatMessage({ id: "zaicode.home.limits.noneFound" })}
        </button>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rows.map((row) => {
            const ready = prepared(row.account.id);
            return (
              <div
                key={row.account.id}
                className="border border-border/70 bg-background px-1.5 py-1"
                title={ready.hint ?? undefined}
                {...(ready.lights ?? {})}
                data-zaicode-home-engine={row.account.id}
                data-zaicode-truth={row.truth}
              >
                <ZaicodeAccountLimits account={row.account} snapshot={row.snapshot} now={now} probing={probing.includes(row.account.id)} compact />
                {ready.hint ? <div className="pl-2 text-[var(--zaicode-highlight,var(--color-warning))]">{intl.formatMessage({ id: "zaicode.home.limits.prepared" })}</div> : null}
                {row.truth === "stale" ? <div className="pl-2 text-foreground-subtlest">{intl.formatMessage({ id: "zaicode.home.limits.staleReading" })}</div> : null}
              </div>
            );
          })}
        </div>
      )}
    </ZaicodeHomeCard>
  );
}

type ZaicodeHomeIntl = { formatMessage: (d: { id: string }, v?: Record<string, string | number>) => string };

function scheduleWhen(next: ZaicodeScheduleNext, now: number, intl: ZaicodeHomeIntl): string {
  if (next.autopilotRequired) return intl.formatMessage({ id: "zaicode.home.scheduler.whenPaused" });
  const due = next.decision.dueAt;
  if (next.decision.state === "waiting-reset" && !due) return intl.formatMessage({ id: "zaicode.home.scheduler.whenAtReset" });
  if (next.decision.state === "waiting-quota") return intl.formatMessage({ id: "zaicode.home.scheduler.whenWaitingQuota" });
  return due ? (due > now ? intl.formatMessage({ id: "zaicode.home.scheduler.whenIn" }, { duration: formatZaicodeDuration(due - now) }) : intl.formatMessage({ id: "zaicode.home.scheduler.whenNow" })) : "";
}

export function ZaicodeHomeScheduler({ upcoming, now }: { upcoming: readonly ZaicodeScheduleNext[]; now: number }) {
  const { intl } = useZCodeIntl();
  const paused = upcoming.some((next) => next.autopilotRequired);
  return (
    <ZaicodeHomeCard title={intl.formatMessage({ id: "zaicode.home.widget.scheduler.label" })} right={paused ? intl.formatMessage({ id: "zaicode.home.scheduler.autopilotOff" }) : upcoming.length > 0 ? intl.formatMessage({ id: "zaicode.home.scheduler.armedCount" }, { count: upcoming.length }) : undefined} widget="scheduler" onOpen={() => openZaicodeScheduler()} openLabel={intl.formatMessage({ id: "zaicode.home.action.openScheduler" })}>
      {paused ? (
        <button type="button" className="self-start text-left text-ui-xs text-[var(--color-warning)]" onClick={() => openZaicodeScheduler()}>
          {intl.formatMessage({ id: "zaicode.home.scheduler.enableAutopilot" })}
        </button>
      ) : null}
      {upcoming.length === 0 ? (
        <button type="button" className="flex items-center gap-1 self-start text-foreground-subtle hover:text-foreground" onClick={() => openZaicodeScheduler()}>
          <CalendarClock className="size-3.5" />
          {intl.formatMessage({ id: "zaicode.home.scheduler.nothingArmed" })}
        </button>
      ) : (
        <ul className="flex flex-col gap-1">
          {upcoming.slice(0, 5).map((next) => (
            <li key={next.job.id} className="group flex min-w-0 items-center gap-2" title={describeZaicodeSchedule(next.job, next.job.engineId, (id, values) => intl.formatMessage({ id }, values))}>
              <span className="w-[84px] shrink-0 tabular-nums text-foreground">{scheduleWhen(next, now, intl)}</span>
              <span className="min-w-0 flex-1 truncate text-foreground-subtle">
                {next.job.name || intl.formatMessage({ id: "zaicode.home.scheduler.scheduleFallback" })} · {next.job.prompt.trim() || ZAICODE_HIT_AND_GO_PROMPT}
                {next.job.stopAt ? intl.formatMessage({ id: "zaicode.home.scheduler.stopSuffix" }, { time: next.job.stopAt }) : ""}
              </span>
              {/* Always laid out, shown on hover / focus: the row never changes size. */}
              <span className="invisible flex shrink-0 gap-px group-focus-within:visible group-hover:visible">
                <button
                  type="button"
                  className="flex size-5 items-center justify-center border border-border hover:bg-hover"
                  title={intl.formatMessage({ id: "zaicode.home.scheduler.runNowTitle" })}
                  aria-label={intl.formatMessage({ id: "zaicode.home.scheduler.runNowLabel" }, { name: next.job.name || intl.formatMessage({ id: "zaicode.home.scheduler.scheduleFallback" }) })}
                  onClick={() => runZaicodeAutostartNow(next.job.id)}
                >
                  <Play className="size-3" />
                </button>
                <button
                  type="button"
                  className="flex size-5 items-center justify-center border border-border hover:bg-hover"
                  title={intl.formatMessage({ id: "zaicode.home.scheduler.pauseTitle" })}
                  aria-label={intl.formatMessage({ id: "zaicode.home.scheduler.pauseLabel" }, { name: next.job.name || intl.formatMessage({ id: "zaicode.home.scheduler.scheduleFallback" }) })}
                  onClick={() => updateZaicodeAutostartJob(next.job.id, { enabled: false })}
                >
                  <Pause className="size-3" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </ZaicodeHomeCard>
  );
}

export function zaicodeHomeHeadlineText(intl: { formatMessage: (d: { id: string }, v?: Record<string, string | number>) => string }, routing: ZaicodeHomeRouting): string {
  const values: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(routing.headlineValues ?? {})) {
    values[key] = key === "why" && typeof value === "string" && value.startsWith("zaicode.") ? intl.formatMessage({ id: value }) : value;
  }
  return intl.formatMessage({ id: routing.headlineId }, values);
}

export function ZaicodeHomeRouting({ routing }: { routing: ZaicodeHomeRouting }) {
  const { intl } = useZCodeIntl();
  const busy = useZaicodeRouterSetup((state) => state.busy);
  const { providerSettingsService } = useServices();
  const tone =
    routing.state === "healthy" ? "text-[var(--color-success)]" : routing.state === "down" ? "text-destructive" : routing.state === "degraded" ? "text-[var(--color-warning)]" : "text-foreground-subtle";
  return (
    <ZaicodeHomeCard
      title={intl.formatMessage({ id: "zaicode.home.widget.routing.label" })}
      widget="routing"
      right={routing.mode ? routing.mode.replace("zaicode.home.routing.modeAuto", intl.formatMessage({ id: "zaicode.home.routing.modeAuto" })) : undefined}
      onOpen={() => {
        useZaicodeRouter.getState().requestTab(null);
        void openZaicodeSettings("zaicodeRouter");
      }}
      openLabel={intl.formatMessage({ id: "zaicode.home.action.openRouter" })}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Route className={cn("size-3.5 shrink-0", tone)} />
        <span className={cn("min-w-0 flex-1 truncate", tone)} title={routing.lastError ?? zaicodeHomeHeadlineText(intl, routing)}>
          {zaicodeHomeHeadlineText(intl, routing)}
        </span>
        {routing.state === "down" || routing.state === "degraded" ? (
          <button
            type="button"
            disabled={busy !== null}
            className="flex shrink-0 items-center gap-1 border border-border bg-card px-1 hover:bg-hover disabled:opacity-50"
            onClick={() => void runZaicodeRouterSetup(providerSettingsService, "troubleshoot")}
          >
            <RefreshCw className="size-3" />
            {busy === "troubleshoot" ? intl.formatMessage({ id: "zaicode.home.routing.cardFixing" }) : intl.formatMessage({ id: "zaicode.home.routing.cardFix" })}
          </button>
        ) : null}
      </div>
      {routing.pools.length > 0 || routing.providers.total > 0 ? (
        <span className="truncate text-foreground-subtlest">
          {routing.pools.map((pool) => `${pool.name} ${pool.models}`).join(" · ")}
          {routing.providers.total > 0 ? intl.formatMessage({ id: "zaicode.home.routing.providersSummary" }, { active: routing.providers.active, total: routing.providers.total }) : ""}
          {routing.restarts > 0 ? intl.formatMessage({ id: "zaicode.home.routing.restartsSummary" }, { count: routing.restarts }) : ""}
          {routing.lastScanAt ? intl.formatMessage({ id: "zaicode.home.routing.scanSummary" }, { duration: formatZaicodeDuration(Date.now() - routing.lastScanAt) }) : ""}
        </span>
      ) : null}
    </ZaicodeHomeCard>
  );
}

/** SAIMAIL: only what its desk reports; healthy emptiness takes no space. */
export function ZaicodeHomeSaimail() {
  const { mailbox, desk } = useZaicodeSaimailDesk(null);
  const { intl } = useZCodeIntl();
  if (!mailbox || !desk || desk.unread.length === 0) return null;
  return (
    <ZaicodeHomeCard
      title="SAIMAIL"
      widget="saimail"
      right={intl.formatMessage({ id: "zaicode.saimail.card.unreadRight" }, { count: desk.unread.length })}
    >
      <div className="flex items-center gap-1.5 text-[var(--zaicode-highlight,var(--color-warning))]">
        <Mail className="size-3.5" />
        <span className="truncate">{intl.formatMessage({ id: "zaicode.saimail.card.body" }, { count: desk.unread.length })}</span>
      </div>
    </ZaicodeHomeCard>
  );
}
