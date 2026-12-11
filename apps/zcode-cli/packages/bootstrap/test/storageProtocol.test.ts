import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import {
  DEFAULT_STORAGE_RETENTION_CONFIG,
  zcodeProtocolMethods,
} from "@zcode/shared";
import { conversationTopic, V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { collectResidencySessionIds } from "../src/zcode-protocol/session-residency.js";
import {
  dispatchStorageRequest,
  releaseStorageProtection,
} from "../src/zcode-protocol/storage-protocol.js";

const noApp = () => { throw new Error("unexpected runtime activation"); };

test("server storage routes retain Never and reject invalid retention before writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-storage-protocol-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "fixture.sqlite") });
  await store.setStorageRetentionConfig({ retentionMinutes: 0 });
  const server = new ZCodeProtocolAgentServer({ sessionStore: store, createZCodeApp: noApp });
  try {
    await store.createSession({
      id: "history" as never, projectID: "project" as never, slug: "history",
      directory: root, title: "history", version: "1", time: { created: 1, updated: 1 },
    });
    const invalid = await server.handleMessage({
      id: "invalid", method: zcodeProtocolMethods.storageUpdateConfig,
      params: { retentionMinutes: -1 },
    });
    assert.ok(invalid && "error" in invalid);
    assert.equal(invalid.error.code, -32602);
    assert.equal((await store.getStorageRetentionConfig()).retentionMinutes, 0);
    const cleaned = await server.handleMessage({ id: "clean", method: zcodeProtocolMethods.storageCleanNow });
    assert.ok(cleaned && "result" in cleaned);
    assert.equal((cleaned.result as { deletedSessions: number }).deletedSessions, 0);
    assert.ok(await store.getSession("history" as never));
    const status = await server.handleMessage({ id: "status", method: zcodeProtocolMethods.storageStatus });
    assert.ok(status && "result" in status);
    assert.equal((status.result as { config: { retentionMinutes: number } }).config.retentionMinutes, 0);
  } finally {
    await server.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("request protection precedes residency and releases after it even on dispatch failure", async () => {
  const calls: string[] = [];
  const server = new ZCodeProtocolAgentServer({
    createZCodeApp: noApp,
    sessionStore: { protectSessions(ids: readonly string[]) {
      assert.deepEqual(ids, ["history"]);
      calls.push("protect");
      return () => { calls.push("release-storage"); };
    } } as never,
  });
  const context = (server as any).context;
  context.sessionResidentPool = {
    acquireOperation: async (ids: string[]) => {
      assert.deepEqual(ids, ["history"]);
      calls.push("residency");
      return () => { calls.push("release-residency"); };
    },
  };
  try {
    const response = await server.handleMessage({
      id: "unknown", method: "unknown-method" as never, params: { sessionId: "history" },
    });
    assert.ok(response && "error" in response);
    assert.equal(response.error.code, -32601);
    assert.deepEqual(calls, ["protect", "residency", "release-residency", "release-storage"]);
    calls.length = 0;
    await server.handleMessage({
      id: "delete", method: V4_METHODS.command,
      params: { commandId: "delete", clientId: "client", issuedAt: 1,
        sessionId: "history", type: "deleteSession", payload: {} },
    });
    assert.deepEqual(calls, ["residency", "release-residency"]);
  } finally { await server.shutdown(); }
});

test("configuration-only ports work without a maintenance coordinator", async () => {
  let written: unknown;
  const context = { deps: { sessionStore: {
    async setStorageRetentionConfig(config: unknown) {
      written = config;
      return { ...DEFAULT_STORAGE_RETENTION_CONFIG, retentionMinutes: 0 };
    },
  } } } as any;
  const result = await dispatchStorageRequest(context, undefined, {
    id: "config", method: zcodeProtocolMethods.storageUpdateConfig, params: { retentionMinutes: 0 },
  });
  assert.deepEqual(written, { retentionMinutes: 0 });
  assert.equal((result as { retentionMinutes: number }).retentionMinutes, 0);
  await assert.rejects(dispatchStorageRequest(context, undefined, {
    id: "clean", method: zcodeProtocolMethods.storageCleanNow,
  }), { code: -32603, message: "Storage coordinator not available" });
});

test("storage release failure preserves the diagnostic", () => {
  const warnings: unknown[] = [];
  releaseStorageProtection({ logger: { warn: (...args: unknown[]) => warnings.push(args) } } as any,
    () => { throw new Error("release fixture failed"); });
  assert.deepEqual(warnings, [["Storage session protection release failed", {
    error: "release fixture failed", event: "storage.protection.release_failed",
  }]]);
});

for (const verdict of ["stale", "reject"] as const) {
  test(`cold delete retains ${verdict} guard acknowledgements`, async () => {
    const inbox = new CommandInbox({
      getRevision: () => null, getLogEpoch: () => null,
      guard: () => ({ verdict, reasonCode: "guard.fixture", message: "fixture decision" }),
    });
    const result = await inbox.handle({
      commandId: "delete", clientId: "client", issuedAt: 1,
      sessionId: "history", type: "deleteSession", payload: {},
    });
    assert.equal(result.kind, "ack");
    assert.deepEqual(result.ack, {
      commandId: "delete", status: verdict === "stale" ? "stale" : "rejected",
      reasonCode: "guard.fixture", message: "fixture decision", revisionAtDecision: 0,
    });
  });
}

test("residency collection deduplicates session, topic and command identities", () => {
  for (const value of [null, undefined, 0, "history"]) assert.deepEqual(collectResidencySessionIds(value), []);
  assert.deepEqual(collectResidencySessionIds({
    sessionId: "first", topic: conversationTopic("second"),
    commands: [null, 0, { sessionId: "first" }, { sessionId: "third" }, { sessionId: "" }],
  }), ["first", "second", "third"]);
});
