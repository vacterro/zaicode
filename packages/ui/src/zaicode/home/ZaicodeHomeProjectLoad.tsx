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
import type { ZaicodeHomeProjectRow } from "./ZaicodeHomeFleet.js";

const TITLE = "Project Resource Monitor";
const UNKNOWN: ZaicodeProjectResourceTotals = { cpuPercent: null, memoryBytes: null, processCount: 0 };
const HISTORY_WINDOWS = [1, 5, 15, 60] as const;
const SORT_LABELS = {
  cpu: "CPU",
  ram: "RAM",
  activity: "Activity",
  sustained: "Average CPU",
  idle: "Suspected idle load",
};
const ROLE_LABELS = {
  agent: "Executor agents",
  "agent-child": "Agent subprocesses",
  mcp: "Project MCP tools",
  "director-inference": "Director inference",
  shared: "Shared infrastructure",
};

function formatCpu(percent: number | null): string {
  return percent === null ? "—" : `${percent.toFixed(1)}%`;
}

function ramPercent(bytes: number | null, total: number): number | null {
  return bytes !== null && total > 0 ? bytes / total * 100 : null;
}

function ResourceBar({ percent, label }: { percent: number | null; label: string }) {
  return (
    <span
      className="block h-1 overflow-hidden border border-border bg-background"
      role="img"
      aria-label={`${label} ${percent === null ? "unavailable" : formatCpu(percent)}`}
    >
      <span className="block h-full bg-[var(--zaicode-highlight,var(--color-warning))]" style={{ width: `${projectCpuBarWidth(percent)}%` }} />
    </span>
  );
}

function ProjectHistory({ workspaceKey, sampledAt, minutes }: { workspaceKey: string; sampledAt: number; minutes: number }) {
  const stats = projectResourceHistory.summarize(workspaceKey, minutes * 60_000, sampledAt);
  const growth = stats.ramGrowth;
  const chart = stats.samples.slice(-36);
  return (
    <div className="mt-1 grid gap-1 tabular-nums">
      <p>CPU average {formatCpu(stats.averageCpu)} · peak {formatCpu(stats.peakCpu)}</p>
      <p>RAM average {formatProjectBytes(stats.averageRam)} · peak {formatProjectBytes(stats.peakRam)}</p>
      <p>RAM change {growth === null ? "—" : `${growth < 0 ? "−" : "+"}${formatProjectBytes(Math.abs(growth))}`}</p>
      {chart.some(({ cpu }) => cpu !== null) && (
        <div className="flex h-8 gap-px border border-border" role="img" aria-label="Recent machine CPU samples">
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
  const refreshMs = useZaicodeSidebarPrefs((state) => ZAICODE_RESOURCE_REFRESH_MS[state.resourcePreset].monitor);
  useZaicodeProjectResourceConsumer(true, refreshMs);
  const snapshot = useZaicodeProjectResources((state) => state.snapshot);
  const view = useZaicodeProjectResources((state) => state.usage);
  const unavailable = useZaicodeProjectResources((state) => state.unavailable);
  const oldestHostSample = useMemo(() => snapshot?.processes.reduce(
    (oldest, row) => Math.min(oldest, row.sampledAt ?? oldest), snapshot.sampledAt,
  ), [snapshot]);
  const [sort, setSort] = useState<keyof typeof SORT_LABELS>("cpu");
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
      <ZaicodeHomeCard title={TITLE} widget="load">
        <p className="text-foreground-subtlest">
          {unavailable ? "Resource sampling is unavailable." : "Sampling…"}
        </p>
      </ZaicodeHomeCard>
    );
  }

  const { system, sampledAt } = snapshot;
  return (
    <ZaicodeHomeCard title={TITLE} widget="load">
      <div className="grid gap-1 tabular-nums">
        <p>Machine CPU {formatCpu(system.cpuSampled === false ? null : system.cpuPercent)} · RAM {formatProjectBytes(system.memoryUsedBytes)} ({formatCpu(ramPercent(system.memoryUsedBytes, system.memoryTotalBytes))})</p>
        <p>ZAICODE {formatCpu(view.app.cpuPercent)} · {formatProjectBytes(view.app.memoryBytes)}</p>
        <p>Shared {formatCpu(view.shared.cpuPercent)} · {formatProjectBytes(view.shared.memoryBytes)}</p>
        <p className="text-foreground-subtlest" title={new Date(sampledAt).toLocaleTimeString()}>
          Sample {Math.max(0, Math.floor((Date.now() - sampledAt) / 1000))}s ago
          {oldestHostSample !== undefined && sampledAt - oldestHostSample >= 5_000 &&
            ` · Host data ${Math.floor((Date.now() - oldestHostSample) / 1000)}s old`}
          {unavailable && " · refresh failed"}
        </p>
      </div>
      {rows.length > 0 ? (
        <>
          <div className="mb-1 mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
            <label className="flex items-center gap-1">
              Sort
              <select className="border border-border bg-background" value={sort} onChange={(event) => {
                setSort(event.currentTarget.value as keyof typeof SORT_LABELS);
              }}>
                {Object.entries(SORT_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1">
              History
              <select className="border border-border bg-background" value={historyMinutes} onChange={(event) => {
                setHistoryMinutes(Number(event.currentTarget.value));
              }}>
                {HISTORY_WINDOWS.map((minutes) => <option key={minutes} value={minutes}>{minutes} min</option>)}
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
                        <ResourceBar label="Machine CPU" percent={usage.cpuPercent} />
                      </span>
                      <span className="min-w-0">
                        <span className="block">RAM {formatProjectBytes(usage.memoryBytes)}</span>
                        <ResourceBar label="Machine RAM" percent={ramPercent(usage.memoryBytes, system.memoryTotalBytes)} />
                      </span>
                    </span>
                    <span className="block text-foreground-subtlest">{usage.processCount || "—"} processes{remoteClient && " · local client"}</span>
                    {suspectedIdle && <span className="block text-[var(--color-warning)]">Sustained CPU while idle</span>}
                  </summary>
                  <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 tabular-nums">
                    {Object.entries(usage.roles).map(([role, total]) => (
                      <div key={role} className="contents">
                        <dt>{ROLE_LABELS[role as keyof typeof ROLE_LABELS]}</dt>
                        <dd>{formatCpu(total.cpuPercent)} · {formatProjectBytes(total.memoryBytes)} · {total.processCount}</dd>
                      </div>
                    ))}
                    <dt>Disk · GPU · Network</dt>
                    <dd>N/A</dd>
                  </dl>
                  {inspect === key && <ProjectHistory workspaceKey={key} sampledAt={sampledAt} minutes={historyMinutes} />}
                </details>
              </li>
            ))}
          </ul>
        </>
      ) : <p className="mt-1 text-foreground-subtlest">No projects open.</p>}
      <p className="mt-1 text-foreground-subtlest">RAM per process is resident working set. Shared pages may appear more than once.</p>
    </ZaicodeHomeCard>
  );
}
