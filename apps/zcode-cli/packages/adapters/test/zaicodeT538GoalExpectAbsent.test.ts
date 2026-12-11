// T-538 (SRC-384): an automatic Goal command that decided against an EMPTY target
// must insert only while the target is still absent. Before this, the empty read
// reached the store as "no condition at all", so a human Goal B committed in
// between was replaced by the delayed automatic A. These tests run the real
// SqliteSessionStore on a real SQLite file -- no mocks, no simulated row objects.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { GoalExpectAbsentConflictError } from "../src/storage/session-target.js";
import type { SessionId } from "@zcode/contracts";

const SESSION = "sess-t538" as SessionId;

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "zcode-t538-expect-absent-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  // session_target carries a foreign key to session: the durable row must exist
  // for this to be a real SQLite race rather than a mocked one.
  await store.createSession({
    id: SESSION,
    projectID: "proj-t538" as never,
    slug: "t538",
    directory: root,
    title: "t538",
    version: "test",
  });
  return {
    store,
    close() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("T-538 1: automatic admission inserts while the target is genuinely absent", async () => {
  const f = await fixture();
  try {
    const before = await f.store.readTarget({ sessionID: SESSION });
    assert.equal(before, null);
    const written = await f.store.setTarget({
      objective: "automatic goal A",
      sessionID: SESSION,
      status: "active",
      expectAbsent: true,
    });
    assert.equal(written.objective, "automatic goal A");
    assert.equal((await f.store.readTarget({ sessionID: SESSION }))?.targetID, written.targetID);
  } finally {
    f.close();
  }
});

test("T-538 2: a human goal committed after the empty read survives the delayed automatic write", async () => {
  const f = await fixture();
  try {
    // A reads an empty target and is about to write.
    const aSaw = await f.store.readTarget({ sessionID: SESSION });
    assert.equal(aSaw, null);
    // B (the operator) commits during A's delay.
    const bWritten = await f.store.setTarget({
      objective: "operator goal B",
      sessionID: SESSION,
      status: "active",
    });
    // A finally writes, still believing the target is absent.
    await assert.rejects(
      f.store.setTarget({
        objective: "automatic goal A",
        sessionID: SESSION,
        status: "active",
        expectAbsent: true,
      }),
      (error: unknown) => {
        assert.ok(error instanceof GoalExpectAbsentConflictError);
        assert.equal((error as GoalExpectAbsentConflictError).code, "goal_expect_absent_conflict");
        return true;
      },
    );
    // B is byte-identical: same generation, same objective, untouched by A.
    const after = await f.store.readTarget({ sessionID: SESSION });
    assert.equal(after?.targetID, bWritten.targetID);
    assert.equal(after?.objective, "operator goal B");
    assert.deepEqual(after, bWritten);
  } finally {
    f.close();
  }
});

test("T-538 3: only one of two concurrent automatic admissions wins", async () => {
  const f = await fixture();
  try {
    const results = await Promise.allSettled([
      f.store.setTarget({
        objective: "automatic A1",
        sessionID: SESSION,
        status: "active",
        expectAbsent: true,
      }),
      f.store.setTarget({
        objective: "automatic A2",
        sessionID: SESSION,
        status: "active",
        expectAbsent: true,
      }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter(
      (r) => r.status === "rejected" &&
        (r.reason as GoalExpectAbsentConflictError).code === "goal_expect_absent_conflict",
    );
    assert.equal(fulfilled.length, 1, "exactly one insert-if-absent may win");
    assert.equal(refused.length, 1, "the loser must be refused, never a silent replace");
    const durable = await f.store.readTarget({ sessionID: SESSION });
    assert.equal(
      durable?.objective,
      (fulfilled[0] as PromiseFulfilledResult<{ objective: string }>).value.objective,
    );
  } finally {
    f.close();
  }
});

test("T-538 4: the operator's unconditional replace semantics are unchanged", async () => {
  const f = await fixture();
  try {
    const first = await f.store.setTarget({
      objective: "operator goal 1",
      sessionID: SESSION,
      status: "active",
    });
    const second = await f.store.setTarget({
      objective: "operator goal 2",
      sessionID: SESSION,
      status: "active",
    });
    assert.notEqual(second.targetID, first.targetID, "a human replace mints a new generation");
    assert.equal(second.objective, "operator goal 2");
  } finally {
    f.close();
  }
});

test("T-538 5: EXPECT_ABSENT and a specific generation are mutually exclusive", async () => {
  const f = await fixture();
  try {
    const created = await f.store.setTarget({
      objective: "operator goal",
      sessionID: SESSION,
      status: "active",
    });
    await assert.rejects(
      f.store.setTarget({
        objective: "confused command",
        sessionID: SESSION,
        status: "active",
        expectAbsent: true,
        expectedTargetID: created.targetID,
      }),
      /mutually exclusive/,
    );
    assert.equal((await f.store.readTarget({ sessionID: SESSION }))?.targetID, created.targetID);
  } finally {
    f.close();
  }
});
