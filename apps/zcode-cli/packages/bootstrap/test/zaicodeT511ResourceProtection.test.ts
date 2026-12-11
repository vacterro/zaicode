import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "@zcode/adapters/storage";
import { ProtocolRuntimeResources } from "../src/zcode-protocol/runtime-resources.js";
import type { ZCodeApp } from "../src/app/types.js";

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-lifetime-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  const old = Date.now() - 86_400_000;
  for (const id of ["first", "second"]) await store.createSession({
    id: id as never, projectID: "project" as never, slug: id, title: id,
    directory: root, version: "1", time: { created: old, updated: old },
  });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return store;
}

function app(sessionId: string, close: () => Promise<void> = async () => {}) {
  return { sessionId, close, runtime: { beginShutdown() {}, stopActiveForegroundExecution() {} } } as unknown as ZCodeApp;
}

test("storage protection is reference counted and independent of explicit activity publication", async (t) => {
  const store = await fixture(t);
  store.publishActiveSessions(["second"]);
  const first = store.protectSessions(["first"]);
  const overlap = store.protectSessions(["first"]);
  first(); first();
  assert.equal((await store.runCleanupPass()).deletedSessions, 0);
  overlap();
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
  assert.ok(await store.getSession("second" as never));
  store.publishActiveSessions([]);
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
});

test("factory preflight and asynchronous close both retain durable protection", async (t) => {
  const store = await fixture(t);
  const created = Promise.withResolvers<ZCodeApp>();
  const closed = Promise.withResolvers<void>();
  const owner = new ProtocolRuntimeResources(async () => created.promise, store);
  const creation = owner.create({ sessionId: "first" as never } as never);
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
  assert.ok(await store.getSession("first" as never));
  created.resolve(app("first", () => closed.promise));
  const resource = await creation;
  const closing = resource.close!();
  await setImmediate();
  assert.equal((await store.runCleanupPass()).deletedSessions, 0);
  closed.resolve(); await closing;
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
  await owner.close();
});

test("shutdown waits for an in-flight app factory and its resource close", async (t) => {
  const store = await fixture(t);
  const created = Promise.withResolvers<ZCodeApp>();
  const closed = Promise.withResolvers<void>();
  const owner = new ProtocolRuntimeResources(async () => created.promise, store);
  const creation = owner.create({ sessionId: "first" as never } as never);
  const rejected = assert.rejects(creation, /runtime is stopping/);
  let settled = false;
  const closing = owner.close().then(() => { settled = true; });
  await setImmediate();
  assert.equal(settled, false);
  created.resolve(app("first", () => closed.promise));
  await setImmediate();
  assert.equal(settled, false);
  assert.ok(await store.getSession("first" as never));
  closed.resolve(); await rejected; await closing;
  assert.equal((await store.runCleanupPass()).deletedSessions, 2);
});

test("failed close preserves protection and a retry releases it only after settlement", async (t) => {
  const store = await fixture(t);
  let fail = true;
  const owner = new ProtocolRuntimeResources(async () => app("first", async () => {
    if (fail) throw new Error("close fixture failed");
  }), store);
  const resource = await owner.create({ sessionId: "first" as never } as never);
  await assert.rejects(resource.close!(), /close fixture failed/);
  await store.runCleanupPass();
  assert.ok(await store.getSession("first" as never));
  fail = false; await resource.close!();
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
  await owner.close();
});

test("failed durable release retains protection without repeating a settled app close", async (t) => {
  const store = await fixture(t);
  let closes = 0;
  const owner = new ProtocolRuntimeResources(async () => app("first", async () => { closes++; }), store);
  const resource = await owner.create({ sessionId: "first" as never } as never);
  const db = (store as unknown as { db: DatabaseSync }).db;
  const prepare = db.prepare.bind(db);
  const fault = t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("INSERT INTO local_setting")) throw new Error("release write fixture failed");
    return prepare(sql);
  });
  await assert.rejects(resource.close!(), /release write fixture failed/);
  fault.mock.restore();
  assert.equal(closes, 1);
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
  assert.ok(await store.getSession("first" as never));
  await resource.close!();
  assert.equal(closes, 1);
  assert.equal((await store.runCleanupPass()).deletedSessions, 1);
  await owner.close();
});

test("factory failure releases its protection without starting a runtime", async (t) => {
  const store = await fixture(t);
  const owner = new ProtocolRuntimeResources(async () => { throw new Error("factory fixture failed"); }, store);
  await assert.rejects(owner.create({ sessionId: "first" as never } as never), /factory fixture failed/);
  assert.equal((await store.runCleanupPass()).deletedSessions, 2);
  await owner.close();
});

test("maintenance admission blocks the factory before any resource can be created", async (t) => {
  const store = await fixture(t);
  let called = false;
  const owner = new ProtocolRuntimeResources(async () => { called = true; return app("first"); }, store);
  assert.equal(store.acquireCoordinatorLease("fixture-maintenance"), true);
  await assert.rejects(owner.create({ sessionId: "first" as never } as never), /coordinator_lease_held/);
  assert.equal(called, false);
  store.releaseCoordinatorLease("fixture-maintenance");
  await owner.close();
});
