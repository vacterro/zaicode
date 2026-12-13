import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { checkSessionCleanupEligibility, deleteSingleSession } from "../src/storage/session-store/repositories/storage-retention.js";
import { setSessionPin } from "../src/storage/session-store/repositories/storage-pins.js";

async function fixture(t: TestContext, freshIdentity?: true) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-pin-transactions-"));
  const path = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath: path });
  // T-748: opt in explicitly — automatic deletion no longer relies on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000;");
  const connections: Array<{ close(): void }> = [];
  t.after(() => {
    for (const connection of connections) connection.close();
    db.close(); store.close(); rmSync(root, { recursive: true, force: true });
  });
  const old = Date.now() - 86_400_000;
  const input = {
    id: "session" as never, projectID: "fixture" as never, slug: "session",
    title: "session", directory: root, version: "1", time: { created: old, updated: old },
  };
  await store.createSession({ ...input, freshIdentity });
  const target = { sessionId: "session", workspace: { workspacePath: root, workspaceKey: root } };
  return { root, path, store, db, input, target, connections };
}

test("only trusted fresh insertion initializes a negative pin; legacy upserts remain unknown", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.store.getSessionPin(f.target), { pinned: null, revision: 0 });
  await f.store.createSession({ ...f.input, freshIdentity: true });
  assert.deepEqual(await f.store.getSessionPin(f.target), { pinned: null, revision: 0 });
  await f.store.createSession({ ...f.input, id: "fresh" as never, freshIdentity: true });
  assert.deepEqual(await f.store.getSessionPin({ ...f.target, sessionId: "fresh" }), { pinned: false, revision: 0 });
});

test("fresh row and negative pin commit atomically; pin write failure rolls back both", async (t) => {
  const f = await fixture(t);
  f.db.exec(`CREATE TRIGGER reject_pin BEFORE INSERT ON session_entry WHEN NEW.type = 'storage/pin'
    BEGIN SELECT RAISE(ABORT, 'pin_write_fixture'); END;`);
  await assert.rejects(f.store.createSession({ ...f.input, id: "failed" as never, freshIdentity: true }), /pin_write_fixture/);
  assert.equal(await f.store.getSession("failed" as never), null);
  assert.equal(f.db.prepare("SELECT 1 FROM session_entry WHERE session_id='failed'").get(), undefined);
  f.db.exec("DROP TRIGGER reject_pin;");
  await f.store.createSession({ ...f.input, id: "failed" as never, freshIdentity: true });
  assert.deepEqual(await f.store.getSessionPin({ ...f.target, sessionId: "failed" }), { pinned: false, revision: 0 });
});

test("pin CAS is durable across connections; stale writes cannot erase newer protection", async (t) => {
  const f = await fixture(t, true);
  const other = new SqliteSessionStore({ dbPath: f.path });
  f.connections.push(other);
  assert.deepEqual(await f.store.setSessionPin({ ...f.target, pinned: true, expectedRevision: 0 }), { pinned: true, revision: 1 });
  assert.deepEqual(await other.getSessionPin(f.target), { pinned: true, revision: 1 });
  await assert.rejects(other.setSessionPin({ ...f.target, pinned: false, expectedRevision: 0 }), /session_pin_revision_conflict/);
  assert.equal((await f.store.runCleanupPass()).deletedSessions, 0);
  assert.deepEqual(await other.setSessionPin({ ...f.target, pinned: false, expectedRevision: 1 }), { pinned: false, revision: 2 });
  assert.equal((await f.store.runCleanupPass()).deletedSessions, 1);
  await assert.rejects(f.store.setSessionPin({ ...f.target, pinned: true, expectedRevision: 2 }), /session_pin_not_found/);
});

test("legacy positive import is idempotent and cannot resurrect an explicitly removed pin", async (t) => {
  const f = await fixture(t);
  const imported = { ...f.target, pinned: true, expectedRevision: 0, importLegacy: true as const };
  assert.deepEqual(await f.store.setSessionPin(imported), { pinned: true, revision: 1 });
  assert.deepEqual(await f.store.setSessionPin(imported), { pinned: true, revision: 1 });
  await f.store.setSessionPin({ ...f.target, pinned: false, expectedRevision: 1 });
  assert.deepEqual(await f.store.setSessionPin(imported), { pinned: false, revision: 2 });
  await assert.rejects(f.store.setSessionPin({ ...imported, pinned: false }), /Legacy import can only initialize positive protection/);
});

