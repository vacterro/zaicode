import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

// Wave 1 P0: the durable compare-and-apply that closes the read-then-write window
// of the goal terminal fence. Before this, `setTarget` was an unconditional
// upsert, so a write that interleaved between the fence's read and the store's
// write resurrected a terminal generation under a fresh target id.
//
// These cases drive the real SQLite store, because the defect was the missing
// row condition itself, not a decision made above it.

const SESSION = "sess_goal_cas" as any;

function store(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-goal-cas-"));
  const sessionStore = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  sessionStore.createSession({
    id: SESSION,
    projectID: "proj_goal_cas" as any,
    slug: "cas",
    directory: root,
    title: "cas",
    version: "test",
  });
  return { store: sessionStore, root };
}

async function withStore(run: (s: SqliteSessionStore) => Promise<void>): Promise<void> {
  const { store: s, root } = store();
  try {
    await run(s);
  } finally {
    s.close?.();
    rmSync(root, { recursive: true, force: true });
  }
}

test("setTarget with a living expectation writes the next generation", async () => {
  await withStore(async (s) => {
    const first = await s.createTarget({ objective: "first", sessionID: SESSION });
    assert.ok(first);

    const written = await s.setTarget({
      objective: "second",
      sessionID: SESSION,
      status: "active",
      expectedTargetID: first!.targetID,
    });
    assert.notEqual(written.targetID, first!.targetID, "a living expectation still mints a new generation");
    assert.equal(written.objective, "second");
    assert.equal(written.status, "active");
    assert.equal(await s.readTarget({ sessionID: SESSION }).then((t) => t?.targetID), written.targetID);
  });
});

test("setTarget refuses the real same-generation active-to-complete race", async () => {
  await withStore(async (s) => {
    const observed = await s.createTarget({ objective: "first", sessionID: SESSION });
    assert.ok(observed);
    const terminal = await s.updateTargetStatus({ sessionID: SESSION, status: "complete" });
    assert.equal(terminal?.targetID, observed!.targetID);
    assert.equal(terminal?.status, "complete");
    const before = await s.readTarget({ sessionID: SESSION });

    const refused = await s.setTarget({
      objective: "second",
      sessionID: SESSION,
      status: "active",
      expectedTargetID: observed!.targetID,
      expectedTargetStatus: observed!.status,
      expectedTargetUpdatedAt: observed!.time.updated,
    });

    assert.deepEqual(refused, before);
    assert.deepEqual(await s.readTarget({ sessionID: SESSION }), before);
  });
});

test("updateTargetStatus refuses the same-generation paused-to-complete race", async () => {
  await withStore(async (s) => {
    const created = await s.createTarget({ objective: "first", sessionID: SESSION });
    assert.ok(created);
    const paused = await s.updateTargetStatus({ sessionID: SESSION, status: "paused" });
    assert.equal(paused?.status, "paused");
    const terminal = await s.updateTargetStatus({ sessionID: SESSION, status: "complete" });
    assert.equal(terminal?.status, "complete");
    const before = await s.readTarget({ sessionID: SESSION });

    const refused = await s.updateTargetStatus({
      sessionID: SESSION,
      status: "active",
      expectedTargetID: paused!.targetID,
      expectedTargetStatus: paused!.status,
      expectedTargetUpdatedAt: paused!.time.updated,
    });

    assert.equal(refused, null);
    assert.deepEqual(await s.readTarget({ sessionID: SESSION }), before);
  });
});

test("setTarget with a stale expectation is refused: the durable row is untouched", async () => {
  await withStore(async (s) => {
    const first = await s.createTarget({ objective: "first", sessionID: SESSION });
    assert.ok(first);
    // The interleaved write the fence could not see: the goal went terminal.
    const terminal = await s.updateTargetStatus({ sessionID: SESSION, status: "complete" });
    assert.equal(terminal?.status, "complete");

    const stale = await s.setTarget({
      objective: "second",
      sessionID: SESSION,
      status: "active",
      expectedTargetID: "target_missing_generation",
    });
    // A stale/mismatched expectation refuses the write. The store answers with
    // the CURRENT durable row rather than minting one, so the caller can tell
    // the refusal from a write by comparing ids.
    const after = await s.readTarget({ sessionID: SESSION });
    assert.equal(stale.targetID, terminal!.targetID);
    assert.equal(after?.targetID, terminal!.targetID);
    assert.equal(after?.objective, "first");
    assert.equal(after?.status, "complete", "the terminal goal is not resurrected");
    assert.equal(after?.tokensUsed, 0);
    assert.equal(after?.timeUsedSeconds, 0);
    void stale;
  });
});

test("setTarget with no expectation keeps the unconditional replace/continue semantics", async () => {
  await withStore(async (s) => {
    const first = await s.createTarget({ objective: "first", sessionID: SESSION });
    assert.ok(first);
    // A null expectation is the same as an absent one: a genuinely fresh set has
    // no generation to protect, and the human/manual paths must keep working.
    const replaced = await s.setTarget({
      objective: "second",
      sessionID: SESSION,
      status: "active",
      expectedTargetID: null,
    });
    assert.notEqual(replaced.targetID, first!.targetID);
    const fresh = await s.setTarget({ objective: "third", sessionID: SESSION, status: "active" });
    assert.notEqual(fresh.targetID, replaced.targetID);
    assert.equal(fresh.objective, "third");
  });
});
