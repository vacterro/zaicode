import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { checkSessionCleanupEligibility } from "../src/storage/session-store/repositories/storage-retention.js";

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t511-durable-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  // T-748: automatic deletion is opt-in; these cases exercise the retention
  // mechanism, so they opt in explicitly instead of relying on a default.
  await store.setStorageRetentionConfig({ autoCleanupEnabled: true, retentionMinutes: 30 });
  const db = new DatabaseSync(store.getDatabasePath());
  const old = Date.now() - 86_400_000;
  for (const id of ["protected", "idle"]) {
    await store.createSession({
      id: id as never, projectID: "fixture" as never, slug: id, title: id,
      directory: root, version: "1", time: { created: old, updated: old },
    });
    // Lifecycle predicates, not legacy-unknown pins, must decide fixture protection.
    await store.setSessionPin({ sessionId: id, workspace: { workspacePath: root, workspaceKey: root }, pinned: false, expectedRevision: 0 });
  }
  t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { db, store, old };
}

function goal(db: DatabaseSync, status: string, session = "protected") {
  db.prepare(`INSERT INTO session_target(session_id,target_id,objective,status,time_created,time_updated)
    VALUES(?, 'goal', 'fixture', ?, 0, 0)`).run(session, status);
}

function workflow(db: DatabaseSync, status: string, parent: string | null = "protected") {
  db.prepare(`INSERT INTO workflow_run(id,name,parent_session_id,cwd,script_hash,status,time_created,time_updated)
    VALUES('run','fixture',?,'fixture','hash',?,0,0)`).run(parent, status);
}

function dynamicWorkflow(db: DatabaseSync, status: string, failure: unknown, parent: string | null = "protected") {
  db.prepare(`INSERT INTO dwf_run(id,parent_session_id,caps_max_concurrency,status,failure_json,time_created,time_updated)
    VALUES('run',?,1,?,?,0,0)`).run(parent, status, failure === null ? null : JSON.stringify(failure));
}

