import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import { nextGoalPauseOrigin } from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

// T-478: `GoalStatus: paused` was one bit with no cause, so a runtime park (a
// blocked verdict) and an operator Stop persisted identically and the UI asserted
// an outstanding authorization over a goal nobody had stopped. The origin is now
// a stored fact. These cases drive the real SQLite store, because the defect lived
// in what got written, not in how it was rendered.

const SESSION = "sess_t478" as any;

function store(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t478-origin-"));
  const sessionStore = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  sessionStore.createSession({
    id: SESSION,
    projectID: "proj_t478" as any,
    slug: "t478",
    directory: root,
    title: "t478",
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

test("the stored origin only claims an operator Stop when one actually happened", async () => {
  await withStore(async (s) => {
    const created = await s.createTarget({ objective: "t478", sessionID: SESSION });
    assert.equal(created?.status, "active");
    assert.equal(created?.pauseOrigin ?? null, null);

    // A bare paused write -- the pre-T-478 shape, still reachable from a cancelled
    // turn -- must not fabricate an operator Stop out of nothing.
    const anonymous = await s.updateTargetStatus({ sessionID: SESSION, status: "paused" });
    assert.equal(anonymous?.status, "paused");
    assert.equal(anonymous?.pauseOrigin ?? null, null, "an unlabelled pause claims no origin");
  });
});

test("an operator gesture and a runtime park are stored as different origins", async () => {
  await withStore(async (s) => {
    await s.createTarget({ objective: "t478", sessionID: SESSION });

    const stopped = await s.updateTargetStatus({
      sessionID: SESSION,
      status: "paused",
      pauseOrigin: "operator",
    });
    assert.equal(stopped?.pauseOrigin, "operator");

    // Resume must clear the claim: leaving it behind would relabel the next,
    // unrelated pause as the operator's own decision.
    const resumed = await s.updateTargetStatus({ sessionID: SESSION, status: "active" });
    assert.equal(resumed?.status, "active");
    assert.equal(resumed?.pauseOrigin ?? null, null, "resume clears the stale origin");

    const parked = await s.updateTargetStatus({
      sessionID: SESSION,
      status: "paused",
      pauseOrigin: "system",
    });
    assert.equal(parked?.pauseOrigin, "system");
  });
});

test("a late runtime write cannot downgrade an operator Stop into a system park", async () => {
  await withStore(async (s) => {
    await s.createTarget({ objective: "t478", sessionID: SESSION });
    await s.updateTargetStatus({ sessionID: SESSION, status: "paused", pauseOrigin: "operator" });

    // The operator's Stop outranks a later anonymous or system write: the goal is
    // still waiting on them, and telling them otherwise hides the actual blocker.
    const late = await s.updateTargetStatus({ sessionID: SESSION, status: "paused" });
    assert.equal(late?.pauseOrigin, "operator");

    const lateSystem = await s.updateTargetStatus({
      sessionID: SESSION,
      status: "paused",
      pauseOrigin: "system",
    });
    assert.equal(lateSystem?.pauseOrigin, "operator");
  });
});

test("finishTargetRun writes the origin atomically with the paused status", async () => {
  await withStore(async (s) => {
    const target = await s.createTarget({ objective: "t478", sessionID: SESSION });
    assert.ok(target);
    await s.startTargetRun({
      sessionID: SESSION,
      targetID: target.targetID,
      inputID: "input_1",
      startedAtMs: Date.now(),
    });

    const finished = await s.finishTargetRun({
      sessionID: SESSION,
      targetID: target.targetID,
      inputID: "input_1",
      endedAtMs: Date.now(),
      status: "paused",
      pauseOrigin: "operator",
    });
    assert.equal(finished?.status, "paused");
    assert.equal(finished?.pauseOrigin, "operator");
  });
});

test("crash recovery parks on a system origin without erasing an operator Stop", async () => {
  await withStore(async (s) => {
    const target = await s.createTarget({ objective: "t478", sessionID: SESSION });
    assert.ok(target);
    await s.startTargetRun({
      sessionID: SESSION,
      targetID: target.targetID,
      inputID: "input_crash",
      startedAtMs: Date.now(),
    });

    const recovered = await s.recoverInterruptedTargetRun({ sessionID: SESSION });
    assert.equal(recovered?.status, "paused");
    assert.equal(recovered?.pauseOrigin, "system", "a lost process is a system condition, not a Stop");
  });
});

test("the one origin rule is pure and total: paused keeps a cause, anything else clears it", () => {
  // operator outranks system, both survive an anonymous re-write, and a non-paused
  // status always clears -- the four facts the store depends on, checked directly.
  assert.equal(nextGoalPauseOrigin({ status: "paused", requested: "operator" }), "operator");
  assert.equal(nextGoalPauseOrigin({ status: "paused", requested: "system" }), "system");
  assert.equal(nextGoalPauseOrigin({ status: "paused" }), null);
  assert.equal(nextGoalPauseOrigin({ status: "paused", existing: "operator" }), "operator");
  assert.equal(
    nextGoalPauseOrigin({ status: "paused", requested: "system", existing: "operator" }),
    "operator",
  );
  assert.equal(nextGoalPauseOrigin({ status: "active", existing: "operator" }), null);
  assert.equal(nextGoalPauseOrigin({ status: "complete", requested: "operator" }), null);
  assert.equal(nextGoalPauseOrigin({ status: "budget_limited", existing: "system" }), null);
});
