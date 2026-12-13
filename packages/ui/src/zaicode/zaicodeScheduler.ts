import {
  ZAICODE_HIT_AND_GO_PROMPT,
  zaicodeAutostartWatchedEngine,
  type ZaicodeAutostartDecision,
  type ZaicodeAutostartJob,
  type ZaicodeContinuingJob,
} from "@zcode/shared";
import { create } from "zustand";
import { uiLocale } from "@/i18n/activeText.js";

/**
 * SCHEDULER (SRC-038): prompts that start by themselves -- at a time, every
 * day, every N minutes, or the moment a subscription's quota window refills --
 * in one project or in every project of a sidebar section, run by START, an
 * in-app pool, a ZAICODE agent through the queue, or a subscription CLI.
 * The engine is the T-34 autostart (exactly-once moments, catch-up window,
 * wait for quota); this module adds what the operator sees: targets, presets,
 * "what fires next", and which limit meter has a prompt waiting for its reset.
 */

export type ZaicodeWorkspaceTab = "agents" | "scheduler" | "audits";

/** Which page of the ZAICODE workspace is open (the sidebar SCHEDULER line opens the second). */
export const useZaicodeWorkspaceTab = create<{
  tab: ZaicodeWorkspaceTab;
  setTab: (tab: ZaicodeWorkspaceTab) => void;
}>((set) => ({ tab: "agents", setTab: (tab) => set({ tab }) }));

export interface ZaicodeKnownProject {
  path: string;
  identity?: string;
  /** Sidebar slot-group key (buildTaskWorkspaceKey). */
  key: string;
  name: string;
}

/** Projects a schedule starts in: its own project, or every project in its section. */
export function zaicodeScheduleTargets(
  job: Pick<ZaicodeAutostartJob, "targetKind" | "section" | "projectPath">,
  projects: readonly ZaicodeKnownProject[],
  groups: Readonly<Record<string, string>>,
  defaultSlot: string,
): ZaicodeKnownProject[] {
  if (job.targetKind !== "section") {
    const known = projects.find(
      (project) => project.path.toLowerCase() === job.projectPath.toLowerCase(),
    );
    return [known ?? { path: job.projectPath, key: job.projectPath, name: job.projectPath }];
  }
  return projects.filter((project) => (groups[project.key] ?? defaultSlot) === job.section);
}

export type ZaicodeScheduleFmt = (id: string, values?: Record<string, string | number>) => string;

/** The words a schedule is summed up with in lists and tooltips (ids; format via zaicodeScheduleDescribeText). */
export function zaicodeScheduleDescribeValues(
  job: Pick<
    ZaicodeAutostartJob,
    | "trigger"
    | "dailyTime"
    | "intervalMinutes"
    | "window"
    | "at"
    | "prompt"
    | "targetKind"
    | "section"
    | "projectPath"
  >,
  engineLabel: string,
): { prompt: string; whereId?: string; whereText?: string; engine: string; whenId: string; whenValues?: Record<string, string | number> } {
  const windowWord = job.window === "five_hour" ? "zaicode.scheduler.describe.window5h" : job.window;
  const when: { whenId: string; whenValues: Record<string, string | number> } =
    job.trigger === "at"
      ? { whenId: "zaicode.scheduler.describe.onceAt", whenValues: { when: job.at ? new Date(job.at).toLocaleString(uiLocale()) : "?" } }
      : job.trigger === "daily"
        ? { whenId: "zaicode.scheduler.describe.everyDayAt", whenValues: { time: job.dailyTime } }
        : job.trigger === "interval"
          ? { whenId: "zaicode.scheduler.describe.everyMinutes", whenValues: { minutes: job.intervalMinutes } }
          : job.trigger === "reset"
            ? { whenId: "zaicode.scheduler.describe.afterNextReset", whenValues: { window: windowWord } }
            : { whenId: "zaicode.scheduler.describe.afterEveryReset", whenValues: { window: windowWord } };
  const where =
    job.targetKind === "section"
      ? { whereId: "zaicode.scheduler.describe.everySectionProject", whereText: undefined as string | undefined }
      : { whereId: undefined as string | undefined, whereText: shortProject(job.projectPath) };
  return {
    prompt: job.prompt.trim() || ZAICODE_HIT_AND_GO_PROMPT,
    ...(where.whereId ? { whereId: where.whereId } : { whereText: where.whereText }),
    engine: engineLabel,
    ...when,
  };
}