test("cold pin reads and writes enforce exact workspace ownership and validate revisions", async (t) => {
  const f = await fixture(t, true);
  const wrong = { ...f.target, workspace: { ...f.target.workspace, workspacePath: `${f.root}-other` } };
  await assert.rejects(f.store.getSessionPin(wrong), /session_pin_workspace_mismatch/);
  await assert.rejects(f.store.setSessionPin({ ...wrong, pinned: true, expectedRevision: 0 }), /session_pin_workspace_mismatch/);
  for (const expectedRevision of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(f.store.setSessionPin({ ...f.target, pinned: true, expectedRevision }));
  }
  f.db.prepare("UPDATE session SET workspace_id='remote:fixture'").run();
  await assert.rejects(f.store.getSessionPin(f.target), /session_pin_workspace_mismatch/);
  const remote = { ...f.target, workspace: { ...f.target.workspace, workspaceIdentity: "remote:fixture", workspacePath: "/remote/path" } };
  assert.deepEqual(await f.store.getSessionPin(remote), { pinned: false, revision: 0 });
});

test("revision overflow and failed pin persistence leave the last committed fact intact", async (t) => {
  const f = await fixture(t, true);
  f.db.exec(`CREATE TRIGGER reject_pin_update BEFORE UPDATE ON session_entry WHEN NEW.type = 'storage/pin'
    BEGIN SELECT RAISE(ABORT, 'pin_update_fixture'); END;`);
  await assert.rejects(f.store.setSessionPin({ ...f.target, pinned: true, expectedRevision: 0 }), /pin_update_fixture/);
  assert.deepEqual(await f.store.getSessionPin(f.target), { pinned: false, revision: 0 });
  f.db.exec("DROP TRIGGER reject_pin_update;");
  const maximum = { pinned: true, revision: Number.MAX_SAFE_INTEGER };
  f.db.prepare("UPDATE session_entry SET data=? WHERE id='storage_pin:session'").run(JSON.stringify(maximum));
  await assert.rejects(f.store.setSessionPin({ ...f.target, pinned: false, expectedRevision: maximum.revision }));
  assert.deepEqual(await f.store.getSessionPin(f.target), maximum);
  assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("duplicate and foreign-owned pin facts fail closed instead of choosing a convenient value", async (t) => {
  const f = await fixture(t, true);
  f.db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
    VALUES('duplicate','session','storage/pin',0,0,'{"pinned":false,"revision":0}')`).run();
  await assert.rejects(f.store.getSessionPin(f.target), /session_pin_invalid_owner/);
  assert.equal((await f.store.runCleanupPass()).deletedSessions, 0);
  f.db.prepare("DELETE FROM session_entry WHERE id='duplicate'").run();
  f.db.prepare("UPDATE session_entry SET type='other' WHERE id='storage_pin:session'").run();
  await assert.rejects(f.store.setSessionPin({ ...f.target, pinned: false, expectedRevision: 0 }), /session_pin_invalid_owner/);
  assert.ok(await f.store.getSession("session" as never));
});

test("delete rechecks canonical pin after a successful read-only eligibility check", async (t) => {
  const f = await fixture(t, true);
  assert.equal(checkSessionCleanupEligibility(f.db, "session", Date.now()).eligible, true);
  const writer = new DatabaseSync(f.path);
  f.connections.push(writer);
  let injected = false;
  const exec = f.db.exec.bind(f.db);
  t.mock.method(f.db, "exec", (sql: string) => {
    if (sql === "BEGIN IMMEDIATE;" && !injected) {
      injected = true;
      setSessionPin(writer, { ...f.target, pinned: true, expectedRevision: 0 });
    }
    return exec(sql);
  });
  assert.equal(deleteSingleSession(f.db, "session"), false);
  assert.equal(injected, true);
  assert.ok(await f.store.getSession("session" as never));
  assert.deepEqual(await f.store.getSessionPin(f.target), { pinned: true, revision: 1 });
});

function competingWriter(path: string, target: unknown): Promise<string> {
  const module = new URL("../src/storage/session-store/repositories/storage-pins.ts", import.meta.url).href;
  const script = `import {DatabaseSync} from 'node:sqlite'; import {setSessionPin} from ${JSON.stringify(module)};
    const db=new DatabaseSync(${JSON.stringify(path)}); db.exec('PRAGMA busy_timeout=5000');
    try { setSessionPin(db, {...${JSON.stringify(target)}, pinned:true, expectedRevision:0}); console.log('committed'); }
    catch(error) { if(error.message!=='session_pin_revision_conflict') throw error; console.log('conflict'); }
    finally { db.close(); }`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", error = "";
    child.stdout.on("data", value => { out += value; });
    child.stderr.on("data", value => { error += value; });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(out.trim()) : reject(new Error(error || `writer exit ${code}`)));
  });
}

test("separate processes competing for one revision commit exactly one pin update", async (t) => {
  const f = await fixture(t, true);
  const outcomes = await Promise.all([competingWriter(f.path, f.target), competingWriter(f.path, f.target)]);
  assert.deepEqual(outcomes.sort(), ["committed", "conflict"]);
  assert.deepEqual(await f.store.getSessionPin(f.target), { pinned: true, revision: 1 });
});
