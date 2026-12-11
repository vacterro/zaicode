import assert from "node:assert/strict";
import test from "node:test";
import { TASK_LIST_TOOL_NAME } from "@zcode/contracts";
import { taskListToolEntry } from "../src/tool/handlers/task-list.js";
import { InMemoryRuntimeTaskRegistry, type RuntimeTaskSnapshot } from "../src/runtime-task/registry.js";
import { classifyRuntimeTaskHealth, shouldHostCleanRuntimeTask } from "../src/runtime-task/hygiene.js";

// T-629: relative to the real clock. A fixed absolute stamp made H2 red as soon
// as wall-clock moved past (stamp + TTL); the classifier always reads Date.now().
const now = Date.now();

function task(patch: Partial<RuntimeTaskSnapshot> = {}): RuntimeTaskSnapshot {
  return {
    taskId: "task-1",
    agentId: "agent-1",
    agentType: "local_agent",
    description: "background acceptance test",
    status: "running",
    startedAt: new Date(now - 5 * 60_000),
    lastConfirmedAt: now - 1_000,
    type: "local_agent",
    ...patch,
  };
}

test("H1 health distinguishes age, progress, superseded, protected and terminal states", () => {
  assert.equal(classifyRuntimeTaskHealth(task(), { now }), "HEALTHY");
  assert.equal(classifyRuntimeTaskHealth(task({ lastConfirmedAt: undefined }), { now }), "PROGRESS_UNCONFIRMED");
  assert.equal(shouldHostCleanRuntimeTask(task({ lastConfirmedAt: undefined }), { now }), false, "a fresh task is never host-cleaned before its first confirmation");
  assert.equal(classifyRuntimeTaskHealth(task({ lastConfirmedAt: now - 90_000 }), { now }), "STALL_SUSPECTED");
  assert.equal(classifyRuntimeTaskHealth(task({ startedAt: new Date(now - 30 * 60_000) }), { now }), "LONG_RUNNING");
  assert.equal(classifyRuntimeTaskHealth(task(), { now, cpuPercent: 99 }), "RESOURCE_RUNAWAY_SUSPECTED");
  assert.equal(classifyRuntimeTaskHealth(task(), { now, superseded: true }), "SUPERSEDED");
  assert.equal(classifyRuntimeTaskHealth(task(), { now, protected: true }), "PROTECTED");
  assert.equal(classifyRuntimeTaskHealth(task({ status: "lost" }), { now }), "TERMINATION_UNCONFIRMED");
  // T-629: a terminal registry status is a claim, not proof the OS tree is gone.
  assert.equal(classifyRuntimeTaskHealth(task({ status: "completed" }), { now }), "SETTLEMENT_UNCONFIRMED");
  assert.equal(
    classifyRuntimeTaskHealth(task({ status: "cancelled" }), { now, processExistence: "exited" }),
    "REAPED",
    "only a verified exit is settlement",
  );
  assert.equal(shouldHostCleanRuntimeTask(task(), { now, protected: true, superseded: true }), false);
  assert.equal(classifyRuntimeTaskHealth(task(), { now, protected: true, superseded: true }), "PROTECTED");
  assert.equal(shouldHostCleanRuntimeTask(task(), { now, superseded: true }), true);
  assert.equal(shouldHostCleanRuntimeTask(task(), { now, cpuPercent: 99 }), false);
});

test("T-629: expired confirmation is unconfirmed liveness, never an automatic orphan", () => {
  const stale = task({ lastConfirmedAt: now - 5 * 60_000 });
  assert.equal(classifyRuntimeTaskHealth(stale, { now }), "LIVENESS_UNCONFIRMED");
  assert.equal(
    shouldHostCleanRuntimeTask(stale, { now }),
    false,
    "an internal timestamp expiring is not permission to kill a process",
  );
  assert.equal(
    classifyRuntimeTaskHealth(stale, { now, processExistence: "alive" }),
    "LIVENESS_UNCONFIRMED",
    "a live owned process keeps its liveness unconfirmed, not orphaned",
  );
  assert.equal(
    classifyRuntimeTaskHealth(stale, { now, processExistence: "exited" }),
    "ORPHAN_CONFIRMED",
  );
  assert.equal(
    shouldHostCleanRuntimeTask(stale, { now, processExistence: "exited" }),
    true,
  );
  assert.equal(
    classifyRuntimeTaskHealth(stale, { now, waitingExpected: true }),
    "WAITING_EXPECTED",
    "an expected long wait is classified as such, not as drift",
  );
  assert.equal(
    shouldHostCleanRuntimeTask(stale, { now, protected: true }),
    false,
  );
});

test("H2 TaskList exposes the agent's own tasks with health without stopping them", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register(task());
  registry.register(task({ taskId: "task-2", status: "lost" }));
  const calls: unknown[] = [];
  const result = await taskListToolEntry.handler({} as never, {
    toolCallId: "call-1",
    traceId: "trace-1",
    abortSignal: new AbortController().signal,
    runtimeTaskRegistry: registry,
    emitEvent: async (event) => { calls.push(event); },
  } as never) as { tasks: Array<{ task_id: string; health: string; pid: string | null }> };
  assert.equal(TASK_LIST_TOOL_NAME, "TaskList");
  assert.deepEqual(result.tasks.map((entry) => [entry.task_id, entry.health]), [
    ["task-1", "HEALTHY"],
    ["task-2", "TERMINATION_UNCONFIRMED"],
  ]);
  assert.deepEqual(calls, [], "TaskList is read-only");
});
