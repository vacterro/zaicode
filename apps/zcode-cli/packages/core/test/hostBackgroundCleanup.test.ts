import assert from "node:assert/strict";
import test from "node:test";
import { reconcileHostBackgroundTasks } from "../src/runtime/methods/background-hygiene.js";
import { InMemoryRuntimeTaskRegistry, type RuntimeTaskSnapshot } from "../src/runtime-task/registry.js";

const now = Date.parse("2026-11-25T12:00:00Z");
const task = (patch: Partial<RuntimeTaskSnapshot>): RuntimeTaskSnapshot => ({
  taskId: "task-id",
  agentId: "agent",
  agentType: "local_agent",
  description: "attempt",
  status: "running",
  startedAt: new Date(now - 60_000),
  lastConfirmedAt: now - 1_000,
  type: "local_agent",
  ...patch,
});

test("H5 host cleanup stops confirmed obsolete tasks through the owner without inference", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(task({ taskId: "obsolete", superseded: true } as never));
  const stopped: string[] = [];
  const runtime = {
    runtimeTaskRegistry: registry,
    rootTraceContext: { traceId: "trace" },
    stopBackgroundTask: async (id: string) => {
      stopped.push(id);
      return { ok: true, taskId: id, type: "local_agent" };
    },
  } as never;
  const result = await reconcileHostBackgroundTasks.call(runtime, { now, superseded: true });
  assert.deepEqual(result.stopped, ["obsolete"]);
  assert.deepEqual(stopped, ["obsolete"], "only confirmed-obsolete work is stopped");
});

test("H6 a failed stop remains visible in the host result", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(task({ taskId: "obsolete" }));
  const result = await reconcileHostBackgroundTasks.call({
    runtimeTaskRegistry: registry,
    rootTraceContext: { traceId: "trace" },
    stopBackgroundTask: async () => ({ ok: false, reason: "background_task_not_running" }),
  } as never, { now, superseded: true });
  assert.deepEqual(result.failed, ["obsolete"]);
  assert.equal(registry.get("obsolete")?.status, "running", "a failed stop does not erase the record");
});

test("H7 supersession uses operation and attempt identity, not description text", async () => {
  const { findSupersededRuntimeTaskIds } = await import("../src/runtime-task/hygiene.js");
  const tasks = [
    task({ taskId: "old", description: "same text", logicalOperationId: "op-1", attemptId: "a1", attemptSequence: 1 }),
    task({ taskId: "new", description: "same text", logicalOperationId: "op-1", attemptId: "a2", attemptSequence: 2 }),
    task({ taskId: "parallel", logicalOperationId: "op-2", attemptId: "b1", attemptSequence: 1 }),
    task({ taskId: "unnumbered", description: "same text" }),
  ];
  assert.deepEqual([...findSupersededRuntimeTaskIds(tasks)], ["old"]);
});

// T-633: the periodic sweep classifies each task with the owning execution
// port's own observation instead of a shared, fact-free default.

const bashTask = (patch: Partial<RuntimeTaskSnapshot> = {}): RuntimeTaskSnapshot =>
  task({
    taskId: "bg",
    type: "local_bash",
    taskType: "local_bash",
    pid: 4242,
    // Expired liveness: the timestamp alone must never authorize a kill.
    lastConfirmedAt: now - 10 * 60_000,
    ...patch,
  });

test("T633: a live port process keeps an expired bash task unconfirmed, not orphaned", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(bashTask());
  const stopped: string[] = [];
  const result = await reconcileHostBackgroundTasks.call({
    runtimeTaskRegistry: registry,
    rootTraceContext: { traceId: "trace" },
    executionPort: {
      getBackgroundTask: async () => ({ taskId: "bg", status: "running", startedAt: new Date(), pid: 4242 }),
    },
    stopBackgroundTask: async (id: string) => {
      stopped.push(id);
      return { ok: true, taskId: id, type: "local_bash" };
    },
  } as never, { now });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(stopped, []);
});

test("T633: an exited port process confirms the orphan and the stop is settled", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(bashTask());
  let running = false;
  const result = await reconcileHostBackgroundTasks.call({
    runtimeTaskRegistry: registry,
    rootTraceContext: { traceId: "trace" },
    executionPort: {
      getBackgroundTask: async () => ({
        taskId: "bg",
        status: running ? "running" : "cancelled",
        startedAt: new Date(),
        pid: 4242,
      }),
    },
    stopBackgroundTask: async (id: string) => {
      running = true;
      return { ok: true, taskId: id, type: "local_bash" };
    },
  } as never, { now });
  assert.deepEqual(result.candidates, ["bg"]);
  assert.deepEqual(result.failed, ["bg"], "an acknowledgement that leaves the tree running is not settlement");
});

test("T633: a stop is reported settled only when the port observes a terminal process", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(bashTask());
  const result = await reconcileHostBackgroundTasks.call({
    runtimeTaskRegistry: registry,
    rootTraceContext: { traceId: "trace" },
    executionPort: {
      getBackgroundTask: async () => ({ taskId: "bg", status: "cancelled", startedAt: new Date(), pid: 4242 }),
    },
    stopBackgroundTask: async (id: string) => ({ ok: true, taskId: id, type: "local_bash" }),
  } as never, { now });
  assert.deepEqual(result.candidates, ["bg"]);
  assert.deepEqual(result.stopped, ["bg"]);
  assert.deepEqual(result.failed, []);
});

test("T633: a failing probe leaves evidence unknown, which never authorizes cleanup", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(bashTask());
  const result = await reconcileHostBackgroundTasks.call({
    runtimeTaskRegistry: registry,
    rootTraceContext: { traceId: "trace" },
    executionPort: {
      getBackgroundTask: async () => {
        throw new Error("port unavailable");
      },
    },
    stopBackgroundTask: async (id: string) => ({ ok: true, taskId: id, type: "local_bash" }),
  } as never, { now });
  assert.deepEqual(result.candidates, []);
});