/** English mirror formatter (the UI formats the values' ids itself). */
export function zaicodeScheduleDescribeText(
  values: ReturnType<typeof zaicodeScheduleDescribeValues>,
  fmt?: ZaicodeScheduleFmt,
): string {
  const render = (id: string, vals?: Record<string, string | number>) => {
    if (fmt) return fmt(id, vals);
    switch (id) {
      case "zaicode.scheduler.describe.onceAt": return `once at ${String(vals?.when ?? "?")}`;
      case "zaicode.scheduler.describe.everyDayAt": return `every day at ${String(vals?.time ?? "")}`;
      case "zaicode.scheduler.describe.everyMinutes": return `every ${String(vals?.minutes ?? "")} min`;
      case "zaicode.scheduler.describe.afterNextReset": {
        const w = vals?.window === "zaicode.scheduler.describe.window5h" ? "5h" : String(vals?.window ?? "");
        return `after the next ${w} reset`;
      }
      case "zaicode.scheduler.describe.afterEveryReset": {
        const w = vals?.window === "zaicode.scheduler.describe.window5h" ? "5h" : String(vals?.window ?? "");
        return `after every ${w} reset`;
      }
      case "zaicode.scheduler.describe.everySectionProject": return `every ${String(vals?.section ?? "")} project`;
      case "zaicode.scheduler.describe.line": return `${String(vals?.prompt ?? "")} · ${String(vals?.where ?? "")} · ${String(vals?.engine ?? "")} · ${String(vals?.when ?? "")}`;
      default: return id;
    }
  };
  const whenValues = { ...(values.whenValues ?? {}) };
  if (whenValues.window === "zaicode.scheduler.describe.window5h") {
    whenValues.window = fmt ? fmt("zaicode.scheduler.describe.window5h") : "5h";
  }
  const where = values.whereId
    ? render(values.whereId, { section: values.whereText ?? "" })
    : (values.whereText ?? "");
  const when = render(values.whenId, whenValues);
  if (!fmt) return `${values.prompt} · ${where} · ${values.engine} · ${when}`;
  return fmt("zaicode.scheduler.describe.line", { prompt: values.prompt, where, engine: values.engine, when });
}

/** The words a schedule is summed up with in lists and tooltips. */
export function describeZaicodeSchedule(
  job: Parameters<typeof zaicodeScheduleDescribeValues>[0],
  engineLabel: string,
  fmt?: ZaicodeScheduleFmt,
): string {
  return zaicodeScheduleDescribeText(zaicodeScheduleDescribeValues(job, engineLabel), fmt);
}

