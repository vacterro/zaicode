import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionEventType,
  type MessageId,
  type MessageWithParts,
  type PartId,
  type SessionEvent,
  type SessionId,
} from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { synthesizeEventsFromMessages } from "../src/zcode-protocol-v4/transcript-hydration.js";

const sessionId = "sess_foreground" as SessionId;

test("the active turn owns its terminal and only its recorded operator cancellation is stopped", () => {
  const projection = new ProductProjection(sessionId, "epoch");
  let sequence = 0;
  const apply = (type: SessionEventType, turnId: string, payload: unknown) => {
    sequence += 1;
    projection.applyEvent({
      id: `event-${sequence}`,
      sessionId,
      traceId: "trace",
      turnId,
      sequenceNumber: sequence,
      timestamp: new Date(sequence),
      type,
      payload,
    } as SessionEvent);
  };
  const start = (turnId: string, inputId: string) =>
    apply(SessionEventType.TurnStarted, turnId, { turnNumber: sequence + 1, input: "work", inputId });
  const finish = (turnId: string, initiator: "operator" | "host") =>
    apply(SessionEventType.TurnComplete, turnId, {
      resultType: "cancelled",
      cancellation: { initiator, reason: "test cancellation" },
    });

  start("turn-a", "input-a");
  finish("turn-a", "operator");
  assert.deepEqual(projection.getSnapshot().control.foregroundTurn, {
    turnId: "turn-a", inputId: "input-a", outcome: "stopped",
  });
  start("turn-b", "input-b");
  finish("turn-a", "operator");
  assert.equal(projection.getSnapshot().control.phase, "running");
  finish("turn-b", "host");
  assert.deepEqual(projection.getSnapshot().control.foregroundTurn, {
    turnId: "turn-b", inputId: "input-b", outcome: "interrupted",
  });
  finish("turn-b", "operator");
  assert.equal(projection.getSnapshot().control.foregroundTurn?.outcome, "interrupted");
});

test("an unresolved durable start stays interrupted during cold hydration, even with partial assistant output", () => {
  const messageId = "message-user" as MessageId;
  const assistantId = "message-assistant" as MessageId;
  const messages: MessageWithParts[] = [
    {
      info: { id: messageId, sessionID: sessionId, role: "user", time: { created: 1 } },
      parts: [{ type: "text", id: "p1" as PartId, sessionID: sessionId, messageID: messageId, text: "work" }],
    },
    {
      info: {
        id: assistantId, sessionID: sessionId, parentID: messageId, role: "assistant",
        time: { created: 2, completed: 3 },
      },
      parts: [{ type: "text", id: "p2" as PartId, sessionID: sessionId, messageID: assistantId, text: "partial" }],
    },
  ];
  const foregroundTurn = { sessionID: sessionId, turnId: "turn-crashed", inputId: "attempt", messageId, at: 1 };
  for (const [outcome, operatorStopApplied] of [
    [undefined, false], [undefined, true], ["stopped", false], ["completed", true],
  ] as const) {
    const projection = new ProductProjection(sessionId, "restarted");
    const events = synthesizeEventsFromMessages(messages, {
      sessionId,
      foregroundTurn: { ...foregroundTurn, outcome, operatorStopApplied },
    });
    for (const event of events) projection.applyEvent(event);
    const control = projection.getSnapshot().control;
    assert.deepEqual(control.foregroundTurn, {
      turnId: "turn-crashed", inputId: "attempt", outcome: outcome ?? (operatorStopApplied ? "stopped" : "interrupted"),
      ...(outcome === undefined && !operatorStopApplied ? { unfinished: true } : {}),
    });
    assert.equal(control.phase, outcome === "completed" ? "completedSuccess" : "completedInterrupted");
  }
});
