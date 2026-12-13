import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import * as retention from "../src/storage/session-store/repositories/storage-retention.js";

if (process.env.T511_PROCESS_FIXTURE) {
  const dbPath = process.env.T511_PROCESS_FIXTURE;
  const store = new SqliteSessionStore({ dbPath, startupLockTimeoutMs: 2000 });
  const db = (store as unknown as { db: DatabaseSync }).db;
  const send = (message: unknown) => process.send?.(message);
  const hold = (gate: string) => {
    const row = db.prepare("SELECT value FROM local_setting WHERE namespace='storage' AND key='coordinator_lease'").get() as { value: string };
    send({ event: "held", lease: JSON.parse(row.value), pid: process.pid });
    const deadline = Date.now() + 15_000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(gate)) {
      if (Date.now() > deadline) throw new Error("fixture maintenance gate timed out");
      Atomics.wait(sleeper, 0, 0, 10);
    }
  };
  process.on("message", async (message: any) => {
    const { id, operation, args = {} } = message;
    try {
      let result: unknown;
      switch (operation) {
        case "lease": result = retention.acquireCoordinatorLease(db, args.owner ?? "fixture", args.ttl); break;
        case "release": retention.releaseCoordinatorLease(db, args.lease); result = true; break;
        case "renew": result = retention.renewCoordinatorLease(db, args.lease, args.ttl); break;
        case "publish": retention.publishProcessActivity(db, "fixture-process", args.ids, args.ttl); result = true; break;
        case "cleanup": result = await store.runCleanupPass(args); break;
        case "optimize": result = await store.optimizeDatabase(); break;
        case "staleDelete": result = retention.deleteSingleSession(db, "old_0", { lease: args.lease }); break;
        case "holdCleanup": {
          const prepare = db.prepare.bind(db);
          let held = false;
          db.prepare = ((sql: string) => {
            if (!held && /SELECT id, time_updated FROM session WHERE time_updated <=/.test(sql)) {
              held = true;
              hold(args.gate);
            }
            return prepare(sql);
          }) as typeof db.prepare;
          try { result = await store.runCleanupPass(args); }
          finally { db.prepare = prepare; }
          break;
        }
        case "holdOptimize": {
          const exec = db.exec.bind(db);
          db.exec = (sql: string) => { if (sql === "VACUUM;") hold(args.gate); return exec(sql); };
          try { result = await store.optimizeDatabase(); }
          finally { db.exec = exec; }
          break;
        }
        case "shutdown":
          store.close();
          process.send?.({ id, result: true }, () => process.exit(0));
          return;
        default: throw new Error(`Unknown fixture operation: ${operation}`);
      }
      send({ id, result });
    } catch (error) { send({ id, error: error instanceof Error ? error.message : String(error) }); }
  });
  send({ event: "ready", pid: process.pid });
} else {
  async function child(dbPath: string) {
    const env = { ...process.env, T511_PROCESS_FIXTURE: dbPath };
    delete env.NODE_TEST_CONTEXT;
    const processChild: ChildProcess = fork(fileURLToPath(import.meta.url), [], {
      windowsHide: true,
      execArgv: ["--import", "tsx"], env, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stderr = "";
    processChild.stderr?.on("data", data => { stderr += data; });
    const exit = new Promise<void>((resolve) => processChild.once("exit", () => resolve()));
    const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
    const events = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
    let nextId = 0;
    processChild.on("message", (message: any) => {
      const waiter = message.event ? events.get(message.event) : pending.get(message.id);
      if (!waiter) return;
      if (message.event) events.delete(message.event); else pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error));
      else waiter.resolve(message.event ? message : message.result);
    });
    processChild.once("exit", code => {
      for (const waiter of [...pending.values(), ...events.values()]) waiter.reject(new Error(`fixture exited ${code}: ${stderr}`));
      pending.clear(); events.clear();
    });
    const wait = (register: (waiter: { resolve(value: any): void; reject(error: Error): void }) => void) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fixture response timed out: ${stderr}`)), 20_000);
        register({ resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
      });
    const event = (name: string) => wait(waiter => { events.set(name, waiter); });
    const request = (operation: string, args?: unknown) => wait(waiter => {
      const id = ++nextId;
      pending.set(id, waiter);
      processChild.send?.({ id, operation, args });
    });
    const ready = await event("ready");
    return {
      pid: ready.pid as number, request, event, exit,
      async kill() {
        if (processChild.exitCode === null && processChild.signalCode === null) processChild.kill("SIGKILL");
        await exit;
      },
    };
  }

  async function cleanupAll(instance: Awaited<ReturnType<typeof child>>, options?: unknown): Promise<number> {
    // A pass is time-boxed (MAX_SCAN_DURATION_MS), so under load one pass can
    // stop between rows. The production coordinator drains passes the same way;
    // the fixture must assert the same semantics instead of one lucky pass.
    let total = 0;
    for (let pass = 0; pass < 60; pass += 1) {
      const result = await instance.request("cleanup", options);
      total += result.deletedSessions;
      if (result.deletedSessions === 0) break;
    }
    return total;
  }

  async function fixture(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "zcode-t511-process-"));
    const dbPath = join(root, "db.sqlite");
    const store = new SqliteSessionStore({ dbPath });
    // T-748: opt in explicitly — automatic deletion no longer relies on a default.
    await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
    const db = new DatabaseSync(dbPath);
    const old = Date.now() - 86_400_000;
    for (let i = 0; i < 12; i++) {
      await store.createSession({
        id: `old_${i}` as never, projectID: "fixture" as never, slug: `old_${i}`, title: "old",
        directory: root, version: "1", time: { created: old, updated: old },
      });
      // Ownership/activity fences must protect otherwise known-unpinned history.
      await store.setSessionPin({ sessionId: `old_${i}`, workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
    }
    const children: Awaited<ReturnType<typeof child>>[] = [];
    t.after(async () => {
      await Promise.all(children.map(instance => instance.kill()));
      db.close(); store.close(); rmSync(root, { recursive: true, force: true });
    });
    const spawn = async () => { const instance = await child(dbPath); children.push(instance); return instance; };
    const first = await spawn();
    const second = await spawn();
    assert.notEqual(first.pid, second.pid);
    assert.notEqual(first.pid, process.pid);
    t.diagnostic(`independent fixture PIDs ${first.pid}, ${second.pid}; controller ${process.pid}`);
    return { root, dbPath, store, db, first, second, spawn };
  }

  for (const operation of ["holdCleanup", "holdOptimize"]) {
    test(`production ${operation} fences the other process until terminal maintenance release`, { timeout: 40_000 }, async (t) => {
      const f = await fixture(t);
      const gate = join(f.root, "release");
      const held = f.first.event("held");
      const pending = f.first.request(operation, { gate });
      pending.catch(() => {});
      const owner = await held;
      assert.equal(owner.lease.pid, f.first.pid);
      assert.equal((await f.second.request("cleanup", { forceAllEligible: true })).status, "skipped_active_work");
      await assert.rejects(f.second.request("optimize"), /coordinator_lease_held/);
      await assert.rejects(f.second.request("publish", { ids: ["old_0"] }), /coordinator_lease_held/);
      assert.equal((f.db.prepare("SELECT count(*) AS n FROM session").get() as any).n, 12);
      writeFileSync(gate, "release");
      const completed = await pending;
      if (operation === "holdCleanup") {
        // The held pass resumes time-boxed; drain any remainder through the
        // same lease-fenced protocol so the total deleted is still 12.
        assert.equal(completed.deletedSessions + await cleanupAll(f.first), 12);
      } else assert.equal(completed.vacuumed, true);
      assert.equal(f.db.prepare("SELECT 1 FROM local_setting WHERE namespace='storage' AND key='coordinator_lease'").get(), undefined);
      assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
    });
  }

  test("expired live owner stays fenced; a crashed expired owner is replaced; stale tokens cannot delete", { timeout: 40_000 }, async (t) => {
    const f = await fixture(t);
    const old = await f.first.request("lease", { ttl: 60 });
    await delay(Math.max(0, old.expiresAt - Date.now() + 15));
    assert.equal(await f.second.request("lease"), null);
    assert.equal(await f.first.request("renew", { lease: old, ttl: 60 }), false);
    await assert.rejects(f.first.request("staleDelete", { lease: old }), /coordinator_lease_held/);
    await f.first.kill();
    const next = await f.second.request("lease", { owner: "successor" });
    assert.ok(next);
    assert.notEqual(next.token, old.token);
    assert.equal(next.pid, f.second.pid);
    await f.second.request("release", { lease: old });
    assert.equal(await f.second.request("renew", { lease: old }), false);
    await assert.rejects(f.second.request("staleDelete", { lease: old }), /coordinator_lease_held/);
    assert.equal((await f.store.runCleanupPass()).status, "skipped_active_work");
    await f.second.request("release", { lease: next });
    assert.equal(await cleanupAll(f.second), 12);
  });

  test("activity published by another live process protects after heartbeat expiry and releases after crash", { timeout: 40_000 }, async (t) => {
    const f = await fixture(t);
    await f.first.request("publish", { ids: ["old_0"], ttl: 30 });
    await delay(45);
    assert.equal((await f.second.request("optimize")).reason, "active_work");
    assert.equal(await cleanupAll(f.second), 11);
    assert.ok(await f.store.getSession("old_0" as never));
    await f.first.kill();
    assert.equal(await cleanupAll(f.second), 1);
    const restarted = await f.spawn();
    assert.equal(await cleanupAll(restarted), 0);
    assert.equal((await restarted.request("optimize")).vacuumed, true);
  });

  test("manual and background process requests are idempotent across clean restart", { timeout: 40_000 }, async (t) => {
    const f = await fixture(t);
    const results = await Promise.all([
      f.first.request("cleanup", { forceAllEligible: true }), f.second.request("cleanup"),
    ]);
    // A pass is time-boxed; the two concurrent passes still have to delete every
    // eligible session in total, however many bounded passes that takes.
    const drained = await cleanupAll(f.first);
    assert.equal(results.reduce((count, result) => count + result.deletedSessions, 0) + drained, 12);
    assert.ok(results.every(result => ["completed", "skipped_active_work"].includes(result.status)));
    await f.first.request("shutdown");
    await f.first.exit;
    const restarted = await f.spawn();
    assert.equal(await cleanupAll(restarted), 0);
    assert.equal((f.db.prepare("PRAGMA integrity_check").get() as any).integrity_check, "ok");
  });
}
