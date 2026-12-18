import assert from "node:assert/strict";
import test from "node:test";
import {
  IModelSelectionService,
  IZCodeAgentService,
  IZCodeTaskService,
  IZaicodeJobService,
  type ServiceCollection,
  type ZCodeAgentRuntimeLifecycleEvent,
} from "@zcode/services";
import type { ZaicodeAgentDefinition, ZaicodeJob } from "@zcode/shared";
import { createZaicodeJobExecutor } from "../src/host/zaicodeRunDispatch.js";
import { ZAICODE_RUNTIME_DEATH_GRACE_MS, watchZaicodeRunRuntime } from "../src/host/zaicodeRunRuntimeWatch.js";

type Listener<T> = (value: T) => void;
const quiet = () => () => ({ dispose: () => {} });

function host() {
  const lifecycle = new Set<Listener<ZCodeAgentRuntimeLifecycleEvent>>();
  const terminals = new Set<Listener<{ taskId: string; inputId?: string; outcome: string; error?: string }>>();
  const outcomes: Array<{ outcome: string; error?: string }> = [];
  let traceId = "";
  const subscribe = <T>(set: Set<Listener<T>>) => (listener: Listener<T>) => {
    set.add(listener);
    return { dispose: () => set.delete(listener) };
  };
  const taskService = {
    createTask: async () => ({ taskId: "task", traceId: "trace" }),
    sendPrompt: async (params: { traceId: string }) => { traceId = params.traceId; },
    stopGeneration: async () => {},
    onDynamicTaskTerminalOutcome: () => subscribe(terminals),
  };
  const agentService = {
    getWorkspaceRuntimeIdentity: async () => ({ identity: "rt-1" }),
    onAgentRuntimeLifecycle: subscribe(lifecycle),
    onDynamicConversationTelemetryFact: quiet,
    onDynamicSessionEvent: quiet,
  };
  const jobService = {
    reportRunOutcome: async (input: { outcome: string; error?: string }) => {
      outcomes.push({ outcome: input.outcome, ...(input.error ? { error: input.error } : {}) });
      return null;
    },
  };
  const providers = [{
    providerId: "sr", config: { api: { baseUrl: "https://api.tokenrouter.com/v1" } },
    models: [{ modelId: "deepseek/deepseek-v4.1-flash-1214-free", config: { properties: { supportsToolCall: true }, optionSpecs: { reasoningLevel: { values: [] } } } }],
  }];
  const byName = new Map<string, unknown>([
    [(IZCodeTaskService as unknown as { channelName: string }).channelName, taskService],
    [(IZCodeAgentService as unknown as { channelName: string }).channelName, agentService],
    [(IZaicodeJobService as unknown as { channelName: string }).channelName, jobService],
    [(IModelSelectionService as unknown as { channelName: string }).channelName, { getView: async () => ({ revision: 1, providers }) }],
  ]);
  const services = {
    getOptional: <T>(service: { channelName: string }) => byName.get(service.channelName) as T | undefined,
  } as unknown as ServiceCollection;
  const unavailable = (cause: ZCodeAgentRuntimeLifecycleEvent["cause"], workspacePath = "C:\\ws", generation = 1) => {
    for (const listener of [...lifecycle]) listener({
      workspacePath, workspaceKey: workspacePath, state: "unavailable", ...(cause ? { cause } : {}),
      runtimeIdentity: { generation, identity: `rt-${generation}`, workspaceKey: workspacePath },
    });
  };
  const terminal = (outcome: string, inputId = traceId) => {
    for (const listener of [...terminals]) listener({ taskId: "task", inputId, outcome });
  };
  return { services, outcomes, unavailable, terminal, lifecycle };
}

const job = {
  id: "job", workspaceKey: "C:\\ws", workspacePath: "C:\\ws", agentId: "a", title: "Fix it", instructions: "Fix it.",
  status: "running", priority: 0, sortOrder: 0, createdAt: 0, updatedAt: 0, attempt: 1, runId: "run-1",
} as ZaicodeJob;
const agent = {
  id: "zaicode-agent:auto", name: "Autopilot", role: "implementer", instructions: "Work.", enabled: true,
  toolPolicy: {}, backend: "direct", createdAt: 0, updatedAt: 0,
} as unknown as ZaicodeAgentDefinition;

test("T52: a runtime that dies mid-run ends the run as a worker crash, once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host();
  await createZaicodeJobExecutor({ resolveServices: () => h.services, logWarn: () => {} })({ job, agent });
  h.unavailable("protocol-close", "C:\\other");
  h.unavailable("protocol-close", "C:\\ws", 2);
  h.terminal("succeeded", "previous-attempt");
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS);
  assert.deepEqual(h.outcomes, [], "unrelated runtimes and earlier attempts cannot settle this run");
  h.unavailable("protocol-close");
  h.unavailable("request-timeout");
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS - 1);
  assert.deepEqual(h.outcomes, [], "the run's own terminal may still be on its way");
  t.mock.timers.tick(1);
  h.terminal("succeeded");
  assert.deepEqual(h.outcomes, [
    { outcome: "failed", error: "worker_crashed: the agent runtime closed while the run was in flight" },
  ]);
  assert.equal(h.lifecycle.size, 0, "the run's watches are released");
});

test("T52: the app's own shutdown is not a crash, and a finished run ignores a later runtime death", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host();
  await createZaicodeJobExecutor({ resolveServices: () => h.services, logWarn: () => {} })({ job, agent });
  h.unavailable("manager-dispose");
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS);
  assert.deepEqual(h.outcomes, []);
  h.terminal("succeeded");
  h.unavailable("protocol-close");
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS);
  assert.deepEqual(h.outcomes, [{ outcome: "succeeded" }]);
});

test("T52: a turn that finished just before its runtime closed stays a success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = host();
  await createZaicodeJobExecutor({ resolveServices: () => h.services, logWarn: () => {} })({ job, agent });
  h.unavailable("protocol-close");
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS - 1);
  h.terminal("succeeded");
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS);
  assert.deepEqual(h.outcomes, [{ outcome: "succeeded" }]);
  assert.equal(h.lifecycle.size, 0);
});

test("T52: each cause of a runtime stop maps to a recoverable worker stop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen: string[] = [];
  const listeners: Array<Listener<ZCodeAgentRuntimeLifecycleEvent>> = [];
  const agentService = { onAgentRuntimeLifecycle: (listener: Listener<ZCodeAgentRuntimeLifecycleEvent>) => {
    listeners.push(listener);
    return { dispose: () => {} };
  } };
  for (const cause of ["request-timeout", "idle-timeout", "workspace-dispose"] as const) {
    watchZaicodeRunRuntime(agentService, { workspacePath: "C:\\ws", workspaceIdentity: "id-1" }, (error) => seen.push(error));
    listeners.at(-1)!({
      workspacePath: "C:\\ws", workspaceKey: "id-1", state: "unavailable", cause,
      runtimeIdentity: { generation: 1, identity: "rt", workspaceKey: "id-1" },
    });
  }
  t.mock.timers.tick(ZAICODE_RUNTIME_DEATH_GRACE_MS);
  assert.equal(seen.length, 3);
  assert.match(seen[0]!, /^worker_crashed: /);
  assert.match(seen[1]!, /^worker_exited: /);
  assert.match(seen[2]!, /^worker_exited: /);
  assert.equal(watchZaicodeRunRuntime({}, { workspacePath: "C:\\ws" }, () => {}), null);
});
