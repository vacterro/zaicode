import { useEffect, useMemo, useState } from "react";
import {
  formatProjectBytes,
  projectCpuBarWidth,
  projectResourceWorkspaceKey,
  type ZaicodeProjectResourceTotals,
} from "@zcode/shared";
import {
  projectResourceHistory,
  setProjectResourceHistoryActivity,
  useZaicodeProjectResourceConsumer,
  useZaicodeProjectResources,
} from "../zaicodeProjectResourceStore.js";
import { ZAICODE_RESOURCE_REFRESH_MS, useZaicodeSidebarPrefs } from "../zaicodeSidebarPrefs.js";
import { ZaicodeHomeCard } from "./ZaicodeHomeCards.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { ZaicodeHomeProjectRow } from "./ZaicodeHomeFleet.js";
import { uiLocale } from "@/i18n/activeText.js";

const UNKNOWN: ZaicodeProjectResourceTotals = { cpuPercent: null, memoryBytes: null, processCount: 0 };
const HISTORY_WINDOWS = [1, 5, 15, 60] as const;
const SORT_LABEL_IDS = {
  cpu: "zaicode.home.load.sort.cpu",
  ram: "zaicode.home.load.sort.ram",
  activity: "zaicode.home.load.sort.activity",
  sustained: "zaicode.home.load.sort.sustained",
  idle: "zaicode.home.load.sort.idle",
} as const;
const ROLE_LABEL_IDS = {
  agent: "zaicode.home.load.role.agent",
  "agent-child": "zaicode.home.load.role.agentChild",
  mcp: "zaicode.home.load.role.mcp",
  "director-inference": "zaicode.home.load.role.directorInference",
  shared: "zaicode.home.load.role.shared",
} as const;

function formatCpu(percent: number | null): string {
  return percent === null ? "—" : `${percent.toFixed(1)}%`;
}

function ramPercent(bytes: number | null, total: number): number | null {
  return bytes !== null && total > 0 ? bytes / total * 100 : null;
}

function ResourceBar({ percent, label }: { percent: number | null; label: string }) {
  const { intl } = useZCodeIntl();
  return (
    <span
      className="block h-1 overflow-hidden border border-border bg-background"
      role="img"
      aria-label={intl.formatMessage({ id: "zaicode.home.load.barLabel" }, { label, value: percent === null ? intl.formatMessage({ id: "zaicode.home.load.availableBar" }) : formatCpu(percent) })}
    >
      <span className="block h-full bg-[var(--zaicode-highlight,var(--color-warning))]" style={{ width: `${projectCpuBarWidth(percent)}%` }} />
    </span>
  );
}

