import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";
import { findSupersededRuntimeTaskIds } from "../src/runtime-task/hygiene.js";
import { registerRuntimeBackgroundTask } from "../src/tool/executor/background-task-registry.js";
import type { ToolExecutorDeps } from "../src/tool/executor/types.js";

// T-636: the supersession classifier needs an explicit retry identity. A caller
// that replaces its own attempt says so with the same logicalOperationId; the
// Host assigns the sequence. Command text is never compared.

function call(id: string, command: string, logicalOperationId?: string) {
  return {
    id,
    name: "Bash",
    input: {
      command,
      run_in_background: true,
      ...(logicalOperationId ? { logicalOperationId } : {}),
    },
  };
}

test("T636: three declared attempts of one operation get 1..3 and only the last survives supersession", () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  const deps = { runtimeTaskRegistry: registry } as unknown as ToolExecutorDeps;
  registerRuntimeBackgroundTask(deps, call("call-1", "npm run verify", "ui-baseline"), "task-1", {});
  // The replacement is a DIFFERENT command on purpose: identity, not text, decides.
  registerRuntimeBackgroundTask(deps, call("call-2", "npm run verify:retry", "ui-baseline"), "task-2", {});
  registerRuntimeBackgroundTask(deps, call("call-3", "npx tsc -b", "ui-baseline"), "task-3", {});
  const tasks = Object.values(registry.all());
  assert.deepEqual(
    tasks.map((task) => [task.taskId, task.attemptId, task.attemptSequence]),
    [
      ["task-1", "call-1", 1],
      ["task-2", "call-2", 2],
      ["task-3", "call-3", 3],
    ],
  );
  assert.deepEqual([...findSupersededRuntimeTaskIds(tasks)].sort(), ["task-1", "task-2"]);
});

test("T636: a differently-worded retry without the field stays unnumbered and is never superseded", () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  const deps = { runtimeTaskRegistry: registry } as unknown as ToolExecutorDeps;
  registerRuntimeBackgroundTask(deps, call("call-a", "npm test"), "task-a", {});
  registerRuntimeBackgroundTask(deps, call("call-b", "npm test"), "task-b", {});
  const tasks = Object.values(registry.all());
  assert.equal(tasks[0]?.logicalOperationId, undefined);
  assert.equal(tasks[1]?.attemptSequence, undefined);
  assert.deepEqual([...findSupersededRuntimeTaskIds(tasks)], []);
});

test("T636: an independent parallel test with its own identity is not superseded", () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  const deps = { runtimeTaskRegistry: registry } as unknown as ToolExecutorDeps;
  registerRuntimeBackgroundTask(deps, call("call-1", "npm run verify", "ui-baseline"), "task-1", {});
  registerRuntimeBackgroundTask(deps, call("call-2", "npm run verify", "ui-baseline"), "task-2", {});
  registerRuntimeBackgroundTask(deps, call("call-p", "npm run perf", "perf-suite"), "task-p", {});
  assert.deepEqual([...findSupersededRuntimeTaskIds(Object.values(registry.all()))], ["task-1"]);
});
