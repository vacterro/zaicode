import assert from "node:assert/strict";
import test from "node:test";

import { zcodeSessionEventSchema, zcodeSessionEventsResultSchema } from "../src/zcode-protocol/index.js";

const envelope = { eventId: "e1", sessionId: "s1", turnId: "t1", seq: 3, timestamp: 1_797_000_000_000 };

const turnFailed = {
  ...envelope,
  type: "turn.failed",
  payload: {
    error: { type: "ProviderError", message: "refused", addedLater: 1 },
    turnPhase: "failed",
    unansweredTurns: 1,
  },
};

test("a fact the host does not list yet does not cost it the turn's end", () => {
  const parsed = zcodeSessionEventSchema.parse(turnFailed);
  assert.equal(parsed.type, "turn.failed");
  assert.deepEqual(parsed.payload, {
    error: { type: "ProviderError", message: "refused" },
    turnPhase: "failed",
  });
});

test("a stopped turn and a tool result with extra facts arrive too", () => {
  const stopped = zcodeSessionEventSchema.parse({
    ...envelope,
    type: "turn.completed",
    payload: {
      response: "",
      tokenCount: 0,
      toolCallCount: 0,
      duration: 5,
      resultType: "cancelled",
      cancellation: { initiator: "operator", reason: "stop" },
      pauseReasonCode: "turn_cancelled",
      preserveQueueAutoDrainOnCancel: true,
    },
  });
  assert.equal(stopped.type === "turn.completed" && stopped.payload?.resultType, "cancelled");

  const drained = zcodeSessionEventSchema.parse({
    ...envelope,
    type: "turn.steerDrained",
    payload: {
      pendingInputIds: ["p1"],
      targetTurnId: "t1",
      injectedMessageIds: ["m1"],
      drainedInputs: [{ pendingInputId: "p1", messageId: "m1", text: "go", inputPresentation: {} }],
    },
  });
  assert.deepEqual(drained.type === "turn.steerDrained" && drained.payload?.drainedInputs, [
    { pendingInputId: "p1", messageId: "m1", text: "go" },
  ]);
});

test("one such event does not hide the rest of a page of history", () => {
  const started = { ...envelope, eventId: "e0", seq: 2, type: "session.updated", payload: { status: "idle" } };
  const page = zcodeSessionEventsResultSchema.parse({ events: [started, turnFailed] });
  assert.deepEqual(page.events.map((event) => event.type), ["session.updated", "turn.failed"]);
});

test("a broken event is still refused, with the place that is wrong", () => {
  const broken = zcodeSessionEventSchema.safeParse({
    ...turnFailed,
    payload: { ...turnFailed.payload, turnPhase: 7 },
  });
  assert.equal(broken.success, false);
  assert.deepEqual(broken.error?.issues.map((issue) => issue.path.join(".")), ["payload.turnPhase"]);
  assert.equal(zcodeSessionEventSchema.safeParse({ ...turnFailed, type: "turn.invented" }).success, false);
  assert.equal(zcodeSessionEventSchema.safeParse("turn.failed").success, false);
});
