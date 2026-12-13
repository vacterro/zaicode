/* eslint-disable max-lines -- the SCHEDULER page: presets, what fires next and the schedule rows share one store and one clock. */
import { useEffect, useMemo, useState } from "react";
import { CalendarClock, Play, Plus, Trash2 } from "lucide-react";
import {
  ZAICODE_HIT_AND_GO_PROMPT,
  formatZaicodeDuration,
  type ZaicodeAgentDefinition,
  type ZaicodeContinuingJob as ZaicodeAutostartJob,
  type ZaicodeAutostartTrigger,
  isZaicodeMetricsOnlyAccount,
} from "@zcode/shared";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { partitionWorkspaceTabsByPurpose } from "@/lib/workspacePurpose.js";
import { projectNameOf, readZaicodeCurrentWorkspace, useZaicodeEngines } from "./zaicodeEngines.js";
import {
  ZAICODE_AUTOSTART_AGENT_PREFIX,
  ZAICODE_AUTOSTART_INAPP_ENGINE,
  addZaicodeAutostartJob,
  decideZaicodeAutostartJob,
  removeZaicodeAutostartJob,
  runZaicodeAutostartNow,
  updateZaicodeAutostartJob,
  useZaicodeAutostartJobs,
  readZaicodeQueueServices,
  zaicodeScheduleEnableKey,
} from "./zaicodeAutostart.js";
import {
  ZAICODE_SCHEDULE_PRESETS,
  describeZaicodeSchedule,
  zaicodeScheduleWaitsForAutopilot,
  zaicodeScheduleActivity,
  zaicodeScheduleMoments,
  zaicodeUpcomingSchedules,
} from "./zaicodeScheduler.js";
import { useZaicodeStore } from "./zaicodeStore.js";
import { useZaicodeDisabledProjects, isZaicodeProjectDisabled, setZaicodeProjectDisabled } from "./zaicodeProjectSwitch.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { pickZaicodeSchedulerEligibleAccounts } from "./zaicodeSchedulerEligibility.js";
import { useZaicodeSubscriptions } from "./zaicodeSubscriptionSync.js";
import { zaicodePoolSubscription, zaicodeSchedulerWatchNote } from "./zaicodeSubscriptionSelection.js";
import { ZAICODE_SLOT_GROUPS } from "./zaicodeSidebarPrefs.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { ZaicodeMomentField, ZaicodeTimeField } from "./ZaicodeTimeFields.js";
import { formatZaicodeClockMinute, parseZaicodeClockText } from "./zaicodeClockText.js";
import { ZaicodeScheduleConditions, ZaicodeSchedulePrompt } from "./ZaicodeScheduleConditions.js";
import { ZaicodeScheduleContinuation } from "./ZaicodeScheduleContinuation.js";

const TRIGGERS: readonly { value: ZaicodeAutostartTrigger; labelId: string; titleId: string }[] = [
  { value: "everyReset", labelId: "zaicode.scheduler.trigger.everyReset.label", titleId: "zaicode.scheduler.trigger.everyReset.title" },
  { value: "reset", labelId: "zaicode.scheduler.trigger.reset.label", titleId: "zaicode.scheduler.trigger.reset.title" },
  { value: "daily", labelId: "zaicode.scheduler.trigger.daily.label", titleId: "zaicode.scheduler.trigger.daily.title" },
  { value: "interval", labelId: "zaicode.scheduler.trigger.interval.label", titleId: "zaicode.scheduler.trigger.interval.title" },
  { value: "at", labelId: "zaicode.scheduler.trigger.at.label", titleId: "zaicode.scheduler.trigger.at.title" },
];

export const ZAICODE_SCHEDULE_STATE_IDS: Record<string, string> = {
  disabled: "zaicode.scheduler.state.off",
  "waiting-time": "zaicode.scheduler.state.ready",
  "waiting-reset": "zaicode.scheduler.state.readyWaitsReset",
  "waiting-quota": "zaicode.scheduler.state.waitsQuota",
  "waiting-project": "zaicode.scheduler.state.blocked",
  due: "zaicode.scheduler.state.firing",
  missed: "zaicode.scheduler.state.missed",
  done: "zaicode.scheduler.state.done",
  invalid: "zaicode.scheduler.state.checkSettings",
};

