import { useEffect, useState } from "react";
import {
  ZAICODE_HIT_AND_GO_PROMPT,
  formatZaicodeDuration,
  type ZaicodeAutostartJob,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import {
  ZAICODE_AUTOSTART_AGENT_PREFIX,
  addZaicodeAutostartJob,
  decideZaicodeAutostartJob,
  useZaicodeAutostartJobs,
} from "./zaicodeAutostart.js";
import { readZaicodeCurrentWorkspace } from "./zaicodeEngines.js";
import { useZaicodeNavLabel } from "./zaicodeLayoutPrefs.js";
import {
  describeZaicodeSchedule,
  useZaicodeWorkspaceTab,
  zaicodePreparedEngines,
  zaicodeUpcomingSchedules,
  type ZaicodeScheduleNext,
} from "./zaicodeScheduler.js";
import {
  useZaicodeLights,
  zaicodeHighlightAttrs,
  type ZaicodeLightAttrs,
} from "./zaicodeHighlights.js";
import { openZaicodeWorkspaceView } from "./zaicodeActions.js";
import { ZaicodeIcon } from "./zaicodeIconSlots.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { useZaicodeStore } from "./zaicodeStore.js";

/**
 * The SCHEDULER's small faces (SRC-038): the sidebar line and the "prompt
 * ready" glow on limit meters. Its readiness on the home surface is SAIHOME's
 * Scheduler module (T-56, zaicode/home/).
 */

function useSlowClock(stepMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), stepMs);
    return () => window.clearInterval(timer);
  }, [stepMs]);
  return now;
}

export function useZaicodeUpcomingSchedules(
  jobs: readonly ZaicodeAutostartJob[],
  now: number,
): ZaicodeScheduleNext[] {
  const autopilot = useZaicodeStore((state) => state.autoRun);
  return zaicodeUpcomingSchedules(jobs, (job) => decideZaicodeAutostartJob(job, now), autopilot);
}

function useUpcoming(stepMs: number): { now: number; upcoming: ZaicodeScheduleNext[] } {
  const jobs = useZaicodeAutostartJobs();
  const now = useSlowClock(stepMs);
  return {
    now,
    upcoming: useZaicodeUpcomingSchedules(jobs, now),
  };
}

function nextText(next: ZaicodeScheduleNext | undefined, now: number, fmt?: (id: string, values?: Record<string, string | number>) => string): string {
  if (!next) return "";
  if (next.autopilotRequired) return fmt ? fmt("zaicode.scheduler.bits.autopilotOff") : "Autopilot OFF";
  const dueAt = next.decision.dueAt;
  if (next.decision.state === "waiting-reset" && !dueAt) return fmt ? fmt("zaicode.scheduler.bits.atReset") : "at reset";
  return dueAt ? (dueAt > now ? formatZaicodeDuration(dueAt - now) : fmt ? fmt("zaicode.scheduler.bits.now") : "now") : "";
}

/** Opens the ZAICODE workspace on its Scheduler page. */
export function openZaicodeScheduler(openZaicode?: () => void): void {
  useZaicodeWorkspaceTab.getState().setTab("scheduler");
  if (openZaicode) openZaicode();
  else openZaicodeWorkspaceView();
}

