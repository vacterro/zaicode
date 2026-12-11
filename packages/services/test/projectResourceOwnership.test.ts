import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { aggregateZaicodeProjectResources } from "@zcode/shared";
import { setDataBaseDir } from "../src/paths.js";
import {
  attributeHostProcessTree,
  createProcessResourceSampler,
  createProcessResourceTableReader,
  type ProcessResourceSample,
} from "../src/process/processResourceSampler.js";
import { ZCodeAgentProcessManager } from "../src/zcode-agent/zcodeAgentProcessManager.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import type { ZCodeProtocolClient } from "../src/zcode-agent/zcodeProtocolClient.js";

test("reused PID and a gap in observation both invalidate CPU baselines", async () => {
  let at = 0;
  const rows = [
    { pid: 40, ppid: 2, rssKb: 100, cpuTimeMs: 200, command: "node", creationIdentity: "A" },
  ];
  const sampler = createProcessResourceSampler({
    now: () => at += 1000,
    logicalCpuCount: 16,
    readTable: async () => rows,
  });
  assert.equal((await sampler.sample())?.get(40)?.cpuSampled, false);
  rows[0]!.cpuTimeMs += 1000;
  assert.equal((await sampler.sample())?.get(40)?.cpuPercent, 6.3);
  rows[0]!.creationIdentity = "B";
  rows[0]!.cpuTimeMs += 1000;
  assert.equal((await sampler.sample())?.get(40)?.cpuSampled, false);
  const previous = rows.pop()!;
  await sampler.sample();
  rows.push(previous);
  assert.equal((await sampler.sample())?.get(40)?.cpuSampled, false);
});

test("nested registered runtimes take ownership once and unrelated or reused PIDs stay outside", () => {
  const sample = (pid: number, ppid: number, createdAt: number): ProcessResourceSample => ({
    pid, ppid, createdAt, cpuPercent: 1, rssKb: 100, command: "node",
  });
  const samples = new Map([
    sample(1, 0, 1000), sample(2, 1, 2000), sample(3, 2, 3000), sample(4, 3, 4000),
    sample(5, 1, 9000), sample(6, 5, 8000), sample(7, 0, 6000),
  ].map((row) => [row.pid, row] as const));
  const rows = attributeHostProcessTree({
    samples,
    hostPid: 1,
    hostGeneration: "host:second",
    agents: [
      { pid: 2, provider: "first", workspacePath: "C:/Project", startedAt: 2000, children: [] },
      { pid: 3, provider: "second", workspacePath: "V:/Project", startedAt: 3000, lane: "director-inference", children: [] },
      { pid: 5, provider: "old", workspacePath: "C:/Old", startedAt: 3000, children: [] },
      { pid: 7, provider: "unrelated", workspacePath: "C:/Unrelated", children: [] },
    ],
  });
  assert.deepEqual(rows.map((row) => [row.pid, row.ownership?.workspacePath, row.ownership?.role]), [
    [2, "C:/Project", "agent"],
    [3, "V:/Project", "director-inference"],
    [4, "V:/Project", "director-inference"],
    [5, undefined, undefined],
  ]);
  assert.equal(rows[2]?.ownership?.hostGeneration, "host:second");
  assert.equal(rows[2]?.ownership?.runtimeLane, "director-inference");
  assert.equal(rows[0]?.ownership?.runtimeLane, "primary");
});

test("resource sampling queries only runtimes with sampled descendants and retains starting roots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zaicode-resource-ownership-"));
  setDataBaseDir(root);
  const requests: number[] = [];
  const runtimes = Array.from({ length: 20 }, (_, index) => {
    const pid = index + 10;
    return {
      pid,
      workspacePath: join(root, String(pid)),
      startedAt: pid * 1000,
      runtimeInstanceId: String(pid),
      client: {
        isDisposed: false,
        storageStartup: { isWaiting: index === 19 },
        async request() {
          requests.push(pid);
          return { processes: [] };
        },
      } as unknown as ZCodeProtocolClient,
    };
  });
  let first = true;
  t.mock.method(ZCodeAgentProcessManager.prototype, "listManagedProcesses", () => {
    if (!first) return [];
    first = false;
    return runtimes;
  });
  const service = createZCodeAgentService();
  t.after(async () => {
    await service.disposeAllAndWait();
    setDataBaseDir(null);
    await rm(root, { recursive: true, force: true });
  });

  const baseline = await service.collectLocalRuntimeChildProcesses();
  assert.equal(requests.length, 19);
  assert.equal(baseline.length, 20);
  requests.length = 0;
  first = true;

  const sampled = await service.collectLocalRuntimeChildProcesses(undefined, new Set([10, 29]));
  assert.deepEqual(requests, [10]);
  assert.deepEqual(sampled, baseline);
});