/** English mirrors of the state ids (kept for non-React readers and tests). */
export const ZAICODE_SCHEDULE_STATE_TEXT: Record<string, string> = {
  disabled: "off",
  "waiting-time": "ready",
  "waiting-reset": "ready · waits for reset",
  "waiting-quota": "waits for quota",
  "waiting-project": "blocked",
  due: "firing",
  missed: "missed",
  done: "done",
  invalid: "check settings",
};

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: readonly { value: T; label?: string; labelId?: string; title?: string; titleId?: string }[];
  onChange: (value: T) => void;
}) {
  const { intl } = useZCodeIntl();
  return (
    <div className="flex flex-wrap gap-px">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.titleId ? intl.formatMessage({ id: option.titleId }) : option.title}
          className={cn(
            "border px-1.5 py-0.5",
            option.value === value
              ? "border-[var(--zaicode-highlight,var(--color-border-hover))] bg-selected text-foreground"
              : "border-border text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
          onClick={() => onChange(option.value)}
        >
          {option.labelId ? intl.formatMessage({ id: option.labelId }) : option.label}
        </button>
      ))}
    </div>
  );
}

function useProjects(): { path: string; name: string }[] {
  const tabs = useTabStore((state) => state.tabs);
  return useMemo(() => {
    const { projectWorkspaceTabs } = partitionWorkspaceTabsByPurpose(tabs.filter(isWorkspaceTab));
    const seen = new Set<string>();
    const projects: { path: string; name: string }[] = [];
    for (const tab of projectWorkspaceTabs) {
      const key = tab.workspacePath.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      projects.push({ path: tab.workspacePath, name: projectNameOf(tab.workspacePath) });
    }
    return projects.sort((left, right) => left.name.localeCompare(right.name));
  }, [tabs]);
}

function useNow(stepMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), stepMs);
    return () => window.clearInterval(timer);
  }, [stepMs]);
  return now;
}

interface RunnerOption {
  id: string;
  label: string;
  /**
   * REQ-005: the subscription a pool: runner bills (null for every other
   * runner). Execution target, subscription account, model and watch target
   * stay four separate facts; the row renders each from its own source.
   */
  subscription?: { label: string; vendor: string; engineId: string | null };
}

function useRunnerOptions(agents: readonly ZaicodeAgentDefinition[]) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const models = useModelSelectionServiceView(readZaicodeQueueServices()?.modelSelection);
  const engines = useZaicodeEngines();
  const subscriptions = useZaicodeSubscriptions();
  const prefs = useZaicodeUiPrefs((state) => state.schedulerIneligible);
  const accounts = pickZaicodeSchedulerEligibleAccounts(
    engines.accounts.filter((account) => account.status !== "cli-missing" && !isZaicodeMetricsOnlyAccount(account)),
    { schedulerIneligible: prefs },
  );
  const watchedAccounts = pickZaicodeSchedulerEligibleAccounts(engines.accounts, { schedulerIneligible: prefs });
  const runners: RunnerOption[] = [
    {
      id: ZAICODE_AUTOSTART_INAPP_ENGINE,
      label: fmt("zaicode.scheduler.runnerStart"),
    },
    ...agents
      .filter((agent) => agent.enabled)
      .map((agent) => ({
        id: `${ZAICODE_AUTOSTART_AGENT_PREFIX}${agent.id}`,
        label: fmt("zaicode.scheduler.runnerAgent", { name: agent.name }),
      })),
    ...accounts.map((account) => ({
      id: account.id,
      label: fmt("zaicode.scheduler.runnerCli", { short: account.short, label: account.label }),
    })),
    ...(models.state.status === "ready"
      ? models.state.view.providers.flatMap((provider) =>
          provider.models.map((model) => {
            const subscription = zaicodePoolSubscription(
              provider.providerId,
              subscriptions.accounts,
              subscriptions.providerAccount,
              engines.accounts,
            );
            return {
              id: `pool:${provider.providerId}/${model.modelId}`,
              label: subscription
                ? fmt("zaicode.scheduler.runnerPoolSub", { provider: provider.providerName || provider.providerId, model: model.modelId, sub: subscription.label })
                : fmt("zaicode.scheduler.runnerPool", { provider: provider.providerName || provider.providerId, model: model.modelId }),
              ...(subscription ? { subscription } : {}),
            };
          }),
        )
      : []),
  ];
  const watch: RunnerOption[] = watchedAccounts.map((account) => ({
    id: account.id,
    label: `${account.short} ${account.label}`,
  }));
  return { runners, watch, accounts, watchedAccounts };
}

