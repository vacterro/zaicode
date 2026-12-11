import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { ProtocolRuntimeResources } from "../src/zcode-protocol/runtime-resources.js";
import {
  commandAckSchema,
  sessionsIndexTopic,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import { createConversationV4Gateway } from "../src/zcode-protocol/v4-bridge.js";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { sessionMgmtHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-mgmt.js";

const SESSION = "delete-ack-session";
const WORKSPACE = "remote:ssh:fixture:22:tester:/project";
const command = (commandId = "delete-1", overrides: Partial<CommandEnvelope> = {}): CommandEnvelope => ({
  commandId, clientId: "delete-ack-client", issuedAt: 1,
  sessionId: SESSION, type: "deleteSession", payload: {}, ...overrides,
});

function fixture(options: { cold?: boolean; absent?: boolean; draft?: boolean } = {}) {
  let stored: any = options.absent ? null : {
    id: SESSION, directory: "/project", workspaceID: WORKSPACE,
    title: "History", time: { created: 1, updated: 1 }, taskType: "interactive",
  };
  const calls: string[] = [];
  const wires: any[] = [];
  let close: () => Promise<void> = async () => {};
  let remove: () => Promise<boolean> = async () => {
    const existed = stored !== null;
    stored = null;
    return existed;
  };
  const runtime: any = {
    hasResidencyBlockingWork: () => false,
    beginShutdown: () => { calls.push("shutdown"); },
    getSessionModelSelection: () => undefined,
    getPlanEnabled: () => false,
  };
  const record: any = {
    app: {
      sessionId: SESSION, runtime,
      close: async () => { calls.push("close"); await close(); calls.push("closed"); },
      getMode: () => "build", listModels: () => [],
    },
    workspace: { workspacePath: "/project", workspaceKey: WORKSPACE, workspaceIdentity: WORKSPACE },
    persistence: options.draft ? "deferred" : "immediate",
    createdAt: 1, updatedAt: 1, taskType: "interactive",
    unsubscribe: () => { calls.push("unsubscribe"); },
  };
  const store: any = {
    getSession: async () => stored,
    deleteSession: async (_id: string, deletionOptions: unknown) => {
      // T-658: pending work is resolved INSIDE the storage transaction. `force`
      // (which bypasses active/pinned protection) must still never be used.
      assert.deepEqual(
        deletionOptions,
        { resolvePendingWork: true },
        "explicit deletion resolves pending work without forcing unsafe cleanup",
      );
      calls.push("delete");
      return remove();
    },
    messages: async () => [],
    listSessions: async () => stored ? [stored] : [],
  };
  const context: any = {
    deps: { sessionStore: store },
    sessions: new Map(options.cold ? [] : [[SESSION, record]]),
    v4Interactions: { hasPendingForSession: () => false },
    notify: (notification: any) => { wires.push(notification); },
  };
  const gateway = createConversationV4Gateway(context);
  context.v4Gateway = gateway;
  let connection = 0;
  const index = async () => {
    const result = await gateway.subscribeSessionsIndex({
      connectionId: `index-${++connection}`, topic: sessionsIndexTopic(WORKSPACE),
      clientMode: "desktop-continuous",
    });
    assert.equal(result.initialFrame.payload.kind, "snapshot");
    return (result.initialFrame.payload as any).snapshot.sessions;
  };
  return {
    context, gateway, record, runtime, store, calls, wires, index,
    stored: () => stored,
    close: (next: typeof close) => { close = next; },
    remove: (next: typeof remove) => { remove = next; },
    erase: () => { stored = null; },
  };
}

// The real bridge, gateway, inbox and wire schema must agree on the durable boundary.
test("delete ACK waits for close and committed deletion before removing the index", async (t) => {
  const f = fixture();
  t.after(() => f.gateway.dispose());
  assert.equal((await f.index()).length, 1);
  let finishClose!: () => void;
  let reachedClose!: () => void;
  const closing = new Promise<void>((resolve) => { reachedClose = resolve; });
  f.close(() => new Promise<void>((resolve) => { finishClose = resolve; reachedClose(); }));
  let commit!: () => void;
  let reachedDelete!: () => void;
  const deleting = new Promise<void>((resolve) => { reachedDelete = resolve; });
  f.remove(() => new Promise<boolean>((resolve) => {
    reachedDelete();
    commit = () => { f.erase(); resolve(true); };
  }));
  let acknowledged = false;
  const pending = f.gateway.handleCommand(command()).then((ack) => { acknowledged = true; return ack; });
  await closing;
  assert.equal(f.calls.includes("delete"), false);
  assert.equal((await f.index()).length, 1);
  assert.equal(acknowledged, false);
  finishClose();
  await deleting;
  assert.equal((await f.index()).length, 1);
  assert.equal(acknowledged, false);
  commit();
  const ack = commandAckSchema.parse(await pending);
  assert.equal(ack.status, "accepted");
  assert.deepEqual(ack.result, { type: "deleteSession", sessionId: SESSION, outcome: "deleted" });
  assert.equal(f.context.sessions.has(SESSION), false);
  assert.equal((await f.index()).length, 0);
  assert.ok(f.calls.indexOf("closed") < f.calls.indexOf("delete"));
  const duplicate = commandAckSchema.parse(await f.gateway.handleCommand(command()));
  assert.equal(duplicate.status, "duplicate");
  assert.deepEqual(duplicate.result, ack.result);
  assert.equal(f.calls.filter((call) => call === "delete").length, 1);
});

test("cold deletion serializes index removal behind an in-flight stored seed", async (t) => {
  const f = fixture({ cold: true });
  t.after(() => f.gateway.dispose());
  const read = Promise.withResolvers<void>();
  const finishSeed = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  f.store.listSessions = async () => {
    const snapshot = [f.stored()];
    read.resolve();
    await finishSeed.promise;
    return snapshot;
  };
  f.remove(async () => { f.erase(); committed.resolve(); return true; });
  const seeding = f.index();
  await read.promise;
  const deleting = f.gateway.handleCommand(command());
  await committed.promise;
  finishSeed.resolve();
  await seeding;
  const ack = commandAckSchema.parse(await deleting);
  assert.equal(ack.status, "accepted");
  assert.equal((await f.index()).length, 0, "a stale seed must not resurrect committed deletion");
});

for (const failure of ["refused", "throw", "invalid-result"] as const) {
  test(`delete ${failure}: failed ACK retains DB/index, retires closed runtime`, async (t) => {
    const f = fixture();
    t.after(() => f.gateway.dispose());
    assert.equal((await f.index()).length, 1);
    f.remove(async () => {
      if (failure === "throw") throw new Error("fixture storage write failed");
      return failure === "refused" ? false : undefined as any;
    });
    const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
    assert.equal(ack.status, "failed");
    assert.equal(ack.reasonCode, failure === "refused"
      ? "fault.command.sessionDeleteRefused" : "fault.command.executionFailed");
    assert.equal(ack.result, undefined);
    assert.ok(f.stored());
    assert.equal((await f.index()).length, 1);
    assert.equal(f.context.sessions.has(SESSION), false, "closed app is not a usable runtime");
    const send = await f.gateway.handleCommand(command("send-after-failure", {
      type: "sendText", payload: { text: "must resume first" },
    }));
    assert.equal(send.status, "rejected");
    assert.equal(send.reasonCode, "proto.sessionNotFound");
    f.remove(async () => { f.erase(); return true; });
    const retry = commandAckSchema.parse(await f.gateway.handleCommand(command("delete-retry")));
    assert.equal(retry.status, "accepted");
    assert.equal((retry.result as any).outcome, "deleted");
    assert.equal((await f.index()).length, 0);
    assert.equal(f.calls.filter((call) => call === "close").length, 1);
  });
}

test("close failure defers deletion, quarantines runtime, retains DB/index", async (t) => {
  const f = fixture();
  t.after(() => f.gateway.dispose());
  assert.equal((await f.index()).length, 1);
  f.close(async () => { throw new Error("fixture close failed"); });
  const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
  assert.equal(ack.status, "failed");
  assert.equal(ack.reasonCode, "fault.command.sessionDeleteDeferred");
  assert.equal(ack.result, undefined);
  assert.equal(f.calls.includes("delete"), false);
  assert.ok(f.stored());
  assert.equal((await f.index()).length, 1);
  assert.equal(f.record.restoreWarning?.type, "fault.command.sessionDeleteDeferred");
  const send = await f.gateway.handleCommand(command("send-after-close-failure", {
    type: "sendText", payload: { text: "must not run" },
  }));
  assert.notEqual(send.status, "accepted");
  const host = (f.gateway as any).host;
  await assert.rejects(host.resumePersistedSession(SESSION), { reasonCode: "fault.command.sessionDeleteDeferred" });
});

test("invalid session ID is rejected before host mutation", async () => {
  let deleted = false;
  await assert.rejects(sessionMgmtHandlers.deleteSession({
    getRecord: () => undefined,
    deleteSessionRecord: async () => { deleted = true; return "deleted"; },
  }, command("invalid", { sessionId: null })), /requires a sessionId/);
  assert.equal(deleted, false);
});

test("runtime replacement during close defers deletion without evicting replacement", async (t) => {
  const f = fixture();
  t.after(() => f.gateway.dispose());
  await f.index();
  const replacement = { ...f.record };
  f.close(async () => { f.context.sessions.set(SESSION, replacement); });
  const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
  assert.equal(ack.status, "failed");
  assert.equal(ack.reasonCode, "fault.command.sessionDeleteDeferred");
  assert.equal(f.calls.includes("delete"), false);
  assert.equal(f.context.sessions.get(SESSION), replacement);
  assert.ok(f.stored());
  assert.equal((await f.index()).length, 1);
});

for (const busy of ["foreground", "aborted-finalizing", "finalization", "runtime", "interaction"] as const) {
  test(`delete refuses ${busy} without closing runtime`, async (t) => {
    const f = fixture();
    t.after(() => f.gateway.dispose());
    if (busy === "foreground" || busy === "aborted-finalizing") {
      f.record.activeAbortController = new AbortController();
      if (busy === "aborted-finalizing") f.record.activeAbortController.abort();
    }
    if (busy === "finalization") f.record.residencyFinalizationCount = 1;
    if (busy === "runtime") f.runtime.hasResidencyBlockingWork = () => true;
    if (busy === "interaction") f.context.v4Interactions.hasPendingForSession = () => true;
    const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
    assert.equal(ack.status, "failed");
    assert.equal(ack.reasonCode, "fault.command.sessionBusy");
    assert.deepEqual(f.calls, []);
    assert.ok(f.stored());
  });
}

for (const kind of ["cold", "already-absent", "draft"] as const) {
  test(`delete ${kind} returns only the observed durable outcome`, async (t) => {
    const f = fixture({ cold: kind !== "draft", absent: kind !== "cold", draft: kind === "draft" });
    t.after(() => f.gateway.dispose());
    await f.index();
    const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
    assert.equal(ack.status, "accepted");
    assert.deepEqual(ack.result, {
      type: "deleteSession", sessionId: SESSION, outcome: kind === "cold" ? "deleted" : "alreadyAbsent",
    });
    assert.equal(f.stored(), null);
    assert.equal(f.context.sessions.has(SESSION), false);
    assert.equal((await f.index()).length, 0);
  });
}

test("missing delete port refuses before closing even an absent deferred draft", async (t) => {
  const f = fixture({ absent: true, draft: true });
  t.after(() => f.gateway.dispose());
  delete f.store.deleteSession;
  const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
  assert.equal(ack.status, "failed");
  assert.equal(ack.reasonCode, "fault.command.capabilityUnsupported");
  assert.deepEqual(f.calls, []);
  assert.equal(f.context.sessions.has(SESSION), true);
  await assert.rejects(sessionMgmtHandlers.deleteSession({ getRecord: () => undefined }, command()), {
    reasonCode: "fault.command.capabilityUnsupported",
  });
});

test("false is not alreadyAbsent when the verifying read fails", async (t) => {
  const f = fixture({ cold: true });
  t.after(() => f.gateway.dispose());
  await f.index();
  f.remove(async () => {
    f.store.getSession = async () => { throw new Error("fixture verification read failed"); };
    return false;
  });
  const ack = commandAckSchema.parse(await f.gateway.handleCommand(command()));
  assert.equal(ack.status, "failed");
  assert.equal(ack.result, undefined);
  assert.ok(f.stored());
  assert.equal((await f.index()).length, 1);
});

test("production app protection releases before explicit deletion under Never retention", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-delete-ack-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "fixture.sqlite") });
  const f = fixture();
  try {
    await store.setStorageRetentionConfig({ retentionMinutes: 0 });
    await store.createSession({
      id: SESSION as any, projectID: "delete-ack-project" as any,
      workspaceID: WORKSPACE as any, directory: "/project", slug: "delete-ack", title: "History", version: "1",
    });
    f.context.deps.sessionStore = store;
    let finishClose!: () => void;
    let reachedClose!: () => void;
    const closing = new Promise<void>((resolve) => { reachedClose = resolve; });
    f.close(() => new Promise<void>((resolve) => { finishClose = resolve; reachedClose(); }));
    const resources = new ProtocolRuntimeResources(async () => f.record.app, store);
    f.record.app = await resources.create({ sessionId: SESSION } as any);
    const releaseOther = store.protectSessions([SESSION]);
    try {
      assert.equal((await f.index()).length, 1);
      assert.equal(await store.deleteSession(SESSION as any), false, "live app is protected");
      const pending = f.gateway.handleCommand(command());
      await closing;
      assert.equal(await store.deleteSession(SESSION as any), false, "close must settle first");
      assert.equal((await f.index()).length, 1);
      finishClose();
      const refused = commandAckSchema.parse(await pending);
      assert.equal(refused.status, "failed");
      assert.equal(refused.reasonCode, "fault.command.sessionDeleteRefused");
      assert.equal(f.context.sessions.has(SESSION), false);
      assert.ok(await store.getSession(SESSION as any));
      assert.equal((await f.index()).length, 1);
      releaseOther();
      const ack = commandAckSchema.parse(await f.gateway.handleCommand(command("after-other-release")));
      assert.equal(ack.status, "accepted");
      assert.deepEqual(ack.result, { type: "deleteSession", sessionId: SESSION, outcome: "deleted" });
      assert.equal(await store.getSession(SESSION as any), null);
      assert.equal((await f.index()).length, 0);
      assert.equal((await store.getStorageRetentionConfig()).retentionMinutes, 0);
    } finally {
      finishClose?.();
      releaseOther();
      await f.record.app.close();
    }
  } finally {
    f.gateway.dispose();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("cold deletion exception keeps guard, session-scoped identity and conditional revision checks", async () => {
  let guarded = 0;
  const inbox = new CommandInbox({
    getRevision: () => null, getLogEpoch: () => null,
    guard: () => { guarded++; return { verdict: "reject", reasonCode: "guard.foreignWorkspace" }; },
  });
  const rejected = await inbox.handle(command());
  assert.equal(rejected.kind, "ack");
  assert.equal(rejected.ack.reasonCode, "guard.foreignWorkspace");
  assert.equal(guarded, 1);
  for (const overrides of [{ sessionId: null }, { baseRevision: 3 }, { baseLogEpoch: "old-epoch" }]) {
    const conditional = await inbox.handle(command(`conditional-${JSON.stringify(overrides)}`, overrides));
    assert.equal(conditional.kind, "ack");
    assert.equal(conditional.ack.reasonCode, "proto.sessionNotFound");
  }
  const other = await inbox.handle(command("not-delete", { type: "closeSession" }));
  assert.equal(other.kind, "ack");
  assert.equal(other.ack.reasonCode, "proto.sessionNotFound");
});