/** Sidebar menu line: SCHEDULER, how many schedules are armed and when the next one fires. */
export function ZaicodeSchedulerNavButton({
  className,
  onOpenZaicode,
}: {
  className: string;
  onOpenZaicode?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const { now, upcoming } = useUpcoming(30_000);
  const next = upcoming[0];
  const navLabel = useZaicodeNavLabel("scheduler", fmt("zaicode.layout.nav.scheduler.label"));
  return (
    <Button
      variant="ghost"
      size="lg"
      data-icon="inline-start"
      className={className}
      title={
        next
          ? next.autopilotRequired
            ? fmt("zaicode.scheduler.bits.autopilotOffTitle")
            : fmt("zaicode.scheduler.bits.armedTitle", {
                count: upcoming.length,
                name: next.job.name || fmt("zaicode.scheduler.bits.scheduleFallback"),
                when: nextText(next, now, fmt),
                prompt: next.job.prompt || ZAICODE_HIT_AND_GO_PROMPT,
              })
          : fmt("zaicode.scheduler.bits.emptyTitle")
      }
      onClick={() => openZaicodeScheduler(onOpenZaicode)}
      data-zaicode-scheduler-nav
    >
      <ZaicodeIcon slot="nav.scheduler" />
      <span className="min-w-0 flex-1 truncate text-left">{navLabel}</span>
      {next ? (
        <span className="ml-auto shrink-0 border border-[var(--zaicode-highlight,var(--color-border-hover))] px-1 text-ui-xs font-normal tabular-nums text-foreground">
          {upcoming.length} · {nextText(next, now, fmt)}
        </span>
      ) : (
        <span className="ml-auto shrink-0 text-ui-xs font-normal text-foreground-subtlest">
          {fmt("zaicode.scheduler.bits.offShort")}
        </span>
      )}
    </Button>
  );
}

export interface ZaicodePreparedMeter {
  lights: ZaicodeLightAttrs | null;
  hint: string | null;
}

/**
 * The "prompt ready" highlight of limit meters: lit while a schedule waits
 * for that engine's reset. Returns a lookup (usable inside a list) giving the
 * attributes to spread and a tooltip line per engine id.
 */
export function useZaicodePreparedMeters(): (engineId: string) => ZaicodePreparedMeter {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const jobs = useZaicodeAutostartJobs();
  const autopilot = useZaicodeStore((state) => state.autoRun);
  const now = useSlowClock(30_000);
  const rule = useZaicodeLights((state) => state.highlights.meterPrepared);
  const prepared = zaicodePreparedEngines(
    jobs,
    (job) => decideZaicodeAutostartJob(job, now),
    autopilot,
  );
  return (engineId) => {
    const waiting = prepared.get(engineId) ?? [];
    if (waiting.length === 0) return { lights: null, hint: null };
    return {
      lights: zaicodeHighlightAttrs("meterPrepared", rule),
      hint: fmt("zaicode.scheduler.bits.promptReadyHint", {
        list: waiting
          .map(({ job }) => `${job.name || fmt("zaicode.scheduler.bits.scheduleFallback")} (${job.prompt || ZAICODE_HIT_AND_GO_PROMPT})`)
          .join(", "),
      }),
    };
  };
}

/**
 * An agent's own beat (SRC-038: "each agent keeps its part -- which project,
 * when to start, why, when to stop"): its schedules and one click to add one.
 */
export function ZaicodeAgentSchedules({
  agentId,
  agentName,
}: {
  agentId: string;
  agentName: string;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const jobs = useZaicodeAutostartJobs();
  const runner = `${ZAICODE_AUTOSTART_AGENT_PREFIX}${agentId}`;
  const own = jobs.filter((job) => job.engineId === runner);
  return (
    <div className="flex flex-col gap-1" data-zaicode-agent-schedules>
      <span className="text-ui-xs text-foreground-subtle">{fmt("zaicode.scheduler.bits.schedulesLabel")}</span>
      {own.length === 0 ? (
        <span className="text-ui-xs text-foreground-subtlest">{fmt("zaicode.scheduler.bits.agentNone")}</span>
      ) : (
        own.map((job) => (
          <span
            key={job.id}
            className={cn(
              "text-ui-xs",
              job.enabled ? "text-foreground" : "text-foreground-subtlest",
            )}
          >
            {job.enabled ? "● " : "○ "}
            {describeZaicodeSchedule(job, agentName, fmt)}
          </span>
        ))
      )}
      <Button
        size="sm"
        variant="outline"
        className="self-start"
        title={fmt("zaicode.scheduler.bits.scheduleAgentTitle")}
        onClick={() => {
          addZaicodeAutostartJob({
            name: agentName,
            projectPath: readZaicodeCurrentWorkspace()?.path ?? "",
            engineId: runner,
            trigger: "daily",
          });
          openZaicodeScheduler();
        }}
      >
        <ZaicodeIcon slot="nav.scheduler" className="size-3" />
        {fmt("zaicode.scheduler.bits.scheduleAgent")}
      </Button>
    </div>
  );
}
