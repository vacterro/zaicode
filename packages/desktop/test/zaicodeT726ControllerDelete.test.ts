import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createWindowHostControllerRuntime } from "../src/host/windowHostControllerService.js";

/**
 * T-726: the sidebar can show a task the Host's task index has no row for (its
 * session runtime is cold). Delete then died on "列表 mutation 无法解析唯一
 * source ... matches=0". Delete wants the task gone, so a missing row is not an
 * error as long as the project itself is resolved; every other mutation still
 * needs the row.
 */

type Runtime = ReturnType<typeof createWindowHostControllerRuntime>;
type Source = NonNullable<
  ReturnType<Parameters<typeof createWindowHostControllerRuntime>[0]["resolveSource"]>
>;

const SCOPE = { workspacePath: "V:/p", workspaceIdentity: "local:abc" };

function fixture(options: { rows?: string[]; unresolved?: boolean } = {}) {
  const deleted: unknown[] = [];
  const pinned: unknown[] = [];
  let rows = (options.rows ?? []).map((taskId) => ({
    ...SCOPE,
    taskId,
    title: taskId,
    mode: "build",
    createdAt: 1,
    updatedAt: 1,
  }));
  const taskService = {
    listTasks: async () => rows,
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [],
    deleteTask: async (params: { taskId: string }) => {
      deleted.push(params);
      rows = rows.filter((row) => row.taskId !== params.taskId);
    },
    setTaskPinned: async (params: unknown) => {
      pinned.push(params);
    },
  };
  let id = 0;
  const runtime: Runtime = createWindowHostControllerRuntime({
    createId: () => `id-${++id}`,
    resolveSource: () =>
      options.unresolved
        ? null
        : ({
            scope: { kind: "local", ...SCOPE },
            taskService,
            sourceAvailability: "online",
          } as unknown as Source),
  });
  return { runtime, deleted, pinned };
}

test("H1: deleting a task the index does not know reaches the task service", async () => {
  const { runtime, deleted } = fixture();
  const address = await runtime.resolveTaskAddress({
    ...SCOPE,
    taskId: "sess_cold",
    allowMissingTask: true,
  });
  await runtime.service.mutateTask({ address, mutation: { kind: "delete" } });
  assert.deepEqual(deleted, [{ taskId: "sess_cold", ...SCOPE }]);
});

test("H2: a row opened under another identity is deleted under the resolved one", async () => {
  // Delete and reopen must name the same task: the Host's resolved scope wins.
  const { runtime, deleted } = fixture({ rows: ["sess_known"] });
  const address = await runtime.resolveTaskAddress({
    workspacePath: SCOPE.workspacePath,
    taskId: "sess_known",
    allowMissingTask: true,
  });
  await runtime.service.mutateTask({ address, mutation: { kind: "delete" } });
  assert.deepEqual(deleted, [{ taskId: "sess_known", ...SCOPE }]);
});

test("H3: an unresolved project still refuses, and nothing is deleted", async () => {
  const { runtime, deleted } = fixture({ unresolved: true });
  await assert.rejects(
    runtime.resolveTaskAddress({ ...SCOPE, taskId: "sess_cold", allowMissingTask: true }),
  );
  assert.deepEqual(deleted, []);
});

test("H4: pin still needs the row", async () => {
  const { runtime, pinned } = fixture();
  await assert.rejects(runtime.resolveTaskAddress({ ...SCOPE, taskId: "sess_cold" }));
  await assert.rejects(
    runtime.service.mutateTask({
      address: { ...SCOPE, taskId: "sess_cold" },
      mutation: { kind: "pin", pinned: true },
    }),
  );
  assert.deepEqual(pinned, []);
});

test("H5: the Host routes delete, and only delete, with a missing row allowed", () => {
  const host = readFileSync(new URL("../src/host/index.ts", import.meta.url), "utf8");
  const route = host.slice(
    host.indexOf("function createControllerRoutedTaskService("),
    host.indexOf('if (property === "deleteArchivedTasks")'),
  );
  assert.match(route, /mutation\.kind === "delete" \? \{ allowMissingTask: true \} : \{\}/);
});
