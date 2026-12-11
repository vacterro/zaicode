import assert from "node:assert/strict";
import test from "node:test";
import {
  finishTargetTurnAccounting,
  pauseActiveTargetForCancellation,
} from "../src/runtime/methods/target.js";

// CAMPAIGN XXVIII (D2/D3/D4): an execution attempt ends; the durable goal does
// not. A cancelled turn only reaches the goal row when the operator's own Stop
// caused it -- shutdown, preemption, provider loss, compaction and a cancelled
// verifier all end the attempt and leave the goal active, so the existing
// recovery route continues the SAME goal instead of demanding a manual resume.
//
// These cases pin the two writes the cancellation teardown used to make
// unconditionally: the run accounting status and the follow-up pause.

const trace = { traceId: "trace-t621" } as never;

interface Writes {
  finishTargetRun: Array<Record<string, unknown>>;
  updateTargetStatus: Array<Record<string, unknown>>;
}

function harness(options?: { targetStatus?: "active" | "paused" }) {
  const writes: Writes = { finishTargetRun: [], updateTargetStatus: [] };
  const goal = {
    objective: "ship the campaign",
    pauseOrigin: null,
    status: options?.targetStatus ?? "active",
    targetID: "tgt-1",
  };
  const runtime = {
    appendEvent: async () => undefined,
    createEvent: (..._args: unknown[]) => ({}),
    logger: { warn: () => undefined },
    readSessionTargetForContext: async () => (goal.status === "active" ? goal : null),
    recordTargetChanged: async () => undefined,
    sessionId: "s_t621",
    sessionStore: {
      finishTargetRun: async (input: Record<string, unknown>) => {
        writes.finishTargetRun.push(input);
        return { ...goal, status: (input.status as string) ?? goal.status };
      },
      updateTargetStatus: async (input: Record<string, unknown>) => {
        writes.updateTargetStatus.push(input);
        return { ...goal, status: "paused" };
      },
    },
  };
  return { runtime, writes };
}

test("T621 D2: a technical cancellation never pauses the durable goal", async () => {
  const { runtime, writes } = harness();
  await pauseActiveTargetForCancellation.call(runtime as never, trace, "system");
  assert.deepEqual(writes.updateTargetStatus, [], "a system cancellation writes no goal status");
});

test("T621 D3: the operator's Stop pauses the goal and states its origin", async () => {
  const { runtime, writes } = harness();
  await pauseActiveTargetForCancellation.call(runtime as never, trace, "operator");
  assert.equal(writes.updateTargetStatus.length, 1);
  assert.equal(writes.updateTargetStatus[0]?.status, "paused");
  assert.equal(
    writes.updateTargetStatus[0]?.pauseOrigin,
    "operator",
    "the row names the operator instead of inheriting an earlier stamp",
  );
});

test("T621 D2: run accounting leaves the status alone unless a Stop paused it", async () => {
  const cancelled = harness();
  await finishTargetTurnAccounting.call(cancelled.runtime as never, {
    endedAtMs: 2,
    inputID: "in-1",
    startedTarget: { status: "active", targetID: "tgt-1" } as never,
    traceContext: trace,
  });
  assert.equal(cancelled.writes.finishTargetRun.length, 1);
  assert.equal(cancelled.writes.finishTargetRun[0]?.status, undefined);
  assert.equal("pauseOrigin" in cancelled.writes.finishTargetRun[0]!, false);

  const stopped = harness();
  await finishTargetTurnAccounting.call(stopped.runtime as never, {
    endedAtMs: 2,
    inputID: "in-1",
    pauseOrigin: "operator",
    startedTarget: { status: "active", targetID: "tgt-1" } as never,
    status: "paused",
    traceContext: trace,
  });
  assert.equal(stopped.writes.finishTargetRun[0]?.status, "paused");
  assert.equal(
    stopped.writes.finishTargetRun[0]?.pauseOrigin,
    "operator",
    "an operator Stop is not defaulted into a system park",
  );
});
