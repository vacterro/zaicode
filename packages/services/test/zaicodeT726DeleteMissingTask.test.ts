import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSessionTraceId } from "@zcode/shared";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";

/**
 * T-726: a task can be visible in the sidebar (the live session index) while the
 * durable task index has no row for it, or already holds its tombstone. Deleting
 * it resumed a cold agent just to have something to mark, and failed when that
 * agent no longer knew the session. Delete is idempotent: the wanted end state is
 * "this task is gone and stays gone", and no agent has to start for it.
 */

type Options = Parameters<typeof createZCodeTaskServiceAdapter>[0];

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-t726-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const target = { workspacePath: dir, workspaceIdentity: "local-fixture", taskId: "sess_cold" };
  const meta = {
    ...target,
    traceId: createSessionTraceId(),
    title: "PHASE SCOUT T-2293",
    mode: "build" as const,
    provider: "glm" as const,
    createdAt: 1,
    updatedAt: 2,
  };
  const events: string[] = [];
  const commands: string[] = [];
  const agent = {
    resumeSession() {
      throw new Error("delete must not start an agent");
    },
    async sendConversationCommandV4(input: { envelope: { type: string; sessionId?: string } }) {
      commands.push(`${input.envelope.type}:${input.envelope.sessionId}`);
      return { status: "accepted" };
    },
    disposeAll() {},
  };
  const disposable = () => ({ dispose() {} });
  const service = createZCodeTaskServiceAdapter({
    taskIndexRepo: repo,
    zcodeAgentService: agent as unknown as Options["zcodeAgentService"],
    taskIndexSyncer: {
      onSessionTerminalEvent: disposable,
      onSessionReadyEvent: disposable,
      emitWorkspaceTaskListChanged(_target: unknown, _meta: unknown, reason: string) {
        events.push(reason);
      },
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });
  t.after(async () => {
    service.disposeAll();
    repo.close();
    setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  });
  return { repo, meta, target, events, commands, service };
}

test("D1: a task without an index row deletes cleanly and leaves a tombstone", async (t) => {
  const h = await fixture(t);
  await h.service.deleteTask(h.target);
  assert.deepEqual(await h.repo.listDeletedTaskIds(h.target), ["sess_cold"]);
  assert.deepEqual(h.commands, ["deleteSession:sess_cold"], "the CLI session is deleted too");
  assert.deepEqual(h.events, ["task_deleted"]);
});

test("D2: a later agent snapshot cannot bring the deleted task back", async (t) => {
  const h = await fixture(t);
  await h.service.deleteTask(h.target);
  await h.repo.syncTaskMeta({ meta: h.meta });
  assert.deepEqual(await h.repo.listTaskMetas(h.target), []);
  assert.deepEqual(await h.repo.listDeletedTaskIds(h.target), ["sess_cold"]);
});

test("D3: deleting twice succeeds both times", async (t) => {
  const h = await fixture(t);
  await h.repo.syncTaskMeta({ meta: h.meta });
  await h.service.deleteTask(h.target);
  await h.service.deleteTask(h.target);
  assert.deepEqual(await h.repo.listDeletedTaskIds(h.target), ["sess_cold"]);
  assert.deepEqual(await h.repo.listTaskMetas(h.target), []);
});

test("D4: the batch path deletes a missing row as well", async (t) => {
  const h = await fixture(t);
  await h.repo.syncTaskMeta({ meta: { ...h.meta, taskId: "sess_known" } });
  const result = await h.service.deleteTasks!({
    workspacePath: h.target.workspacePath,
    workspaceIdentity: h.target.workspaceIdentity,
    taskIds: ["sess_known", "sess_cold"],
  });
  assert.deepEqual(result.deletedTaskIds, ["sess_known", "sess_cold"]);
  assert.deepEqual(result.failedTaskIds, []);
  assert.deepEqual(h.events, ["task_deleted"], "one event per batch");
});

test("D5: a storage failure is still reported, never turned into a fake success", async (t) => {
  const h = await fixture(t);
  await h.repo.syncTaskMeta({ meta: h.meta });
  t.mock.method(h.repo, "deleteTask", async () => {
    throw new Error("database is locked");
  });
  await assert.rejects(h.service.deleteTask(h.target), /database is locked/);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.commands, [], "the CLI session survives when the tombstone was not written");
});