/** Countdown text for a schedule's next moment. */
function dueText(dueAt: number | null, now: number, fmt: (id: string, values?: Record<string, string | number>) => string): string {
  if (!dueAt) return "";
  return dueAt > now ? fmt("zaicode.scheduler.dueIn", { duration: formatZaicodeDuration(dueAt - now) }) : fmt("zaicode.scheduler.dueNow");
}

/**
 * SCHEDULER (SRC-038): make subscriptions and agents work by themselves -- no
 * 5-hour window lost. Presets first, then every schedule with its state.
 */
export function ZaicodeSchedulerPanel({
  agents,
  onEnableAutopilot,
}: {
  agents: readonly ZaicodeAgentDefinition[];
  onEnableAutopilot?: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const jobs = useZaicodeAutostartJobs();
  const autopilot = useZaicodeStore((state) => state.autoRun);
  const projects = useProjects();
  const now = useNow(5000);
  const { runners, watch, accounts, watchedAccounts } = useRunnerOptions(agents);
  const { settings, update } = useSettings();
  const current = readZaicodeCurrentWorkspace()?.path ?? projects[0]?.path ?? "";
  const firstReady = watchedAccounts.find((account) => account.status === "ready")?.id ?? "";
  const upcoming = zaicodeUpcomingSchedules(
    jobs,
    (job) => decideZaicodeAutostartJob(job, now),
    autopilot,
  ).slice(0, 3);
  const labelOf = (id: string) => runners.find((runner) => runner.id === id)?.label ?? id;

  // A reset preset in one project runs on the subscription itself; in a section it goes through
  // the queue (hit-and-go agent) and watches that subscription's window.
  const addPreset = (preset: (typeof ZAICODE_SCHEDULE_PRESETS)[number]) => {
    const section = preset.patch.targetKind === "section";
    const ownEngine = Boolean(preset.needsEngine && firstReady && accounts.some((account) => account.id === firstReady) && !section);
    addZaicodeAutostartJob({
      projectPath: current,
      engineId: ownEngine ? firstReady : ZAICODE_AUTOSTART_INAPP_ENGINE,
      ...(preset.needsEngine && firstReady && !ownEngine ? { watchEngineId: firstReady } : {}),
      ...preset.patch,
      name: fmt(`zaicode.scheduler.presetName.${preset.id}`),
    });
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto p-3 text-ui-xs"
      data-zaicode-scheduler
      data-zaicode-help="scheduler"
    >
      <section className="flex flex-col gap-2 border border-border bg-card p-3">
        {!autopilot && upcoming.length > 0 ? (
          <div
            className="flex flex-wrap items-center gap-2 border border-[var(--color-warning)] p-2 text-foreground"
            role="status"
            data-zaicode-scheduler-autopilot
          >
            <span>{fmt("zaicode.scheduler.autopilotOffNotice")}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={!onEnableAutopilot}
              onClick={onEnableAutopilot}
            >
              {fmt("zaicode.scheduler.enableAutopilot")}
            </Button>
          </div>
        ) : null}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-[640px]">
            <h2 className="flex items-center gap-2 text-ui-lg text-foreground">
              <CalendarClock className="size-4" />
              {fmt("zaicode.scheduler.title")}
            </h2>
            <p className="mt-1 text-foreground-subtle">
              {fmt("zaicode.scheduler.introBefore")}<code>{ZAICODE_HIT_AND_GO_PROMPT}</code>{fmt("zaicode.scheduler.introAfter")}
            </p>
          </div>
          <div className="flex flex-col items-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!current}
              onClick={() =>
                addZaicodeAutostartJob({
                  projectPath: current,
                  engineId: ZAICODE_AUTOSTART_INAPP_ENGINE,
                  trigger: "daily",
                })
              }
            >
              <Plus className="size-3.5" />
              {fmt("zaicode.scheduler.newSchedule")}
            </Button>
            <label
              className="flex items-center gap-2 text-foreground-subtle"
              title={fmt("zaicode.scheduler.keepAwakeTitle")}
            >
              <Switch
                checked={settings?.keepAwakeWhileRunning ?? false}
                onCheckedChange={(value) => void update({ keepAwakeWhileRunning: value })}
              />
              {fmt("zaicode.scheduler.keepAwakeLabel")}
            </label>
          </div>
        </div>
        <div
          className="flex flex-col gap-1 border-t border-border pt-2"
          data-zaicode-scheduler-next
        >
          <span className="text-foreground-subtlest">{fmt("zaicode.scheduler.nextUp")}</span>
          {upcoming.length === 0 ? (
            <span className="text-foreground-subtle">{fmt("zaicode.scheduler.nothingArmed")}</span>
          ) : (
            upcoming.map(({ job, decision }) => {
              const moments = zaicodeScheduleMoments(job, decision, now);
              return (
                <span key={job.id} className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 border border-[var(--zaicode-highlight,var(--color-border-hover))] px-1 tabular-nums text-foreground">
                    {zaicodeScheduleWaitsForAutopilot(decision, autopilot)
                      ? fmt("zaicode.scheduler.pausedAutopilotOff")
                      : dueText(moments.nextAt, now, fmt) ||
                        (moments.lastMissed ? fmt("zaicode.scheduler.state.missed") : fmt(ZAICODE_SCHEDULE_STATE_IDS[decision.state] ?? decision.state))}
                  </span>
                  <span className="min-w-0 truncate text-foreground">{job.name || fmt("zaicode.scheduler.scheduleFallback")}</span>
                  <span className="min-w-0 truncate text-foreground-subtlest">
                    {describeZaicodeSchedule(job, labelOf(job.engineId), fmt)}
                  </span>
                </span>
              );
            })
          )}
        </div>
        <div className="flex flex-col gap-1 border-t border-border pt-2">
          <span className="text-foreground-subtlest">{fmt("zaicode.scheduler.presetsLabel")}</span>
          <div className="flex flex-wrap gap-1">
            {ZAICODE_SCHEDULE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={!current}
                title={`${fmt(preset.hintId)}${preset.needsEngine && !firstReady ? fmt("zaicode.scheduler.presetNoEngineSuffix") : ""}`}
                className="border border-border px-1.5 py-0.5 text-foreground-subtle hover:bg-hover hover:text-foreground disabled:opacity-40"
                onClick={() => addPreset(preset)}
              >
                + {fmt(preset.labelId)}
              </button>
            ))}
          </div>
        </div>
      </section>
      <div className="mt-3 flex flex-col gap-2">
        {jobs.length === 0 ? <p className="text-foreground-subtlest">{fmt("zaicode.scheduler.noSchedules")}</p> : null}
        {jobs.map((job) => (
          <ZaicodeScheduleRow
            key={job.id}
            job={job}
            now={now}
            projects={projects}
            runners={runners}
            watch={watch}
          />
        ))}
      </div>
    </div>
  );
}

