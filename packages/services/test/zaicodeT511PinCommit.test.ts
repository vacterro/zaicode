import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSessionTraceId, type StoragePinState } from "@zcode/shared";
import { setDataBaseDir } from "../src/paths.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { ZCodeAgentSessionTarget, ZCodeAgentSetSessionPinParams } from "../src/zcode-agent/zcodeAgent.js";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";

type Options = Parameters<typeof createZCodeTaskServiceAdapter>[0];

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-pin-commit-"));
  setDataBaseDir(dir);
  const repo = new TaskIndexRepo(join(dir, "tasks.sqlite"));
  const meta = {
    taskId: "cold", traceId: createSessionTraceId(), workspacePath: dir,
    workspaceIdentity: "remote-fixture", title: "cold",
    mode: "build" as const, provider: "glm" as const, createdAt: 1, updatedAt: 2,
  };
  await repo.syncTaskMeta({ meta, archived: true });
  const canonical = { state: { pinned: null, revision: 0 } as StoragePinState };
  const reads: ZCodeAgentSessionTarget[] = [];
  const writes: ZCodeAgentSetSessionPinParams[] = [];
  const events: string[] = [];
  const agent = {
    async getSessionPin(input: ZCodeAgentSessionTarget) {
      reads.push(input);
      return { ...canonical.state };
    },
    async setSessionPin(input: ZCodeAgentSetSessionPinParams) {
      writes.push(input);
      if (input.expectedRevision !== canonical.state.revision) {
        throw new Error("session_pin_revision_conflict");
      }
      canonical.state = { pinned: input.pinned, revision: canonical.state.revision + 1 };
      return canonical.state;
    },
    resumeSession() { throw new Error("pin must not resume a conversation"); },
    createSession() { throw new Error("pin must not create a conversation"); },
    disposeAll() {},
  };
  const disposable = () => ({ dispose() {} });
  const service = createZCodeTaskServiceAdapter({
    taskIndexRepo: repo,
    zcodeAgentService: agent as unknown as Options["zcodeAgentService"],
    taskIndexSyncer: {
      onSessionTerminalEvent: disposable, onSessionReadyEvent: disposable,
      emitWorkspaceTaskListChanged(_target: unknown, _meta: unknown, reason: string) {
        events.push(reason);
      },
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });
  t.after(async () => {
    service.disposeAll(); repo.close(); setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  });
  // pinned/archived are index membership columns, not ZCodeTaskMeta fields.
  const indexed = async (pinned: boolean) => (await repo.listTaskMetas({
    workspacePath: dir, workspaceIdentity: meta.workspaceIdentity, pinned, archived: true,
  })).some(task => task.taskId === meta.taskId);
  return { repo, meta, canonical, reads, writes, events, agent, service, indexed };
}

for (const failure of [false, true]) {
  test(`pin acknowledgement follows durable session protection; persistence failure=${failure}`, async t => {
    const h = await fixture(t);
    const commit = h.agent.setSessionPin;
    let attempts = 0;
    t.mock.method(h.agent, "setSessionPin", async (input: ZCodeAgentSetSessionPinParams) => {
      attempts++;
      assert.deepEqual(input, {
        sessionId: h.meta.taskId, workspacePath: h.meta.workspacePath,
        workspaceIdentity: h.meta.workspaceIdentity, remoteSessionId: undefined,
        pinned: true, expectedRevision: 0,
      });
      assert.equal(await h.indexed(false), true, "projection cannot precede commit");
      assert.equal(h.events.length, 0, "notification cannot precede commit");
      if (failure) throw new Error("pin commit fixture failure");
      return commit(input);
    });
    const before = await h.repo.getTaskMeta(h.meta);
    const attempt = h.service.setTaskPinned({ ...h.meta, pinned: true });
    if (failure) await assert.rejects(attempt, /pin commit fixture failure/);
    else assert.equal((await attempt).taskId, h.meta.taskId);
    assert.equal(attempts, 1, "pin must reach session database authority");
    assert.equal(await h.indexed(true), !failure);
    assert.equal(await h.indexed(false), failure, "archive membership must remain unchanged");
    assert.deepEqual(await h.repo.getTaskMeta(h.meta), before, "pin must not change session age or metadata");
    assert.deepEqual(h.canonical.state, failure ? { pinned: null, revision: 0 } : { pinned: true, revision: 1 });
    assert.deepEqual(h.events, failure ? [] : ["task_pinned"]);
  });
}

