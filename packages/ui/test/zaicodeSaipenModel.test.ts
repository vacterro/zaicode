import assert from "node:assert/strict";
import test from "node:test";
import { saipenV1Fixture as snapshot, saipenV1Task as task } from "./zaicodeSaipenV1Fixture.js";
import {
  saipenBoardShares,
  zaicodeSaipenSnapshotFromV1,
  zaicodeSaipenUnreadable,
} from "../src/zaicode/zaicodeSaipenModel.js";

test("the snapshot carries the goal, the active task and SAIPEN's own next task", () => {
  const view = zaicodeSaipenSnapshotFromV1(snapshot(), 42);
  assert.equal(view.phase, "ACTIVE");
  assert.equal(view.task, "T2");
  assert.deepEqual(view.doing, { id: "T2", title: "title T2" });
  // T3 waits on T2: the next workable task is T4, never a waiting one.
  assert.deepEqual(view.nextTicket, { id: "T4", title: "title T4" });
  assert.equal(view.nextAction, "wire the style button");
  assert.equal(view.lastAction, "second");
  assert.equal(view.lastActionTime, "00:30");
  assert.equal(view.updated, "2026-12-17T00:30:27Z");
  assert.equal(view.projection?.readAt, 42);
  assert.equal(view.projection?.pendingHandoffs, 1);
  assert.equal(view.readError, undefined);
});

test("task counts split blocked work that waits for a person", () => {
  const view = zaicodeSaipenSnapshotFromV1(snapshot(), 1);
  assert.deepEqual(view.counts, { doing: 1, todo: 2, done: 1, blocked: 2, humanBlocked: 1 });
  const shares = saipenBoardShares(view);
  assert.ok(shares);
  assert.equal(shares.total, 6);
  assert.ok(Math.abs(shares.blocked + shares.human + shares.todo + shares.done - 1) < 1e-9, "the segments sum to 1");
  assert.equal(shares.human, 1 / 6);
});

test("a checkpoint written for another goal never speaks for this one", () => {
  const view = zaicodeSaipenSnapshotFromV1(
    snapshot({
      checkpoint: { goal: "g0", updated: "2026-12-16T10:00:00Z", head: "old", next: "old next", done: ["old"], notes: [] },
    }),
    1,
  );
  assert.equal(view.nextAction, null);
  assert.equal(view.lastAction, null);
  assert.equal(view.updated, null);
});

test("a blocked goal surfaces its reason; with no workable task the first blocked one is next", () => {
  const view = zaicodeSaipenSnapshotFromV1(
    snapshot({
      goal: {
        id: "g1",
        status: "blocked",
        auto: true,
        objective: "x",
        constraints: [],
        acceptance: [],
        blocked: "needs the operator's key",
        closed: null,
        closed_by: null,
        evidence: null,
      },
      tasks: [task("T5", "blocked", { blocked: "WAIT: operator" })],
      task_order: [],
    }),
    1,
  );
  assert.equal(view.blocker, "needs the operator's key");
  assert.deepEqual(view.nextTicket, { id: "T5", title: "title T5" });
});

test("an unreadable store says so instead of reading as a plain project", () => {
  const view = zaicodeSaipenUnreadable("  saipen.exe not found ");
  assert.equal(view.readError, "saipen.exe not found");
  assert.equal(view.v1, null);
  assert.equal(saipenBoardShares(view), null);
  assert.equal(zaicodeSaipenUnreadable("   ").readError, "unknown error");
});