function shortProject(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

export interface ZaicodeScheduleNext {
  job: ZaicodeAutostartJob;
  decision: ZaicodeAutostartDecision;
  autopilotRequired?: boolean;
}

/** Active execution is independent of the preferred runner and the next scheduled moment. */
export function zaicodeScheduleActivity(
  job: Pick<ZaicodeContinuingJob, "continuationRuns">,
  label: (id: string) => string,
  fmt?: ZaicodeScheduleFmt,
): { text: string; textId: string; textValues?: Record<string, string | number>; title: string; titleLines: { project: string; state: string; runner: string; result: string }[] } | null {
  const active = job.continuationRuns.filter((run) => !["complete", "stopped"].includes(run.state));
  if (active.length === 0) return null;
  const titleLines = active.map((run) => ({
    project: run.projectPath,
    state: run.state,
    runner: label(run.runnerId),
    result: run.result,
  }));
  const title = fmt
    ? titleLines.map((line) => fmt("zaicode.scheduler.activityLine", line)).join("\n")
    : titleLines.map((line) => `${line.project}: ${line.state} · ${line.runner} · ${line.result}`).join("\n");
  if (active.length === 1) {
    const textValues = { state: active[0]!.state, runner: label(active[0]!.runnerId) };
    return {
      text: fmt ? fmt("zaicode.scheduler.activity.one", textValues) : `${textValues.state} · ${textValues.runner}`,
      textId: "zaicode.scheduler.activity.one",
      textValues,
      title,
      titleLines,
    };
  }
  const textValues = { count: active.length };
  return {
    text: fmt ? fmt("zaicode.scheduler.activity.many", textValues) : `${active.length} active projects`,
    textId: "zaicode.scheduler.activity.many",
    textValues,
    title,
    titleLines,
  };
}

/** The planned moment is not an unattended-launch promise while the host gate is off. */
export function zaicodeScheduleWaitsForAutopilot(
  decision: ZaicodeAutostartDecision,
  autopilot: boolean,
): boolean {
  return !autopilot && !["disabled", "done", "invalid", "missed"].includes(decision.state);
}

/**
 * T-481 (SRC-344): a schedule has two different moments, and a row must never
 * conflate them.
 *
 * LAST is the occurrence that already happened -- when it last ran, or the
 * moment a recurring occurrence was missed. NEXT is the strictly future moment
 * the job waits for. The single "Next:" field used to carry both, so a missed
 * recurring occurrence (state "missed", dueAt in the PAST) occupied the Next
 * slot and stranded it: the row read "Next: missed" with no upcoming moment at
 * all until the vendor published a fresh refill, hiding the real next time.
 * Splitting the fields keeps the miss visible as LAST and leaves NEXT empty (a
 * state word) until the world names a real future moment.
 */
export interface ZaicodeScheduleMoments {
  /** Last occurrence that ran or was missed; 0 when none is known. */
  lastAt: number;
  /** The next strictly future moment, or null when only a state word describes it. */
  nextAt: number | null;
  /** The last known occurrence was missed, not run. */
  lastMissed: boolean;
}

export function zaicodeScheduleMoments(
  job: Pick<ZaicodeAutostartJob, "lastRunAt">,
  decision: Pick<ZaicodeAutostartDecision, "state" | "dueAt">,
  now: number,
): ZaicodeScheduleMoments {
  // "missed"/"done"/"invalid" name a PAST occurrence: their dueAt is when it
  // should have happened, so it belongs to LAST. Every other state points at a
  // future moment (waiting-*) or the present one (due).
  const pastOccurrence =
    decision.state === "missed" || decision.state === "done" || decision.state === "invalid";
  const dueAt = decision.dueAt;
  const lastAt = job.lastRunAt ?? (pastOccurrence && dueAt !== null ? dueAt : 0);
  return {
    lastAt,
    nextAt: pastOccurrence || (dueAt !== null && dueAt <= now && decision.state !== "due") ? null : dueAt,
    lastMissed: decision.state === "missed",
  };
}

/** The armed schedules in firing order (known moments first, soonest first). */
export function zaicodeUpcomingSchedules(
  jobs: readonly ZaicodeAutostartJob[],
  decide: (job: ZaicodeAutostartJob) => ZaicodeAutostartDecision,
  autopilot = true,
): ZaicodeScheduleNext[] {
  const armed = jobs
    .filter((job) => job.enabled)
    .map((job) => {
      const decision = decide(job);
      return {
        job,
        decision,
        autopilotRequired: zaicodeScheduleWaitsForAutopilot(decision, autopilot),
      };
    })
    .filter(
      ({ decision }) =>
        decision.state !== "done" && decision.state !== "disabled" && decision.state !== "invalid",
    );
  return armed.sort((left, right) => {
    const a = left.decision.dueAt ?? Number.POSITIVE_INFINITY;
    const b = right.decision.dueAt ?? Number.POSITIVE_INFINITY;
    return a - b;
  });
}

/**
 * Limit meters with a prompt waiting for their reset: engine id -> the
 * schedules that fire when it refills. Drives the "prompt ready" glow.
 */
export function zaicodePreparedEngines(
  jobs: readonly ZaicodeAutostartJob[],
  decide: (job: ZaicodeAutostartJob) => ZaicodeAutostartDecision,
  autopilot = true,
): Map<string, ZaicodeScheduleNext[]> {
  const prepared = new Map<string, ZaicodeScheduleNext[]>();
  if (!autopilot) return prepared;
  for (const job of jobs) {
    if (!job.enabled || (job.trigger !== "reset" && job.trigger !== "everyReset")) continue;
    const engine = zaicodeAutostartWatchedEngine(job);
    if (!engine) continue;
    const decision = decide(job);
    if (
      decision.state !== "waiting-reset" &&
      decision.state !== "waiting-quota" &&
      decision.state !== "due"
    )
      continue;
    prepared.set(engine, [...(prepared.get(engine) ?? []), { job, decision }]);
  }
  return prepared;
}

/** Runs a stop rule ends now: started before its stop moment, which has passed. */
export function zaicodeRunsToStop(
  job: Pick<ZaicodeAutostartJob, "stopAt" | "runs">,
  now: number,
  stopMoment: (stopAt: string, startedAt: number) => number | null,
): string[] {
  if (!job.stopAt) return [];
  return job.runs
    .filter((run) => {
      const stop = stopMoment(job.stopAt, run.at);
      return stop !== null && now >= stop;
    })
    .map((run) => run.jobId);
}

export interface ZaicodeSchedulePreset {
  id: string;
  labelId: string;
  hintId: string;
  /** English mirrors of the label/hint ids (tests and non-React readers). */
  label: string;
  hint: string;
  patch: Partial<ZaicodeAutostartJob>;
  /** The preset needs a subscription engine to watch. */
  needsEngine?: boolean;
}

/** One click, then adjust: the usual ways to keep subscriptions busy (SRC-038). */
export const ZAICODE_SCHEDULE_PRESETS: readonly ZaicodeSchedulePreset[] = [
  {
    id: "every-reset",
    labelId: "zaicode.scheduler.preset.every-reset.label",
    hintId: "zaicode.scheduler.preset.every-reset.hint",
    label: "Every 5h reset → /goal cc all here",
    hint: "The moment the subscription's 5-hour window refills, work continues in this project until the board is clear. No window wasted.",
    patch: {
      name: "Every 5h reset",
      trigger: "everyReset",
      window: "five_hour",
      prompt: "",
      targetKind: "project",
    },
    needsEngine: true,
  },
  {
    id: "main0-reset",
    labelId: "zaicode.scheduler.preset.main0-reset.label",
    hintId: "zaicode.scheduler.preset.main0-reset.hint",
    label: "Every 5h reset → /goal cc all in MAIN0",
    hint: "Each refill continues every MAIN0 project's MAIN session (a new MAIN only where there is none), the most blocked / open projects first.",
    patch: {
      name: "MAIN0 after each reset",
      trigger: "everyReset",
      window: "five_hour",
      prompt: "",
      targetKind: "section",
      section: "MAIN0",
    },
    needsEngine: true,
  },
  {
    id: "night",
    labelId: "zaicode.scheduler.preset.night.label",
    hintId: "zaicode.scheduler.preset.night.hint",
    label: "Every night 02:00 → /goal cc all in MAIN0, stop 07:00",
    hint: "Night shift: the MAIN0 projects' MAIN sessions work while you sleep and are stopped before morning.",
    patch: {
      name: "Night shift",
      trigger: "daily",
      dailyTime: "02:00",
      prompt: "",
      targetKind: "section",
      section: "MAIN0",
      stopAt: "07:00",
    },
  },
  {
    id: "every-2h",
    labelId: "zaicode.scheduler.preset.every-2h.label",
    hintId: "zaicode.scheduler.preset.every-2h.hint",
    label: "Every 2 hours → cc here",
    hint: "One SAIPEN step every two hours: small, steady progress.",
    patch: {
      name: "Steady steps",
      trigger: "interval",
      intervalMinutes: 120,
      prompt: "cc",
      targetKind: "project",
    },
  },
  {
    id: "docs-morning",
    labelId: "zaicode.scheduler.preset.docs-morning.label",
    hintId: "zaicode.scheduler.preset.docs-morning.hint",
    label: "Every morning 08:00 → saiwiki",
    hint: "Documentation refreshed before you start the day.",
    patch: {
      name: "Morning docs",
      trigger: "daily",
      dailyTime: "08:00",
      prompt: "saiwiki",
      targetKind: "project",
    },
  },
  {
    id: "weekly-hunt",
    labelId: "zaicode.scheduler.preset.weekly-hunt.label",
    hintId: "zaicode.scheduler.preset.weekly-hunt.hint",
    label: "Weekly reset → saihunt",
    hint: "When the weekly window refills, one bug hunt over the project.",
    patch: {
      name: "Weekly hunt",
      trigger: "everyReset",
      window: "weekly",
      prompt: "saihunt",
      targetKind: "project",
    },
    needsEngine: true,
  },
];

// ---------------------------------------------------------------------------
// What the runner needs from React land, published by ZaicodeAppRuntime.
// ---------------------------------------------------------------------------

let knownProjects: ZaicodeKnownProject[] = [];

export function publishZaicodeKnownProjects(projects: ZaicodeKnownProject[]): void {
  knownProjects = projects;
}

export function readZaicodeKnownProjects(): ZaicodeKnownProject[] {
  return knownProjects;
}