test("stale CAS cannot retry over a newer concurrent unpin", async t => {
  const h = await fixture(t);
  h.canonical.state = { pinned: false, revision: 0 };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const commit = h.agent.setSessionPin;
  t.mock.method(h.agent, "setSessionPin", async (input: ZCodeAgentSetSessionPinParams) => {
    if (input.pinned) { entered.resolve(); await release.promise; }
    return commit(input);
  });
  const stale = assert.rejects(h.service.setTaskPinned({ ...h.meta, pinned: true }), /session_pin_revision_conflict/);
  await entered.promise;
  try {
    await h.service.setTaskPinned({ ...h.meta, pinned: false });
  } finally {
    release.resolve();
  }
  await stale;
  assert.equal(h.reads.length, 2, "no retry may read a newer revision");
  assert.equal(h.writes.length, 2, "one CAS per intent");
  assert.deepEqual(h.writes.map(input => input.expectedRevision), [0, 0]);
  assert.deepEqual(h.canonical.state, { pinned: false, revision: 1 });
  assert.equal(await h.indexed(false), true);
  assert.deepEqual(h.events, ["task_unpinned"]);
});

test("projection failure never resumes or undoes a committed pin", async t => {
  const h = await fixture(t);
  t.mock.method(h.repo, "updateTaskState", async () => { throw new Error("projection fixture failure"); });
  await assert.rejects(h.service.setTaskPinned({ ...h.meta, pinned: true }), /projection fixture failure/);
  assert.deepEqual(h.canonical.state, { pinned: true, revision: 1 });
  assert.equal(h.writes.length, 1, "projection failure must not undo or repeat the commit");
  assert.equal(await h.indexed(false), true);
  assert.deepEqual(h.events, []);
});

test("pin accepts only booleans before reading or mutating authority", async t => {
  const h = await fixture(t);
  for (const pinned of [undefined, null, 0, 1, "false", {}, []]) {
    await assert.rejects(h.service.setTaskPinned({ ...h.meta, pinned: pinned as boolean }), TypeError);
  }
  assert.equal(h.reads.length, 0);
  assert.equal(h.writes.length, 0);
  assert.equal(await h.indexed(false), true);
  assert.deepEqual(h.events, []);
});

test("unknown or mismatched commit response cannot become an index acknowledgement", async t => {
  const h = await fixture(t);
  for (const response of [
    { pinned: null, revision: 0 }, { pinned: false, revision: 1 }, { pinned: true, revision: 0 },
  ]) {
    t.mock.method(h.agent, "setSessionPin", async () => response as StoragePinState);
    await assert.rejects(h.service.setTaskPinned({ ...h.meta, pinned: true }));
  }
  assert.equal(await h.indexed(false), true);
  assert.deepEqual(h.events, []);
});

test("explicit unpin uses the next canonical revision and preserves archive membership", async t => {
  const h = await fixture(t);
  await h.service.setTaskPinned({ ...h.meta, pinned: true });
  await h.service.setTaskPinned({ ...h.meta, pinned: false });
  assert.deepEqual(h.writes.map(input => input.expectedRevision), [0, 1]);
  assert.deepEqual(h.canonical.state, { pinned: false, revision: 2 });
  assert.equal(await h.indexed(false), true);
  assert.deepEqual(h.events, ["task_pinned", "task_unpinned"]);
});
