import { basename } from "node:path";
import {
  formatZCodeAgentProcessName,
  isRemoteWorkspaceIdentity,
  type HostResourceUsageProcess,
  type ResourceUsageOwnership,
  type ZCodeProcessChildProcess,
} from "@zcode/shared";
import type {
  ProcessResourceSample,
  ProcessResourceSampler,
} from "./processResourceSampler.js";

export interface ProcessResourceTreeTotals {
  sampledPids: number;
  rssKb: number;
  cpuPercent: number;
  /** Unknown telemetry is absent, never zero usage. */
  unknown: boolean;
}

export interface ProcessResourceTreeView {
  sample(signal?: AbortSignal): Promise<Map<number, ProcessResourceTreeTotals> | undefined>;
}

/** Aggregates an existing sampler's rows over owned descendant chains; no second process table read. */
export function createProcessResourceTreeView(
  sampler: ProcessResourceSampler,
  rootPids: () => readonly number[],
): ProcessResourceTreeView {
  return {
    async sample(signal) {
      const samples = await sampler.sample(signal);
      if (!samples) return undefined;
      const children = new Map<number, number[]>();
      for (const row of samples.values()) {
        const siblings = children.get(row.ppid) ?? [];
        siblings.push(row.pid);
        children.set(row.ppid, siblings);
      }
      const totals = new Map<number, ProcessResourceTreeTotals>();
      for (const rootPid of new Set(rootPids())) {
        const aggregate: ProcessResourceTreeTotals = {
          sampledPids: 0,
          rssKb: 0,
          cpuPercent: 0,
          unknown: !samples.has(rootPid),
        };
        const seen = new Set<number>([rootPid]);
        const visit = (pid: number): void => {
          for (const childPid of children.get(pid) ?? []) {
            if (seen.has(childPid)) continue;
            seen.add(childPid);
            const row: ProcessResourceSample | undefined = samples.get(childPid);
            if (!row) continue;
            aggregate.sampledPids += 1;
            aggregate.rssKb += row.rssKb;
            aggregate.cpuPercent += row.cpuPercent;
            visit(childPid);
          }
        };
        const root = samples.get(rootPid);
        if (root) {
          aggregate.sampledPids += 1;
          aggregate.rssKb += root.rssKb;
          aggregate.cpuPercent += root.cpuPercent;
        }
        visit(rootPid);
        totals.set(rootPid, aggregate);
      }
      return totals;
    },
  };
}

export interface HostResourceUsageAgent {
  pid: number;
  provider: string;
  workspacePath: string;
  workspaceIdentity?: string;
  startedAt?: number;
  runtimeInstanceId?: string;
  lane?: string;
  shared?: boolean;
  /** CLI `process/childProcesses` 的回报；请求失败时为空数组，其后代全部归入 cli */
  children: readonly ZCodeProcessChildProcess[];
}

interface AttributeHostProcessTreeOptions {
  samples: ReadonlyMap<number, ProcessResourceSample>;
  hostPid: number;
  hostGeneration?: string;
  agents: readonly HostResourceUsageAgent[];
  /** Host 直接管理的内置插件进程（如 Windows CUA Helper）：pid → 插件名 */
  builtinPluginPids?: ReadonlyMap<number, string>;
}

type Owner =
  | { kind: "agent"; agent: HostResourceUsageAgent }
  | { kind: "mcp"; child: ZCodeProcessChildProcess; agent: HostResourceUsageAgent }
  | { kind: "builtin"; pluginName: string };

function commandDisplayName(command: string): string {
  const name = basename(command.trim()).replace(/\.exe$/i, "");
  return name || command.trim() || "process";
}