function ProjectHistory({ workspaceKey, sampledAt, minutes }: { workspaceKey: string; sampledAt: number; minutes: number }) {
  const { intl } = useZCodeIntl();
  const stats = projectResourceHistory.summarize(workspaceKey, minutes * 60_000, sampledAt);
  const growth = stats.ramGrowth;
  const chart = stats.samples.slice(-36);
  return (
    <div className="mt-1 grid gap-1 tabular-nums">
      <p>{intl.formatMessage({ id: "zaicode.home.load.cpuAverage" }, { average: formatCpu(stats.averageCpu), peak: formatCpu(stats.peakCpu) })}</p>
      <p>{intl.formatMessage({ id: "zaicode.home.load.ramAverage" }, { average: formatProjectBytes(stats.averageRam), peak: formatProjectBytes(stats.peakRam) })}</p>
      <p>{intl.formatMessage({ id: "zaicode.home.load.ramChange" }, { value: growth === null ? "—" : `${growth < 0 ? "−" : "+"}${formatProjectBytes(Math.abs(growth))}` })}</p>
      {chart.some(({ cpu }) => cpu !== null) && (
        <div className="flex h-8 gap-px border border-border" role="img" aria-label={intl.formatMessage({ id: "zaicode.home.load.recentSamples" })}>
          {chart.map(({ at, cpu }) => (
            <div key={at} className="flex min-w-px flex-1 items-end" title={formatCpu(cpu)}>
              <div className="w-full bg-[var(--zaicode-highlight,var(--color-warning))]" style={{ height: `${projectCpuBarWidth(cpu)}%` }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ZaicodeHomeProjectLoad({ projects }: { projects: readonly ZaicodeHomeProjectRow[] }) {
  const { intl } = useZCodeIntl();
  const title = intl.formatMessage({ id: "zaicode.home.load.title" });
  const refreshMs = useZaicodeSidebarPrefs((state) => ZAICODE_RESOURCE_REFRESH_MS[state.resourcePreset].monitor);
  useZaicodeProjectResourceConsumer(true, refreshMs);
  const snapshot = useZaicodeProjectResources((state) => state.snapshot);
  const view = useZaicodeProjectResources((state) => state.usage);
  const unavailable = useZaicodeProjectResources((state) => state.unavailable);
  const oldestHostSample = useMemo(() => snapshot?.processes.reduce(
    (oldest, row) => Math.min(oldest, row.sampledAt ?? oldest), snapshot.sampledAt,
  ), [snapshot]);
  const [sort, setSort] = useState<keyof typeof SORT_LABEL_IDS>("cpu");
  const [historyMinutes, setHistoryMinutes] = useState(5);
  const [inspect, setInspect] = useState<string | null>(null);
  const idleCpuThreshold = useZaicodeSidebarPrefs((state) => state.resourceIdleCpuThreshold);
  const idleWindowMs = useZaicodeSidebarPrefs((state) => state.resourceIdleSeconds) * 1000;

  useEffect(() => {
    setProjectResourceHistoryActivity(new Map(projects.filter((project) => !project.disabled)
      .map((project) => [projectResourceWorkspaceKey(project.path, project.identity), project.state])));
    return () => setProjectResourceHistoryActivity(new Map());
  }, [projects]);

  const rows = useMemo(() => {
    const configured = new Map(projects.filter((project) => !project.disabled)
      .map((project) => [projectResourceWorkspaceKey(project.path, project.identity), project]));
    const asOf = snapshot?.sampledAt ?? 0;
    const rows = (view?.projects ?? []).map((usage) => {
      const project = configured.get(usage.workspaceKey);
      configured.delete(usage.workspaceKey);
      return {
        key: usage.workspaceKey,
        path: usage.workspacePath,
        name: project?.name ?? usage.workspacePath.split(/[\\/]/).filter(Boolean).at(-1) ?? usage.workspacePath,
        activity: project?.state ?? "unknown",
        active: (project?.sessionsRunning ?? 0) + (project?.workersRunning ?? 0),
        remoteClient: usage.execution === "remote-client",
        suspectedIdle: projectResourceHistory.idleCpu(usage.workspaceKey, asOf, idleCpuThreshold, idleWindowMs, refreshMs + 5_000),
        averageCpu: sort === "sustained"
          ? projectResourceHistory.summarize(usage.workspaceKey, historyMinutes * 60_000, asOf).averageCpu : null,
        usage,
      };
    });
    for (const [key, project] of configured) {
      rows.push({
        key,
        path: project.path,
        name: project.name,
        activity: project.state,
        active: project.sessionsRunning + project.workersRunning,
        remoteClient: false,
        suspectedIdle: false,
        averageCpu: null,
        usage: { ...UNKNOWN, workspaceKey: key, workspacePath: project.path, execution: "local", roles: {} },
      });
    }
    return rows.sort((a, b) => {
      if (sort === "ram") return (b.usage.memoryBytes ?? -1) - (a.usage.memoryBytes ?? -1);
      if (sort === "activity") return b.active - a.active;
      if (sort === "sustained") return (b.averageCpu ?? -1) - (a.averageCpu ?? -1);
      if (sort === "idle" && a.suspectedIdle !== b.suspectedIdle) return Number(b.suspectedIdle) - Number(a.suspectedIdle);
      return (b.usage.cpuPercent ?? -1) - (a.usage.cpuPercent ?? -1);
    });
  }, [historyMinutes, idleCpuThreshold, idleWindowMs, projects, refreshMs, snapshot, sort, view]);

  if (!view || !snapshot) {
    return (
      <ZaicodeHomeCard title={title} widget="load">
        <p className="text-foreground-subtlest">
          {unavailable ? intl.formatMessage({ id: "zaicode.home.load.unavailableText" }) : intl.formatMessage({ id: "zaicode.home.load.sampling" })}
        </p>
      </ZaicodeHomeCard>
    );
  }

  const { system, sampledAt } = snapshot;
  return (
    <ZaicodeHomeCard title={title} widget="load">
      <div className="grid gap-1 tabular-nums">
        <p>{intl.formatMessage({ id: "zaicode.home.load.machineCpuRam" }, { cpu: formatCpu(system.cpuSampled === false ? null : system.cpuPercent), memory: formatProjectBytes(system.memoryUsedBytes), ramPercent: formatCpu(ramPercent(system.memoryUsedBytes, system.memoryTotalBytes)) })}</p>
        <p>{intl.formatMessage({ id: "zaicode.home.load.zaicodeApp" }, { cpu: formatCpu(view.app.cpuPercent), memory: formatProjectBytes(view.app.memoryBytes) })}</p>
        <p>{intl.formatMessage({ id: "zaicode.home.load.shared" }, { cpu: formatCpu(view.shared.cpuPercent), memory: formatProjectBytes(view.shared.memoryBytes) })}</p>
        <p className="text-foreground-subtlest" title={new Date(sampledAt).toLocaleTimeString(uiLocale())}>
          {intl.formatMessage({ id: "zaicode.home.load.sampleAgo" }, { seconds: Math.max(0, Math.floor((Date.now() - sampledAt) / 1000)) })}
          {oldestHostSample !== undefined && sampledAt - oldestHostSample >= 5_000 &&
            intl.formatMessage({ id: "zaicode.home.load.hostDataOld" }, { seconds: Math.floor((Date.now() - oldestHostSample) / 1000) })}
          {unavailable && intl.formatMessage({ id: "zaicode.home.load.refreshFailed" })}
        </p>
      </div>
      {rows.length > 0 ? (
        <>
          <div className="mb-1 mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
            <label className="flex items-center gap-1">
              {intl.formatMessage({ id: "zaicode.home.load.sortLabel" })}
              <select className="border border-border bg-background" value={sort} onChange={(event) => {
                setSort(event.currentTarget.value as keyof typeof SORT_LABEL_IDS);
              }}>
                {Object.entries(SORT_LABEL_IDS).map(([key, labelId]) => <option key={key} value={key}>{intl.formatMessage({ id: labelId })}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1">
              {intl.formatMessage({ id: "zaicode.home.load.historyLabel" })}
              <select className="border border-border bg-background" value={historyMinutes} onChange={(event) => {
                setHistoryMinutes(Number(event.currentTarget.value));
              }}>
                {HISTORY_WINDOWS.map((minutes) => <option key={minutes} value={minutes}>{intl.formatMessage({ id: "zaicode.home.load.minutesOption" }, { minutes })}</option>)}
              </select>
            </label>
          </div>
          <ul className="max-h-80 space-y-1 overflow-y-auto">
            {rows.map(({ key, path, name, activity, remoteClient, suspectedIdle, usage }) => (
              <li key={key} data-testid="project-load-row">
                <details className="border border-border px-1.5 py-1" open={inspect === key}
                  onToggle={(event) => {
                    if (event.currentTarget.open) setInspect(key);
                    else setInspect((current) => current === key ? null : current);
                  }}>
                  <summary className="cursor-pointer" title={path}>
                    <span className="truncate">{name} <span className="text-foreground-subtlest">· {activity}</span></span>
                    <span className="grid grid-cols-2 gap-2 tabular-nums">
                      <span className="min-w-0">
                        <span className="block">CPU {formatCpu(usage.cpuPercent)}</span>
                        <ResourceBar label={intl.formatMessage({ id: "zaicode.home.load.machineCpu" })} percent={usage.cpuPercent} />
                      </span>
                      <span className="min-w-0">
                        <span className="block">RAM {formatProjectBytes(usage.memoryBytes)}</span>
                        <ResourceBar label={intl.formatMessage({ id: "zaicode.home.load.machineRam" })} percent={ramPercent(usage.memoryBytes, system.memoryTotalBytes)} />
                      </span>
                    </span>
                    <span className="block text-foreground-subtlest">{usage.processCount ? intl.formatMessage({ id: "zaicode.home.load.processesSuffix" }, { count: usage.processCount }) : "—"}{remoteClient && intl.formatMessage({ id: "zaicode.home.load.localClient" })}</span>
                    {suspectedIdle && <span className="block text-[var(--color-warning)]">{intl.formatMessage({ id: "zaicode.home.load.sustainedIdle" })}</span>}
                  </summary>
                  <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 tabular-nums">
                    {Object.entries(usage.roles).map(([role, total]) => (
                      <div key={role} className="contents">
                        <dt>{intl.formatMessage({ id: ROLE_LABEL_IDS[role as keyof typeof ROLE_LABEL_IDS] })}</dt>
                        <dd>{formatCpu(total.cpuPercent)} · {formatProjectBytes(total.memoryBytes)} · {total.processCount}</dd>
                      </div>
                    ))}
                    <dt>{intl.formatMessage({ id: "zaicode.home.load.diskGpuNetwork" })}</dt>
                    <dd>{intl.formatMessage({ id: "zaicode.home.load.na" })}</dd>
                  </dl>
                  {inspect === key && <ProjectHistory workspaceKey={key} sampledAt={sampledAt} minutes={historyMinutes} />}
                </details>
              </li>
            ))}
          </ul>
        </>
      ) : <p className="mt-1 text-foreground-subtlest">{intl.formatMessage({ id: "zaicode.home.load.noneOpen" })}</p>}
      <p className="mt-1 text-foreground-subtlest">{intl.formatMessage({ id: "zaicode.home.load.ramNote" })}</p>
    </ZaicodeHomeCard>
  );
}