for (const [kind, statuses, seed] of [
  ["goal", ["active", "paused", "budget_limited", "complete"], goal],
  ["workflow", ["pending", "running", "paused", "completed", "failed", "cancelled"], workflow],
] as const) {
  for (const status of statuses) test(`${kind} ${status} uses durable lifecycle rather than age`, async (t) => {
    const f = await fixture(t);
    seed(f.db, status);
    const active = ["active", "paused", "budget_limited", "pending", "running"].includes(status);
    assert.equal(checkSessionCleanupEligibility(f.db, "protected", Date.now()).eligible, !active);
    const optimized = await f.store.optimizeDatabase();
    assert.equal(optimized.vacuumed, !active);
    const result = await f.store.runCleanupPass();
    assert.equal(result.status, "completed");
    assert.equal(result.deletedSessions, active ? 1 : 2);
    assert.equal(Boolean(await f.store.getSession("protected" as never)), active);
    assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

for (const [status, failure, active] of [
  ["pending", null, true], ["running", null, true], ["cancelled", null, true],
  ["cancelled", { stopReason: "user" }, true], ["cancelled", { stopReason: "interrupted" }, true],
  ["cancelled", { stopReason: "superseded" }, false],
  ["failed", { code: "Interrupted" }, true], ["failed", { code: "Failure" }, false],
  ["completed", null, false],
] as const) {
  for (const actor of [false, true]) test(`dynamic workflow ${status}/${JSON.stringify(failure)} protects ${actor ? "actor" : "parent"} only when recoverable`, async (t) => {
    const f = await fixture(t);
    dynamicWorkflow(f.db, status, failure, actor ? null : "protected");
    if (actor) f.db.prepare(`INSERT INTO dwf_actor(run_id,site_id,ordinal,session_id,time_created,time_updated)
      VALUES('run','site',0,'protected',0,0)`).run();
    assert.equal(checkSessionCleanupEligibility(f.db, "protected", Date.now()).eligible, !active);
    assert.equal((await f.store.optimizeDatabase()).vacuumed, !active);
    assert.equal((await f.store.runCleanupPass()).deletedSessions, active ? 1 : 2);
    assert.equal(Boolean(await f.store.getSession("protected" as never)), active);
  });
}

for (const status of ["queued", "running", "completed", "lost", "cancelled"]) {
  test(`workflow activity ${status} protects its child with no session.parent_id`, async (t) => {
    const f = await fixture(t);
    workflow(f.db, "completed", null);
    f.db.prepare(`INSERT INTO workflow_activity(id,run_id,call_index,call_path,type,input_hash,status,child_session_id,time_created,time_updated)
      VALUES('activity','run',0,'0','task','hash',?,'protected',0,0)`).run(status);
    const active = ["queued", "running"].includes(status);
    assert.equal(checkSessionCleanupEligibility(f.db, "protected", Date.now()).eligible, !active);
    assert.equal((await f.store.runCleanupPass()).deletedSessions, active ? 1 : 2);
  });
}

for (const status of ["pending", "reserved", "attached", "discarded"]) {
  test(`shared context ${status} retains only pending consumption`, async (t) => {
    const f = await fixture(t);
    f.db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
      VALUES('context','protected','v4/shared_context_import',0,0,?)`).run(JSON.stringify({ status }));
    const pending = status === "pending" || status === "reserved";
    assert.equal(checkSessionCleanupEligibility(f.db, "protected", Date.now()).eligible, !pending);
    assert.equal((await f.store.runCleanupPass()).deletedSessions, pending ? 1 : 2);
  });
}

for (const edge of ["parent_id", "task_link", "workflow", "dynamic_workflow"]) {
  test(`${edge} preserves parent until an old child goal settles`, async (t) => {
    const f = await fixture(t);
    if (edge === "parent_id") f.db.prepare("UPDATE session SET parent_id='protected' WHERE id='idle'").run();
    if (edge === "task_link") f.db.prepare(`INSERT INTO session_task_link(id,parent_session_id,child_session_id,role,path,status,time_created,time_updated)
      VALUES('link','protected','idle','child','0','running',0,0)`).run();
    if (edge === "workflow") {
      workflow(f.db, "completed");
      f.db.prepare(`INSERT INTO workflow_activity(id,run_id,call_index,call_path,type,input_hash,status,child_session_id,time_created,time_updated)
        VALUES('activity','run',0,'0','task','hash','completed','idle',0,0)`).run();
    }
    if (edge === "dynamic_workflow") {
      dynamicWorkflow(f.db, "completed", null);
      f.db.prepare(`INSERT INTO dwf_actor(run_id,site_id,ordinal,session_id,time_created,time_updated)
        VALUES('run','site',0,'idle',0,0)`).run();
    }
    goal(f.db, "paused", "idle");
    assert.deepEqual(checkSessionCleanupEligibility(f.db, "protected", Date.now()), {
      eligible: false, reason: "child_session_active",
    });
    assert.equal((await f.store.runCleanupPass()).deletedSessions, 0);
    f.db.prepare("UPDATE session_target SET status='complete'").run();
    assert.equal((await f.store.runCleanupPass()).deletedSessions, 2,
      "stale task-link running text is not an authoritative work lifecycle");
    assert.deepEqual(f.db.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

test("descendant overflow fails closed; cycles terminate without losing a protected child", async (t) => {
  const f = await fixture(t);
  const insert = f.db.prepare(`INSERT INTO session(id,project_id,parent_id,slug,directory,title,version,time_created,time_updated)
    VALUES(?,'fixture','protected',?,'fixture','child','1',?,?)`);
  // Raw child fixtures need the same known-unpinned input as the supplied-ID parents.
  const pin = f.db.prepare(`INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data)
    VALUES(?,?,'storage/pin',0,0,'{"pinned":false,"revision":0}')`);
  f.db.exec("BEGIN");
  for (let i = 0; i < 501; i++) {
    insert.run(`child_${i}`, `child_${i}`, f.old, f.old);
    pin.run(`storage_pin:child_${i}`, `child_${i}`);
  }
  f.db.exec("COMMIT");
  assert.deepEqual(checkSessionCleanupEligibility(f.db, "protected", Date.now()), {
    eligible: false, reason: "eligibility_unknown_child_session_limit",
  });
  f.db.prepare("UPDATE session SET parent_id=NULL WHERE id LIKE 'child_%'").run();
  f.db.prepare("UPDATE session SET parent_id='idle' WHERE id='protected'").run();
  f.db.prepare("UPDATE session SET parent_id='protected' WHERE id='idle'").run();
  goal(f.db, "budget_limited", "idle");
  assert.equal(checkSessionCleanupEligibility(f.db, "protected", Date.now()).reason, "child_session_active");
  f.db.prepare("UPDATE session_target SET status='complete'").run();
  assert.equal(checkSessionCleanupEligibility(f.db, "protected", Date.now()).eligible, true);
});
