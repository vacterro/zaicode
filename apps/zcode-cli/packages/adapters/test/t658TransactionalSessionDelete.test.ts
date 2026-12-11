import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

/**
 * T-658 / SAIHANDOFF MODE 2 §14: an explicit deletion resolves pending inputs
 * and the goal INSIDE the storage transaction. A refusal or a storage failure
 * must leave the session exactly as it was, never partially destroyed.
 */

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "zcode-t658-delete-"));
  const path = join(root, "db.sqlite");
  const store = new SqliteSessionStore({ dbPath: path });
  const db = new DatabaseSync(path);
  const observations: Array<{ close(): void }> = [];
  t.after(() => {
    for (const connection of observations) connection.close();
    db.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, path, store, db, observations };
}

async function seed(
  store: SqliteSessionStore,
  db: DatabaseSync,
  root: string,
  sessionID: string,
): Promise<void> {
  const old = Date.now() - 86_400_000;
  await store.createSession({
    id: sessionID as never,
    projectID: "fixture" as never,
    slug: sessionID,
    title: sessionID,
    directory: root,
    version: "1",
    time: { created: old, updated: old },
    freshIdentity: true,
  } as never);
  await store.saveSessionInput?.({
    id: `${sessionID}-input`,
    sessionID: sessionID as never,
    kind: "user",
    delivery: "queue",
    payload: { text: "pending work" },
  });
  await store.setTarget({
    sessionID: sessionID as never,
    objective: "implement the pending work",
    status: "active",
  });
  // Target/input writes must not move the retention boundary for this fixture.
  db.prepare("UPDATE session SET time_updated = ? WHERE id = ?").run(old, sessionID);
}

async function snapshot(store: SqliteSessionStore, sessionID: string) {
  return {
    session: await store.getSession(sessionID as never),
    inputs: (await store.listSessionInputs?.({ sessionID: sessionID as never })) ?? [],
    target: await store.readTarget({ sessionID: sessionID as never }),
  };
}

test("a refused explicit delete rolls the pending-work cleanup back", async (t) => {
  const f = await fixture(t);
  await seed(f.store, f.db, f.root, "session-pinned");
  const target = {
    sessionId: "session-pinned",
    workspace: { workspacePath: f.root, workspaceKey: f.root },
  };
  await f.store.setSessionPin?.({ ...target, pinned: true, expectedRevision: 0 } as never);

  const before = await snapshot(f.store, "session-pinned");
  assert.ok(before.session);
  assert.equal(before.inputs.length, 1);
  assert.equal(before.inputs[0]?.status, "admitted");
  assert.ok(before.target);

  assert.equal(
    await f.store.deleteSession("session-pinned" as never, { resolvePendingWork: true }),
    false,
  );
  const after = await snapshot(f.store, "session-pinned");
  assert.ok(after.session, "a refused delete keeps the session");
  assert.equal(after.inputs.length, 1, "the admitted input is restored");
  assert.equal(after.inputs[0]?.status, "admitted");
  assert.ok(after.target, "the goal is restored");
  assert.equal(after.target?.status, "active");

  await f.store.setSessionPin?.({ ...target, pinned: false, expectedRevision: 1 } as never);
  assert.equal(
    await f.store.deleteSession("session-pinned" as never, { resolvePendingWork: true }),
    true,
  );
  const deleted = await snapshot(f.store, "session-pinned");
  assert.equal(deleted.session, null);
  assert.equal(deleted.inputs.length, 0);
  assert.equal(deleted.target, null);
});

test("a storage failure after the cleanup rolls everything back", async (t) => {
  const f = await fixture(t);
  await seed(f.store, f.db, f.root, "session-trigger");
  f.db.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON session WHEN OLD.id = 'session-trigger'
    BEGIN SELECT RAISE(ABORT, 'delete_fixture'); END;`);

  await assert.rejects(
    f.store.deleteSession("session-trigger" as never, { resolvePendingWork: true }),
    /delete_fixture/,
  );
  const after = await snapshot(f.store, "session-trigger");
  assert.ok(after.session, "the session survives the failed delete");
  assert.equal(after.inputs.length, 1);
  assert.equal(after.inputs[0]?.status, "admitted");
  assert.ok(after.target);
});

test("without the explicit flag a queued session is refused and left intact", async (t) => {
  const f = await fixture(t);
  await seed(f.store, f.db, f.root, "session-queued");
  assert.equal(await f.store.deleteSession("session-queued" as never), false);
  const after = await snapshot(f.store, "session-queued");
  assert.ok(after.session);
  assert.equal(after.inputs.length, 1);
  assert.equal(after.inputs[0]?.status, "admitted");
  assert.ok(after.target);

  assert.equal(
    await f.store.deleteSession("session-queued" as never, { resolvePendingWork: true }),
    true,
  );
  const deleted = await snapshot(f.store, "session-queued");
  assert.equal(deleted.session, null);
});
