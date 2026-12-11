import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Emitter } from "@zcode/rpc";
import {
  resolveWorkspaceKey, zcodeProtocolMethods, type ZCodeProtocolMessage,
} from "@zcode/shared";
import { setDataBaseDir } from "../src/paths.js";
import type { ZCodeAgentSessionTarget, ZCodeAgentSetSessionPinParams } from "../src/zcode-agent/zcodeAgent.js";
import { ZCodeAgentProcessManager } from "../src/zcode-agent/zcodeAgentProcessManager.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";
import { ZCodeProtocolClient } from "../src/zcode-agent/zcodeProtocolClient.js";

async function fixture(t: TestContext, waitForStorage = false) {
  const dir = await mkdtemp(join(tmpdir(), "zcode-pin-cold-"));
  setDataBaseDir(dir);
  const requests: Array<{ method: string; params: unknown }> = [];
  const targets: Array<{ workspacePath: string; workspaceIdentity?: string }> = [];
  const reply = { value: { pinned: null, revision: 0 } as unknown, error: undefined as string | undefined };
  const messages = new Emitter<ZCodeProtocolMessage>();
  const closed = new Emitter<{ reason?: string }>();
  const client = new ZCodeProtocolClient({
    kind: "memory", onMessage: messages.event, onClose: closed.event,
    async send(message) {
      assert.ok("method" in message && "id" in message);
      assert.ok(message.method === zcodeProtocolMethods.storageGetSessionPin ||
        message.method === zcodeProtocolMethods.storageSetSessionPin,
      "pin must never resume/create/read a conversation");
      requests.push({ method: message.method, params: message.params });
      messages.fire(reply.error
        ? { id: message.id, error: { code: -32603, message: reply.error } }
        : { id: message.id, result: reply.value });
    },
    dispose() { messages.dispose(); closed.dispose(); },
  }, { requireStorageStartup: waitForStorage, requestTimeoutMs: 1_000 });
  t.mock.method(ZCodeAgentProcessManager.prototype, "getClient", async target => {
    targets.push(target);
    return client;
  });
  const service = createZCodeAgentService({
    modelSelectionReadinessSource: {
      async getView() { throw new Error("pin must not require a model/provider"); },
    },
  });
  t.after(async () => {
    await service.disposeAllAndWait(); client.dispose(); setDataBaseDir(null);
    await rm(dir, { recursive: true, force: true });
  });
  return { service, client, requests, targets, reply, dir };
}

test("COLD pin targets identity/remote host, waits for storage, leaves absent legacy unknown", async t => {
  const h = await fixture(t, true);
  const target = {
    sessionId: "cold", workspacePath: h.dir, workspaceIdentity: "remote-fixture-a", remoteSessionId: "host-a",
  };
  const waiting = Promise.withResolvers<void>();
  const wait = h.client.storageStartup.wait.bind(h.client.storageStartup);
  t.mock.method(h.client.storageStartup, "wait", (...args) => { waiting.resolve(); return wait(...args); });
  const pending = h.service.getSessionPin(target);
  await waiting.promise;
  assert.equal(h.requests.length, 0, "request cannot precede storage readiness");
  assert.equal(h.client.storageStartup.accept({
    schemaVersion: 1, attemptId: "pin-fixture", databaseId: "pin-db", databaseKind: "session",
    sequence: 1, phase: "ready", elapsedMs: 0,
  }), true);
  assert.deepEqual(await pending, { pinned: null, revision: 0 });
  const workspace = {
    workspacePath: target.workspacePath, workspaceIdentity: target.workspaceIdentity,
    remoteSessionId: target.remoteSessionId, workspaceKey: resolveWorkspaceKey(target),
  };
  assert.deepEqual(h.targets, [workspace]);
  assert.deepEqual(h.requests, [{ method: "storage/getSessionPin", params: { sessionId: "cold", workspace } }]);

  h.reply.value = { pinned: true, revision: 1 };
  assert.deepEqual(await h.service.setSessionPin({ ...target, pinned: true, expectedRevision: 0 }), h.reply.value);
  assert.equal(h.targets.length, 1, "same target reuses its client");
  assert.deepEqual(h.requests[1], {
    method: "storage/setSessionPin", params: { sessionId: "cold", workspace, pinned: true, expectedRevision: 0 },
  });
  await h.service.getSessionPin({ ...target, workspaceIdentity: "remote-fixture-b", remoteSessionId: "host-b" });
  await h.service.getSessionPin({ workspacePath: h.dir, sessionId: "local" });
  assert.deepEqual(h.targets.map(resolveWorkspaceKey), ["remote-fixture-a", "remote-fixture-b", h.dir]);
});

test("pin validates request before obtaining a client and validates every response", async t => {
  const h = await fixture(t);
  const target = { sessionId: "cold", workspacePath: h.dir };
  const invalidTargets = [
    { ...target, sessionId: " " }, { ...target, workspacePath: "" },
    { ...target, workspaceIdentity: "" }, { ...target, remoteSessionId: 12 },
  ];
  for (const input of invalidTargets) {
    await assert.rejects(h.service.getSessionPin(input as ZCodeAgentSessionTarget));
  }
  for (const patch of [
    { pinned: "false" }, { expectedRevision: -1 }, { expectedRevision: 0.5 },
    { expectedRevision: Number.MAX_SAFE_INTEGER + 1 }, { importLegacy: "true" },
    { importLegacy: false }, { importLegacy: true, pinned: false },
    { importLegacy: true, expectedRevision: 1 },
  ]) {
    await assert.rejects(h.service.setSessionPin({
      ...target, pinned: true, expectedRevision: 0, ...patch,
    } as ZCodeAgentSetSessionPinParams));
  }
  assert.equal(h.targets.length, 0, "invalid input cannot start a target runtime");
  assert.equal(h.requests.length, 0);
  for (const result of [
    { pinned: "false", revision: 1 }, { pinned: null, revision: 1 }, { pinned: true, revision: -1 },
    { pinned: false, revision: 0.5 }, { pinned: false, revision: 0, unexpected: true }, {},
  ]) {
    h.reply.value = result;
    await assert.rejects(h.service.getSessionPin(target));
    await assert.rejects(h.service.setSessionPin({ ...target, pinned: true, expectedRevision: 0 }));
  }
});

test("COLD legacy positive import returns canonical negative unchanged, stale CAS propagates once", async t => {
  const h = await fixture(t);
  const target = { sessionId: "cold", workspacePath: h.dir };
  h.reply.value = { pinned: false, revision: 4 };
  assert.deepEqual(await h.service.setSessionPin({
    ...target, pinned: true, expectedRevision: 0, importLegacy: true,
  }), { pinned: false, revision: 4 });
  assert.equal((h.requests[0].params as { importLegacy?: true }).importLegacy, true);
  h.reply.error = "session_pin_revision_conflict";
  await assert.rejects(h.service.setSessionPin({ ...target, pinned: true, expectedRevision: 0 }),
    /session_pin_revision_conflict/);
  assert.equal(h.requests.length, 2, "no retry may overwrite newer canonical state");
});
