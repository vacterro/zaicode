import type { ResourceUsageOwnership, ResourceUsageProcess } from "./protocol.js";
import { resolveWorkspaceKey } from "./task-realtime-core.js";

export interface ZaicodeProjectResourceTotals {
  cpuPercent: number | null;
  memoryBytes: number | null;
  processCount: number;
}

export interface ZaicodeProjectResourceRow extends ZaicodeProjectResourceTotals {
  workspaceKey: string;
  workspacePath: string;
  execution: ResourceUsageOwnership["execution"];
  roles: Partial<Record<ResourceUsageOwnership["role"], ZaicodeProjectResourceTotals>>;
}

export function projectResourceWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  const key = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
  if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(key)) return key;
  const path = key.replace(/\\/g, "/").toLowerCase();
  const root = path.startsWith("//") ? "//" : path.slice(0, 3);
  const parts: string[] = [];
  const rootParts = root === "//" ? 2 : 0;
  for (const part of path.slice(root.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > rootParts) parts.pop();
    } else {
      parts.push(part);
    }
  }
  return root + parts.join("/");
}

function emptyTotals(): ZaicodeProjectResourceTotals {
  return { cpuPercent: 0, memoryBytes: 0, processCount: 0 };
}

function includeProcess(total: ZaicodeProjectResourceTotals, process: ResourceUsageProcess): void {
  total.processCount++;
  total.cpuPercent = process.sampled && process.cpuSampled !== false && total.cpuPercent !== null
    ? total.cpuPercent + process.cpuPercent
    : null;
  total.memoryBytes = process.sampled && total.memoryBytes !== null
    ? total.memoryBytes + process.memoryBytes
    : null;
}

export function aggregateZaicodeProjectResources(processes: readonly ResourceUsageProcess[]): {
  projects: ZaicodeProjectResourceRow[];
  shared: ZaicodeProjectResourceTotals;
  app: ZaicodeProjectResourceTotals;
} {
  const byWorkspace = new Map<string, ZaicodeProjectResourceRow>();
  const shared = emptyTotals();
  const app = emptyTotals();
  const seen = new Set<number>();
  for (const process of processes) {
    if (seen.has(process.pid)) continue;
    seen.add(process.pid);
    includeProcess(app, process);
    const owner = process.ownership;
    if (!owner || owner.role === "shared") {
      includeProcess(shared, process);
      continue;
    }
    const workspaceKey = projectResourceWorkspaceKey(owner.workspacePath, owner.workspaceIdentity);
    let row = byWorkspace.get(workspaceKey);
    if (!row) {
      row = {
        workspaceKey,
        workspacePath: owner.workspacePath,
        execution: owner.execution,
        roles: {},
        ...emptyTotals(),
      };
      byWorkspace.set(workspaceKey, row);
    }
    includeProcess(row, process);
    includeProcess(row.roles[owner.role] ??= emptyTotals(), process);
  }
  const projects = [...byWorkspace.values()].sort((left, right) =>
    (right.cpuPercent ?? -1) - (left.cpuPercent ?? -1) ||
    (right.memoryBytes ?? -1) - (left.memoryBytes ?? -1) ||
    left.workspaceKey.localeCompare(right.workspaceKey),
  );
  return { projects, shared, app };
}

/** Machine-normalized CPU is already on the bar's percentage scale. */
export function projectCpuBarWidth(cpuPercent: number | null): number {
  return cpuPercent === null || !Number.isFinite(cpuPercent)
    ? 0
    : Math.max(0, Math.min(100, cpuPercent));
}

/** Compact binary units, shown in the same form throughout SAIHOME. */
export function formatProjectBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let unit = 0;
  let scaled = Math.max(0, bytes);
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${scaled.toFixed(unit >= 3 ? 1 : 0)} ${units[unit]}`;
}