test("Host attributes a CPU-heavy descendant across four live projects and keeps a shared tree separate", {
  timeout: 20_000,
}, async () => {
  const agentCode = `
    const work = process.argv[1] === "busy" ? "for (;;) Math.sqrt(Math.random())" : "setInterval(() => {}, 1000)";
    const child = require("node:child_process").spawn(process.execPath, ["-e", work], { windowsHide: true });
    process.send(child.pid);
    process.on("message", () => { child.kill(); });
    child.on("exit", () => process.exit(0));
  `;
  const agents = Array.from({ length: 5 }, (_, index) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, ["-e", agentCode, index === 0 ? "busy" : "idle"], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    return { child, startedAt, exited: once(child, "exit"), announced: once(child, "message") };
  });
  try {
    const descendants = await Promise.all(agents.map(async ({ announced }) => (await announced)[0] as number));
    const childPid = descendants[0]!;
    const sampler = createProcessResourceSampler({ readTable: createProcessResourceTableReader() });
    // The table read is a best-effort OS query that returns undefined on any
    // failure by design (a busy machine can miss the PowerShell budget once).
    // The invariant under test is attribution, not first-try availability, so
    // retry a bounded number of times instead of failing on one missed poll.
    const sampleEventually = async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const sample = await sampler.sample();
        if (sample) return sample;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return undefined;
    };
    const start = performance.now();
    const first = await sampleEventually();
    const initialMs = performance.now() - start;
    await new Promise((resolve) => setTimeout(resolve, 750));
    const nextStart = performance.now();
    const samples = await sampleEventually();
    const nextMs = performance.now() - nextStart;
    assert(samples && first, "OS process table must be available");
    const rows = attributeHostProcessTree({
      samples,
      hostPid: process.pid,
      hostGeneration: "test-host:1",
      agents: agents.map(({ child, startedAt }, index) => ({
        pid: child.pid!,
        provider: "test-provider",
        workspacePath: `${index === 0 ? "V" : "C"}:/Controlled/${index <= 1 ? "Engine" : `Project-${index}`}`,
        workspaceIdentity: `engine-test-${index}`,
        startedAt,
        shared: index === 4,
        ...(index === 4 ? { lane: "mcp-status" } : {}),
        children: [],
      })),
    });
    const child = rows.find((row) => row.pid === childPid);
    assert.equal(first.get(childPid)?.cpuSampled, false);
    assert.equal(child?.ownership?.workspaceIdentity, "engine-test-0");
    assert.equal(child?.ownership?.hostGeneration, "test-host:1");
    assert.equal(child?.parentPid, agents[0]!.child.pid);
    assert(child.cpuSampled && child.cpuPercent > 0);
    assert(child.memoryBytes > 0);
    assert.equal(rows.filter((row) => row.pid === childPid).length, 1);
    assert.equal(rows.find((row) => row.pid === descendants[4])?.ownership?.role, "shared");
    assert.equal(rows.find((row) => row.pid === descendants[4])?.ownership?.runtimeLane, "mcp-status");
    assert(!rows.some((row) => row.pid === process.pid));
    const totals = aggregateZaicodeProjectResources(rows.map((row) => ({ ...row, sampled: true })));
    assert.equal(totals.projects.length, 4);
    assert.equal(totals.projects[0]?.workspaceKey, "engine-test-0");
    assert(totals.shared.processCount >= 2);
    console.log(JSON.stringify({
      initialMs, nextMs, childCpuPercent: child.cpuPercent, childWorkingSetBytes: child.memoryBytes,
      projects: totals.projects.map(({ workspaceKey, processCount, cpuPercent }) => ({ workspaceKey, processCount, cpuPercent })),
    }));
  } finally {
    for (const { child } of agents) if (child.connected) child.send("stop");
    await Promise.all(agents.map(({ exited }) => exited));
  }
});