export function ZaicodeScheduleRow({
  job,
  now,
  projects,
  runners,
  watch,
}: {
  job: ZaicodeAutostartJob;
  now: number;
  projects: { path: string; name: string }[];
  runners: RunnerOption[];
  watch: RunnerOption[];
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  useZaicodeDisabledProjects();
  const decision = decideZaicodeAutostartJob(job, now);
  const moments = zaicodeScheduleMoments(job, decision, now);
  const autopilot = useZaicodeStore((state) => state.autoRun);
  const paused = zaicodeScheduleWaitsForAutopilot(decision, autopilot);
  const activity = zaicodeScheduleActivity(job, (id) => runners.find((runner) => runner.id === id)?.label ?? id, fmt);
  const resultIsActive = job.continuationRuns.some((run) => !["complete", "stopped"].includes(run.state) && run.result === job.lastResult);
  const update = (patch: Partial<ZaicodeAutostartJob>) => updateZaicodeAutostartJob(job.id, patch);
  const projectKnown = projects.some((project) => project.path === job.projectPath);
  // T-319: a schedule blocked only because its project is OFF offers to switch
  // that one project back on. A section schedule can name several switched-off
  // projects, so it keeps the explanation instead of a bulk switch.
  const [enabling, setEnabling] = useState(false);
  const [enableError, setEnableError] = useState("");
  const enableKey =
    decision.state === "waiting-project" && decision.reason === "project switched off"
      ? zaicodeScheduleEnableKey(job)
      : null;
  const enableProject = () => {
    if (!enableKey || enabling) return;
    setEnabling(true);
    setEnableError("");
    // The mutator mirrors the queue service's authoritative list; the row
    // recomputes its decision from that mirror, so nothing is fired by hand.
    void setZaicodeProjectDisabled(enableKey, false)
      .then(() => {
        if (isZaicodeProjectDisabled(enableKey)) {
          setEnableError(fmt("zaicode.scheduler.enableErrorConfirm"));
        }
      })
      .catch((error: unknown) => setEnableError(String(error)))
      .finally(() => setEnabling(false));
  };
  const watchesOwnEngine =
    !job.engineId.startsWith("pool:") && !job.engineId.startsWith(ZAICODE_AUTOSTART_AGENT_PREFIX);
  const resetTrigger = job.trigger === "reset" || job.trigger === "everyReset";
  // REQ-005: the subscription this run bills (pool: runners only), kept apart
  // from the execution target (Who) and the reset-watch target (Watch).
  const backing = runners.find((runner) => runner.id === job.engineId)?.subscription ?? null;
  const watchNote =
    resetTrigger && !watchesOwnEngine
      ? zaicodeSchedulerWatchNote(backing, job.watchEngineId, (id) => watch.find((entry) => entry.id === id)?.label ?? null)
      : null;
  const select = "max-w-[240px] border border-border bg-background px-1 py-0.5 text-foreground";
  return (
    <div
      className={cn("flex flex-col gap-1.5 border border-border p-2", !job.enabled && "opacity-70")}
      data-zaicode-schedule={job.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Switch checked={job.enabled} onCheckedChange={(enabled) => update({ enabled })} />
        <input
          className="w-44 border border-border bg-background px-1 py-0.5 text-foreground"
          placeholder={fmt("zaicode.scheduler.namePlaceholder")}
          defaultValue={job.name}
          onBlur={(event) => update({ name: event.target.value })}
        />
        {activity ? <span className="border border-border px-1 text-foreground" title={activity.titleLines.map((line) => fmt("zaicode.scheduler.activityLine", line)).join("\n")} data-zaicode-schedule-activity>{fmt(activity.textId, activity.textValues)}</span> : null}
        {moments.lastAt > 0 ? (
          // T-481 (SRC-344): LAST is its own field. A missed recurring occurrence
          // lives here (with its outcome) instead of occupying the Next slot and
          // stranding it on a past moment.
          <span
            className="border border-border px-1 text-foreground-subtle"
            title={moments.lastMissed ? fmt("zaicode.scheduler.lastTitleMissed") : fmt("zaicode.scheduler.lastTitle")}
            data-zaicode-schedule-last
          >
            {fmt("zaicode.scheduler.lastLabel")}
            {moments.lastMissed
              ? fmt("zaicode.scheduler.lastMissedAgo", { duration: formatZaicodeDuration(now - moments.lastAt) })
              : fmt("zaicode.scheduler.lastAgo", { duration: formatZaicodeDuration(now - moments.lastAt) })}
          </span>
        ) : null}
        <span
          className={cn(
            "border px-1",
            decision.state === "due" && !paused
              ? "border-[#4f9a2f] text-[#7fc35a]"
              : decision.state === "missed" || decision.state === "invalid" || decision.state === "waiting-project"
                ? "border-[#c8502a] text-[#e07a55]"
                : job.enabled
                  ? "border-[var(--zaicode-highlight,var(--color-border-hover))] text-foreground"
                  : "border-border text-foreground-subtle",
          )}
          title={paused ? fmt("zaicode.scheduler.enableAutopilotTitle") : decision.reason}
          data-zaicode-schedule-next
        >
          {fmt("zaicode.scheduler.nextLabel")}
          {paused
            ? fmt("zaicode.scheduler.pausedAutopilotOff")
            : decision.state === "waiting-project" ? fmt("zaicode.scheduler.blockedWithReason", { reason: decision.reason })
            : fmt(ZAICODE_SCHEDULE_STATE_IDS[decision.state] ?? decision.state)}
          {moments.nextAt !== null && moments.nextAt > now
            ? (paused
                ? fmt("zaicode.scheduler.nextPlannedIn", { duration: formatZaicodeDuration(moments.nextAt - now) })
                : fmt("zaicode.scheduler.nextIn", { duration: formatZaicodeDuration(moments.nextAt - now) }))
            : ""}
        </span>
        {enableKey ? (
          <Button
            size="sm"
            variant="outline"
            disabled={enabling}
            data-zaicode-schedule-enable-project={enabling ? "pending" : "ready"}
            title={fmt("zaicode.scheduler.enableProjectTitle")}
            onClick={enableProject}
          >
            {enabling ? fmt("zaicode.scheduler.enabling") : fmt("zaicode.scheduler.enableProject")}
          </Button>
        ) : null}
        {enableError ? (
          <span role="alert" className="text-ui-xs text-destructive">
            {enableError}
          </span>
        ) : null}
        <span className="flex-1" />
        <Button
          size="sm"
          variant="outline"
          title={fmt("zaicode.scheduler.runNowTitle")}
          onClick={() => { void runZaicodeAutostartNow(job.id); }}
        >
          <Play className="size-3.5" />
        </Button>
        <Button
          size="sm"
          variant="outline"
          title={fmt("zaicode.scheduler.deleteTitle")}
          onClick={() => removeZaicodeAutostartJob(job.id)}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-foreground-subtle">
        <span>{fmt("zaicode.scheduler.where")}</span>
        <Segmented
          value={job.targetKind}
          options={[
            { value: "project", labelId: "zaicode.scheduler.targetProject" },
            { value: "section", labelId: "zaicode.scheduler.targetSection", titleId: "zaicode.scheduler.targetSectionTitle" },
          ]}
          onChange={(targetKind) => update({ targetKind })}
        />
        {job.targetKind === "section" ? (
          <select
            className={select}
            value={job.section}
            onChange={(event) => update({ section: event.target.value })}
          >
            {ZAICODE_SLOT_GROUPS.map((group) => (
              <option key={group} value={group}>
                {group}
              </option>
            ))}
          </select>
        ) : (
          <select
            className={select}
            value={job.projectPath}
            onChange={(event) => update({ projectPath: event.target.value })}
          >
            {!projectKnown ? (
              <option value={job.projectPath}>{projectNameOf(job.projectPath)}</option>
            ) : null}
            {projects.map((project) => (
              <option key={project.path} value={project.path}>
                {project.name}
              </option>
            ))}
          </select>
        )}
        <span>{fmt("zaicode.scheduler.who")}</span>
        <select
          className={select}
          value={job.engineId}
          onChange={(event) => update({ engineId: event.target.value })}
        >
          {!runners.some((runner) => runner.id === job.engineId) ? (
            <option value={job.engineId}>{job.engineId}</option>
          ) : null}
          {runners.map((runner) => (
            <option key={runner.id} value={runner.id}>
              {runner.label}
            </option>
          ))}
        </select>
        {backing ? (
          <span title={fmt("zaicode.scheduler.subscriptionBillsTitle", { label: backing.label, vendor: backing.vendor })}>
            {fmt("zaicode.scheduler.subscriptionLabel")}{backing.label}
          </span>
        ) : null}
        {!watchesOwnEngine ? (
          <>
            <span title={fmt("zaicode.scheduler.watchTitle")}>
              {fmt("zaicode.scheduler.watch")}
            </span>
            <select
              className={select}
              value={job.watchEngineId}
              onChange={(event) => update({ watchEngineId: event.target.value, firedEvents: [] })}
            >
              <option value="">{fmt("zaicode.scheduler.noSubscription")}</option>
              {watch.map((engine) => (
                <option key={engine.id} value={engine.id}>
                  {engine.label}
                </option>
              ))}
            </select>
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-foreground-subtle">
        <span>{fmt("zaicode.scheduler.when")}</span>
        <Segmented
          value={job.trigger}
          options={TRIGGERS}
          onChange={(trigger) => update({ trigger, firedEvents: [] })}
        />
        {job.trigger === "at" ? (
          <ZaicodeMomentField value={job.at} onChange={(at) => update({ at, enabled: true })} />
        ) : null}
        {job.trigger === "daily" ? (
          <ZaicodeTimeField
            minute={parseZaicodeClockText(job.dailyTime) ?? 9 * 60}
            ariaLabel={fmt("zaicode.scheduler.dailyAtAria")}
            onChange={(minute) => update({ dailyTime: formatZaicodeClockMinute(minute) })}
          />
        ) : null}
        {job.trigger === "interval" ? (
          <label className="flex items-center gap-1">
            {fmt("zaicode.scheduler.everyLabel")}
            <input
              type="number"
              min={5}
              step={5}
              className="w-16 border border-border bg-background px-1 py-0.5 text-foreground"
              value={job.intervalMinutes}
              onChange={(event) => update({ intervalMinutes: Number(event.target.value) })}
            />
            {fmt("zaicode.scheduler.minutesUnit")}
          </label>
        ) : null}
        {resetTrigger ? (
          <Segmented
            value={job.window}
            options={[
              { value: "five_hour", labelId: "zaicode.scheduler.window5h" },
              { value: "weekly", labelId: "zaicode.scheduler.windowWeekly" },
              { value: "monthly", labelId: "zaicode.scheduler.windowMonthly" },
            ]}
            onChange={(window) => update({ window, firedEvents: [] })}
          />
        ) : null}
        {resetTrigger ? (
          <label className="flex items-center gap-1" title={fmt("zaicode.scheduler.startAtTitle")}>
            <span>{fmt("zaicode.scheduler.startAtLabel")}</span>
            <ZaicodeMomentField
              value={job.initialAt}
              onChange={(initialAt) => update({ initialAt })}
            />
            {job.initialAt !== null ? (
              <button
                type="button"
                className="px-1 hover:text-foreground"
                title={fmt("zaicode.scheduler.clearInitialStartTitle")}
                onClick={() => update({ initialAt: null })}
              >
                ×
              </button>
            ) : null}
          </label>
        ) : null}
        {resetTrigger && !watchesOwnEngine && watchNote ? (
          <span className={watchNote.tone === "same" ? "text-foreground-subtlest" : "text-[#e07a55]"}>{fmt(watchNote.textId, watchNote.textValues)}</span>
        ) : null}
        {resetTrigger && !watchesOwnEngine && !watchNote && !job.watchEngineId ? (
          <span className="text-[#e07a55]">{fmt("zaicode.scheduler.pickSubscriptionWatch")}</span>
        ) : null}
        <label
          className="flex items-center gap-1"
          title={fmt("zaicode.scheduler.stopAtTitle")}
        >
          {fmt("zaicode.scheduler.stopAtLabel")}
          <ZaicodeTimeField
            minute={job.stopAt ? parseZaicodeClockText(job.stopAt) : null}
            ariaLabel={fmt("zaicode.scheduler.stopAtAria")}
            onChange={(minute) => update({ stopAt: formatZaicodeClockMinute(minute) })}
            onClear={() => update({ stopAt: "" })}
          />
          {job.stopAt ? (
            <button
              type="button"
              className="px-1 hover:text-foreground"
              title={fmt("zaicode.scheduler.noStopTitle")}
              onClick={() => update({ stopAt: "" })}
            >
              ×
            </button>
          ) : null}
        </label>
      </div>
      <ZaicodeSchedulePrompt value={job.prompt} onChange={(prompt) => update({ prompt })} />
      <ZaicodeScheduleConditions job={job} inApp={!watchesOwnEngine} onChange={update} />
      <ZaicodeScheduleContinuation job={job} runners={runners} onChange={update} />
      <div className="flex flex-wrap items-center gap-2 text-foreground-subtle">
        <label
          className="flex items-center gap-1"
          title={fmt("zaicode.scheduler.delayTitle")}
        >
          {fmt("zaicode.scheduler.delayLabel")}
          <input
            type="number"
            min={0}
            max={3600}
            className="w-14 border border-border bg-background px-1 py-0.5 text-foreground"
            value={job.safetyDelaySeconds}
            onChange={(event) => update({ safetyDelaySeconds: Number(event.target.value) })}
          />
          s
        </label>
        <label
          className="flex items-center gap-1"
          title={fmt("zaicode.scheduler.catchUpTitle")}
        >
          {fmt("zaicode.scheduler.catchUpLabel")}
          <input
            type="number"
            min={1}
            max={1440}
            className="w-14 border border-border bg-background px-1 py-0.5 text-foreground"
            value={Math.round(job.catchUpSeconds / 60)}
            onChange={(event) => update({ catchUpSeconds: Number(event.target.value) * 60 })}
          />
          {fmt("zaicode.schedulerPanel.min")}
        </label>
        <label
          className="flex items-center gap-1"
          title={fmt("zaicode.scheduler.waitForQuotaTitle")}
        >
          <Switch
            checked={job.requireQuota}
            onCheckedChange={(requireQuota) => update({ requireQuota })}
          />
          {fmt("zaicode.scheduler.waitForQuota")}
        </label>
      </div>
      <div className="text-foreground-subtlest">
        {describeZaicodeSchedule(
          job,
          runners.find((runner) => runner.id === job.engineId)?.label ?? job.engineId,
          fmt,
        )}
        {job.lastResult && !resultIsActive ? <div data-zaicode-schedule-result>{fmt("zaicode.scheduler.lastResultLine", { result: job.lastResult })}</div> : null}
      </div>
    </div>
  );
}
