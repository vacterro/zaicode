// T-716 / SRC-540 waves D-E — the Project Resource Monitor card must render the
// recorded snapshot, the per-role process breakdown, the bounded history
// controls and an explicit unavailable state. The packaged harness proves the
// live route; this file pins the rendered contract with happy-dom so a source
// change cannot silently drop a field the operator depends on.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import type { ResourceUsageOwnership, ResourceUsageProcess, ResourceUsageSnapshot } from "@zcode/shared";

type Win = InstanceType<typeof Window>;

const globals = globalThis as typeof globalThis & { __ZAICODE_PRODUCT_MODE__?: boolean };
let savedProductMode: boolean | undefined;

beforeEach(() => {
  savedProductMode = globals.__ZAICODE_PRODUCT_MODE__;
  globals.__ZAICODE_PRODUCT_MODE__ = true;
});
afterEach(() => {
  if (savedProductMode === undefined) delete globals.__ZAICODE_PRODUCT_MODE__;
  else globals.__ZAICODE_PRODUCT_MODE__ = savedProductMode;
});

function installDom(): Win {
  const dom = new Window({ url: "http://localhost" });
  const installed: Record<string, unknown> = {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    CustomEvent: dom.CustomEvent,
    customElements: dom.customElements,
    localStorage: dom.localStorage,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.navigator });
  return dom;
}

const FIXTURE = "V:/fixtures/Monitor Fixture";
const FIXTURE_KEY = "v:/fixtures/monitor fixture";

function processRow(pid: number, role: ResourceUsageOwnership["role"], cpuPercent: number): ResourceUsageProcess {
  return {
    pid,
    name: "agent",
    category: "base",
    groupKey: "cli",
    groupLabel: "cli",
    cpuPercent,
    memoryBytes: 4_800_000_000,
    sampled: true,
    ownership: {
      workspacePath: FIXTURE,
      hostGeneration: "host:1",
      provider: "provider",
      execution: "local",
      runtimePid: pid,
      role,
    },
  };
}

const projectRow = {
  path: FIXTURE,
  key: FIXTURE_KEY,
  name: "Monitor Fixture",
  slot: "MAIN0",
  disabled: false,
  hasSaipen: false,
  state: "running" as const,
  label: "Monitor Fixture",
  reason: "session running",
  color: null,
  phase: null,
  task: "Review the monitor",
  nextAction: null,
  blocker: null,
  owner: null,
  sessionsRunning: 1,
  sessionsWaiting: 0,
  workersRunning: 0,
  mainSessionId: "sess-1",
  projectedAt: null,
  lastAction: null,
};

async function mount(projects: readonly unknown[]) {
  const dom = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ZaicodeHomeProjectLoad } = await import("../src/zaicode/home/ZaicodeHomeProjectLoad.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  root.render(React.createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, React.createElement(ZaicodeHomeProjectLoad, { projects })));
  // React's concurrent render is scheduled, not synchronous; a fixed sleep races
  // under a loaded suite. Poll for the commit with a bound instead.
  const deadline = Date.now() + 2_000;
  while (host.childNodes.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { dom, root, text: host.textContent ?? "", html: host.innerHTML };
}

test("T-716 compact monitor renders totals, breakdown, controls and the unavailable state", async () => {
  const { aggregateZaicodeProjectResources } = await import("@zcode/shared");
  const { useZaicodeProjectResources } = await import("../src/zaicode/zaicodeProjectResourceStore.js");
  const processes = [processRow(101, "agent", 39), processRow(102, "mcp", 2)];
  const usage = aggregateZaicodeProjectResources(processes);
  const snapshot: ResourceUsageSnapshot = {
    sampledAt: Date.now(),
    logicalCpuCount: 16,
    system: { cpuPercent: 38, cpuSampled: true, memoryTotalBytes: 68_620_161_024, memoryUsedBytes: 29_000_000_000 },
    app: usage.app,
    processes,
  };

  useZaicodeProjectResources.setState({ snapshot: null, usage: null, byProject: new Map(), unavailable: true });
  const unavailable = await mount([]);
  assert.match(unavailable.text, /PROJECT RESOURCE MONITOR/i);
  assert.match(unavailable.text, /Resource sampling is unavailable\./);
  unavailable.root.unmount();
  await new Promise((resolve) => setTimeout(resolve, 25));
  unavailable.dom.happyDOM.cancelAsync();

  useZaicodeProjectResources.setState({
    snapshot,
    usage,
    byProject: new Map(usage.projects.map((row) => [row.workspaceKey, row])),
    unavailable: false,
  });
  const populated = await mount([projectRow]);
  assert.match(populated.text, /Machine CPU 38\.0%/);
  assert.match(populated.text, /ZAICODE 41\.0%/);
  assert.match(populated.text, /Monitor Fixture/);
  assert.match(populated.text, /CPU 41\.0%/);
  assert.match(populated.text, /RAM 8\.9 GB/);
  assert.match(populated.text, /2 processes/);
  assert.match(populated.text, /Executor agents/);
  assert.match(populated.text, /Project MCP tools/);
  assert.match(populated.text, /Disk · GPU · Network\s*N\/A/);
  assert.match(populated.html, /role="img" aria-label="Machine CPU 41\.0%"/);
  for (const label of ["CPU", "RAM", "Activity", "Average CPU", "Suspected idle load"]) {
    assert.match(populated.html, new RegExp(`<option[^>]*>${label}</option>`));
  }
  for (const minutes of ["1", "5", "15", "60"]) {
    assert.match(populated.html, new RegExp(`<option[^>]*value="${minutes}"[^>]*>${minutes} min</option>`));
  }
  populated.root.unmount();
  await new Promise((resolve) => setTimeout(resolve, 25));
  populated.dom.happyDOM.cancelAsync();
});
