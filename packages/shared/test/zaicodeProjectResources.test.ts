import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateZaicodeProjectResources,
  formatProjectBytes,
  projectCpuBarWidth,
  projectResourceWorkspaceKey,
} from "../src/zaicode-project-resources.js";
import type { ResourceUsageOwnership, ResourceUsageProcess } from "../src/protocol.js";

function row(pid: number, workspacePath: string, overrides: Partial<ResourceUsageOwnership> = {}): ResourceUsageProcess {
  return {
    pid,
    name: "untrusted-display-name",
    category: "base",
    groupKey: "cli",
    groupLabel: "cli",
    cpuPercent: 6.25,
    memoryBytes: 300,
    sampled: true,
    ownership: {
      workspacePath,
      hostGeneration: "host:1",
      provider: "provider-with-hyphens",
      execution: "local",
      runtimePid: pid,
      role: "agent",
      ...overrides,
    },
  };
}

test("full workspace keys separate drives and normalize Windows path variants", () => {
  assert.equal(projectResourceWorkspaceKey("c:\\projects\\foo\\..\\Engine/"), "c:/projects/engine");
  assert.equal(projectResourceWorkspaceKey("C:/Projects/Engine"), "c:/projects/engine");
  assert.notEqual(projectResourceWorkspaceKey("/project/Engine"), projectResourceWorkspaceKey("/project/engine"));
  const { projects, app } = aggregateZaicodeProjectResources([
    row(1, "C:/Projects/Engine"),
    row(2, "c:\\PROJECTS\\engine", { role: "agent-child", runtimePid: 1 }),
    row(2, "c:\\PROJECTS\\Engine", { role: "agent-child", runtimePid: 1 }),
    row(3, "V:/Projects/Engine"),
  ]);
  assert.deepEqual(projects.map(({ workspaceKey }) => workspaceKey), ["c:/projects/engine", "v:/projects/engine"]);
  assert.equal(projects[0]?.cpuPercent, 12.5);
  assert.equal(projects[0]?.roles["agent-child"]?.processCount, 1);
  assert.equal(app.processCount, 3);
});

test("stable identity joins aliases and distinguishes remote clients and shared infrastructure", () => {
  const { projects, shared } = aggregateZaicodeProjectResources([
    row(1, "V:/old/Engine", { workspaceIdentity: "engine-id" }),
    row(2, "V:/new/Engine", { workspaceIdentity: "engine-id", role: "director-inference" }),
    row(3, "/projects/Engine", { workspaceIdentity: "remote:ssh:host:22:user:/projects/Engine", execution: "remote-client" }),
    row(4, "V:/new/Engine", { workspaceIdentity: "engine-id", role: "shared" }),
    { ...row(5, "V:/new/Engine"), name: "zcode-agent-codex-Engine", ownership: undefined },
  ]);
  assert.equal(projects.length, 2);
  assert.equal(projects[0]?.workspaceKey, "engine-id");
  assert.equal(projects[0]?.roles["director-inference"]?.processCount, 1);
  assert.equal(projects[1]?.execution, "remote-client");
  assert.deepEqual(shared, { processCount: 2, cpuPercent: 12.5, memoryBytes: 600 });
});

test("missing CPU baseline preserves measured RAM and topology", () => {
  const first = { ...row(1, "V:/Engine"), cpuSampled: false };
  const { projects } = aggregateZaicodeProjectResources([first]);
  assert.equal(projects[0]?.cpuPercent, null);
  assert.equal(projects[0]?.memoryBytes, 300);
  assert.equal(aggregateZaicodeProjectResources([{ ...first, sampled: false }]).projects[0]?.memoryBytes, null);
});

test("bar width uses machine CPU directly", () => {
  assert.equal(projectCpuBarWidth(6.25), 6.25);
  assert.equal(projectCpuBarWidth(200), 100);
  assert.equal(projectCpuBarWidth(-5), 0);
  assert.equal(projectCpuBarWidth(null), 0);
});

test("memory formatting distinguishes unknown and measured zero", () => {
  assert.equal(formatProjectBytes(null), "—");
  assert.equal(formatProjectBytes(0), "0 B");
  assert.equal(formatProjectBytes(2048), "2 KB");
  assert.equal(formatProjectBytes(1.8 * 1024 * 1024 * 1024), "1.8 GB");
});