function ownerToRow(
  owner: Owner | undefined,
  sample: ProcessResourceSample,
  isOwnerRoot: boolean,
  hostGeneration: string,
): HostResourceUsageProcess {
  const metrics = {
    parentPid: sample.ppid,
    creationIdentity: sample.creationIdentity,
    cpuPercent: sample.cpuPercent,
    cpuSampled: sample.cpuSampled,
    memoryBytes: sample.rssKb * 1024,
  };
  let ownership: ResourceUsageOwnership | undefined;
  if (owner?.kind === "agent" || owner?.kind === "mcp") {
    const { agent } = owner;
    const workspaceIdentity = agent.workspaceIdentity?.trim() || undefined;
    const runtimeLane = agent.lane ?? (agent.shared ? undefined : "primary");
    const role = agent.shared ? "shared" : owner.kind === "mcp" ? "mcp"
      : agent.lane === "director-inference" ? "director-inference"
      : isOwnerRoot ? "agent" : "agent-child";
    ownership = {
      workspacePath: agent.workspacePath,
      workspaceIdentity,
      hostGeneration,
      runtimePid: agent.pid,
      runtimeInstanceId: agent.runtimeInstanceId,
      runtimeLane,
      provider: agent.provider,
      execution: workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity)
        ? "remote-client" : "local",
      role,
    };
  }
  if (!owner) {
    return {
      pid: sample.pid,
      name: commandDisplayName(sample.command),
      category: "base",
      groupKey: "host",
      groupLabel: "host",
      ...metrics,
    };
  }
  if (owner.kind === "agent") {
    return {
      pid: sample.pid,
      name: isOwnerRoot
        ? formatZCodeAgentProcessName(owner.agent.provider, owner.agent.workspacePath)
        : commandDisplayName(sample.command),
      category: "base",
      groupKey: "cli",
      groupLabel: "cli",
      ownership,
      ...metrics,
    };
  }
  if (owner.kind === "builtin") {
    return {
      pid: sample.pid,
      name: commandDisplayName(sample.command),
      category: "builtin-plugin",
      groupKey: owner.pluginName,
      groupLabel: owner.pluginName,
      ...metrics,
    };
  }
  const { child } = owner;
  const groupLabel = child.pluginName ?? child.serverName;
  return {
    pid: sample.pid,
    name: isOwnerRoot ? child.serverName : commandDisplayName(sample.command),
    // 用户裁决：官方市场插件是内置插件，其余（第三方市场 + 自定义 MCP）全部算社区插件。
    category: child.mcpSource === "builtin" ? "builtin-plugin" : "community-plugin",
    groupKey: `${child.mcpSource}:${groupLabel}`,
    groupLabel,
    ownership,
    ...metrics,
  };
}

/**
 * 把 Host 的全部后代按“最近的已知祖先”归属：
 * MCP 根 pid → 对应插件；Agent pid → 基础服务 cli；无归属 → 基础服务 host 子进程。
 * Host 自身不在结果里（它的指标由 main 的 app.getAppMetrics 提供）。
 */
export function attributeHostProcessTree(
  options: AttributeHostProcessTreeOptions,
): HostResourceUsageProcess[] {
  const childrenByParent = new Map<number, number[]>();
  for (const sample of options.samples.values()) {
    const parent = options.samples.get(sample.ppid);
    if (sample.createdAt !== undefined && parent?.createdAt !== undefined &&
        parent.createdAt > sample.createdAt) continue;
    const siblings = childrenByParent.get(sample.ppid) ?? [];
    siblings.push(sample.pid);
    childrenByParent.set(sample.ppid, siblings);
  }

  const ownerRoots = new Map<number, Owner>();
  for (const agent of options.agents) {
    const birth = options.samples.get(agent.pid)?.createdAt;
    // 创建时间与受管子进程的启动记录相差过大时，该 PID 已属于另一代进程。
    if (birth !== undefined && agent.startedAt !== undefined &&
        Math.abs(birth - agent.startedAt) > 2_000) continue;
    ownerRoots.set(agent.pid, { kind: "agent", agent });
    for (const child of agent.children) {
      if (!ownerRoots.has(child.pid)) ownerRoots.set(child.pid, { kind: "mcp", child, agent });
    }
  }
  for (const [pid, pluginName] of options.builtinPluginPids ?? []) {
    ownerRoots.set(pid, { kind: "builtin", pluginName });
  }

  const rows: HostResourceUsageProcess[] = [];
  const hostGeneration = options.hostGeneration ?? String(options.hostPid);
  const visited = new Set<number>([options.hostPid]);
  const visit = (pid: number, inheritedOwner: Owner | undefined): void => {
    for (const childPid of childrenByParent.get(pid) ?? []) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      const sample = options.samples.get(childPid);
      if (!sample) continue;
      let rootOwner = ownerRoots.get(childPid);
      if (rootOwner?.kind === "mcp" &&
          (!(inheritedOwner?.kind === "agent" || inheritedOwner?.kind === "mcp") ||
           inheritedOwner.agent !== rootOwner.agent)) rootOwner = undefined;
      const owner = rootOwner ?? inheritedOwner;
      rows.push(ownerToRow(owner, sample, rootOwner !== undefined, hostGeneration));
      visit(childPid, owner);
    }
  };
  visit(options.hostPid, undefined);

  return rows.sort((left, right) => left.pid - right.pid);
}
