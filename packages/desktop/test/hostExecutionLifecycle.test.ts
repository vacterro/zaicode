import assert from "node:assert/strict";
import test from "node:test";
import { createHostExecutionLifecycle } from "../src/main/hostExecutionLifecycle.js";
import type {
  ZaicodeHostExecutionEvent,
  ZaicodeHostExecutionRecord,
} from "@zcode/shared";

/**
 * SRC-373/T-521: the Host must settle an execution on real evidence, and must
 * never settle on a guess. These controls pin the state machine: one owner per
 * attempt, strictly ordered events, an uncertain outcome that stays owned, and
 * a duplicate settlement that is refused.
 */

function event(over: Partial<ZaicodeHostExecutionEvent> = {}): ZaicodeHostExecutionEvent {
  return {
    kind: "running",
    executionId: "run-1",
    sessionId: "sess-1",
    taskId: "sess-1",
    workspaceKey: "ws-1",
    ownerId: "renderer-2",
    fencingToken: "host-1:run-1",
    hostId: "host-1",
    processEpoch: "epoch-1",
    sessionGeneration: 1,
    seq: 1,
    ...over,
  };
}

function recorder(initial: Partial<Parameters<typeof createHostExecutionLifecycle>[0]> = {}) {
  const terminals: ZaicodeHostExecutionRecord[] = [];
  const unknowns: ZaicodeHostExecutionRecord[] = [];
  const lifecycle = createHostExecutionLifecycle({
    processEpoch: "epoch-1",
    onTerminal: (record) => terminals.push(record),
    onUnknown: (record) => unknowns.push(record),
    ...initial,
  });
  return { lifecycle, terminals, unknowns };
}

test("a second owner cannot advance a live execution", (t) => {
  const { lifecycle } = recorder();
  t.after(() => undefined);
  assert.equal(lifecycle.observe(event()).accepted, true);

  const foreign = lifecycle.observe(event({ seq: 2, kind: "terminal", outcome: "succeeded", ownerId: "renderer-9", fencingToken: "host-9:run-1" }));
  assert.equal(foreign.accepted, false);
  assert.equal(foreign.accepted === false && foreign.reason, "STALE_OWNER");
  assert.equal(lifecycle.get("run-1")?.state, "running");
});

test("a long-running execution is never re-admitted by a timer", () => {
  const time = { value: 1_000 };
  const { lifecycle } = recorder({ now: () => time.value });
  lifecycle.observe(event());
  time.value += 10 * 60_000; // far past any lease window
  assert.equal(lifecycle.get("run-1")?.state, "running");
  assert.equal(lifecycle.activeForSession("sess-1")?.executionId, "run-1");
});

test("executor loss makes the attempt uncertain and settles nothing", () => {
  const { lifecycle, terminals, unknowns } = recorder();
  lifecycle.observe(event());
  lifecycle.observe(event({ seq: 2, kind: "settling" }));

  const uncertain = lifecycle.markHostLost("host-1", "executor exited");
  assert.equal(uncertain.length, 1);
  assert.equal(lifecycle.get("run-1")?.state, "unknown_requires_reconcile");
  assert.equal(terminals.length, 0, "an unreachable executor is not proof of termination");
  assert.equal(unknowns.length, 1);
});

test("a delayed terminal event after uncertainty is refused, not applied", () => {
  const { lifecycle, terminals } = recorder();
  lifecycle.observe(event());
  lifecycle.markHostLost("host-1", "executor exited");

  const late = lifecycle.observe(event({ seq: 2, kind: "terminal", outcome: "succeeded" }));
  assert.equal(late.accepted, false);
  assert.equal(late.accepted === false && late.reason, "ILLEGAL_TRANSITION");
  assert.equal(terminals.length, 0);

  const reconciled = lifecycle.reconcile("run-1", "succeeded", "host journal shows completion");
  assert.equal(reconciled.accepted, true);
  assert.equal(terminals.length, 1, "only explicit reconciliation may settle it");
});

test("replayed and out-of-order events are refused", () => {
  const { lifecycle } = recorder();
  lifecycle.observe(event());
  lifecycle.observe(event({ seq: 2, kind: "settling" }));

  const replay = lifecycle.observe(event({ seq: 1, kind: "running" }));
  assert.equal(replay.accepted === false && replay.reason, "STALE_SEQUENCE");

  const duplicate = lifecycle.observe(event({ seq: 3, kind: "settling" }));
  assert.equal(duplicate.accepted === false && duplicate.reason, "ILLEGAL_TRANSITION");
});

test("duplicate settlement of one execution is refused exactly once", () => {
  const { lifecycle, terminals } = recorder();
  lifecycle.observe(event());
  lifecycle.observe(event({ seq: 2, kind: "settling" }));
  assert.equal(lifecycle.observe(event({ seq: 3, kind: "terminal", outcome: "succeeded" })).accepted, true);
  const second = lifecycle.observe(event({ seq: 4, kind: "terminal", outcome: "succeeded" }));
  assert.equal(second.accepted, false);
  assert.equal(second.accepted === false && second.reason, "ILLEGAL_TRANSITION");
  assert.equal(terminals.length, 1);
});

test("a terminal event for an execution this Host never admitted is refused", () => {
  const { lifecycle, terminals } = recorder();
  const unknown = lifecycle.observe(event({ kind: "terminal", outcome: "succeeded" }));
  assert.equal(unknown.accepted === false && unknown.reason, "UNKNOWN_EXECUTION");
  assert.equal(terminals.length, 0);
});

test("a provider failure can be retried as a new attempt, not duplicated", () => {
  const { lifecycle, terminals } = recorder();
  lifecycle.observe(event());
  lifecycle.observe(event({ seq: 2, kind: "terminal", outcome: "failed" }));

  const retry = lifecycle.observe(
    event({ seq: 1, executionId: "run-2", kind: "running", sessionGeneration: 2 }),
  );
  assert.equal(retry.accepted, true, "a new generation may execute the same session");
  assert.equal(lifecycle.activeForSession("sess-1")?.executionId, "run-2");
  assert.equal(terminals.length, 1);

  const older = lifecycle.observe(
    event({ seq: 3, executionId: "run-3", kind: "running", sessionGeneration: 1 }),
  );
  assert.equal(older.accepted === false && older.reason, "FOREIGN_EXECUTION");
});

test("concurrent independent sessions do not block each other", () => {
  const { lifecycle } = recorder();
  assert.equal(lifecycle.observe(event()).accepted, true);
  const other = lifecycle.observe(
    event({ executionId: "run-b", sessionId: "sess-2", taskId: "sess-2", ownerId: "renderer-3" }),
  );
  assert.equal(other.accepted, true);
  assert.equal(lifecycle.activeForSession("sess-1")?.executionId, "run-1");
  assert.equal(lifecycle.activeForSession("sess-2")?.executionId, "run-b");
});

test("illegal shortcuts in the state machine are refused", () => {
  const { lifecycle } = recorder();
  lifecycle.observe(event());
  const skip = lifecycle.observe(event({ seq: 2, kind: "accepted" }));
  assert.equal(skip.accepted === false && skip.reason, "ILLEGAL_TRANSITION");
  assert.equal(lifecycle.get("run-1")?.state, "running");
});
