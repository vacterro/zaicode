import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DIRECTOR_AUDIT_SESSION_PREFIX } from "@zcode/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

test("the private Director audit session is readable by ID but absent from chat lists and search counts", async () => {
  const workspacePath = await mkdtemp(join(tmpdir(), "director-mirror-index-"));
  const repo = new TaskIndexRepo(join(workspacePath, "tasks.sqlite"));
  try {
    const meta = { workspacePath, traceId: "trace", title: "indexed chat", mode: "build", provider: "glm", createdAt: 1, updatedAt: 2 } as const;
    const mirror = DIRECTOR_AUDIT_SESSION_PREFIX + "test";
    for (const taskId of ["executor", mirror]) {
      await repo.syncTaskMeta({ meta: { ...meta, taskId } });
    }
    assert.ok(await repo.getTaskMeta({ workspacePath, taskId: mirror }));
    assert.deepEqual((await repo.listTaskMetas({ workspacePath })).map((row) => row.taskId), ["executor"]);
    const results = await repo.queryTaskList({ kind: "active", workspaceScopes: [{ workspacePath }], sortBy: "updated", search: "indexed" });
    assert.deepEqual(results.items.map((row) => row.taskId), ["executor"]);
    assert.equal(results.total, 1);
  } finally {
    repo.close();
    await rm(workspacePath, { recursive: true, force: true });
  }
});
