import assert from "node:assert/strict";
import test from "node:test";
import type { MessageId, MessageWithParts, PartId, SessionId } from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";
import { synthesizeEventsFromMessages } from "../src/zcode-protocol-v4/transcript-hydration.js";

test("T-741: cold transcript hydration preserves reasoning and tool timestamps and durations across aged reopen", () => {
  const sessionId = "sess_t741_cold_timing" as SessionId;
  const base = Date.parse("2026-12-05T22:00:00.000Z");
  const r1Start = base + 1_000;
  const r1End = base + 4_200; // 3.2s
  const toolStart = base + 4_300;
  const toolEnd = base + 6_800; // 2.5s
  const r2Start = base + 7_000;
  const r2End = base + 11_500; // 4.5s

  const messages: MessageWithParts[] = [
    {
      info: {
        id: "msg_user_1" as MessageId,
        sessionID: sessionId,
        role: "user",
        time: { created: base },
      },
      parts: [
        {
          id: "part_user_1" as PartId,
          sessionID: sessionId,
          messageID: "msg_user_1" as MessageId,
          type: "text",
          text: "Inspect probe.txt",
        },
      ],
    },
    {
      info: {
        id: "msg_asst_1" as MessageId,
        sessionID: sessionId,
        role: "assistant",
        parentID: "msg_user_1" as MessageId,
        time: { created: r1Start, completed: toolEnd },
      },
      parts: [
        {
          id: "part_r1" as PartId,
          sessionID: sessionId,
          messageID: "msg_asst_1" as MessageId,
          type: "reasoning",
          text: "First reasoning pass before tool",
          time: { start: r1Start, end: r1End },
        },
        {
          id: "part_tool_1" as PartId,
          sessionID: sessionId,
          messageID: "msg_asst_1" as MessageId,
          type: "tool",
          callID: "call_read_1",
          tool: "Read",
          state: {
            status: "completed",
            input: { file_path: "probe.txt" },
            output: "ok",
            title: "Read probe.txt",
            metadata: {},
            time: { start: toolStart, end: toolEnd },
          },
        },
      ],
    },
    {
      info: {
        id: "msg_asst_2" as MessageId,
        sessionID: sessionId,
        role: "assistant",
        parentID: "msg_user_1" as MessageId,
        time: { created: r2Start, completed: r2End + 100 },
      },
      parts: [
        {
          id: "part_r2" as PartId,
          sessionID: sessionId,
          messageID: "msg_asst_2" as MessageId,
          type: "reasoning",
          text: "Second reasoning pass after tool",
          time: { start: r2Start, end: r2End },
        },
        {
          id: "part_text_2" as PartId,
          sessionID: sessionId,
          messageID: "msg_asst_2" as MessageId,
          type: "text",
          text: "Done.",
        },
      ],
    },
  ];

  const events = synthesizeEventsFromMessages(messages, {
    sessionId,
    baseTimestampMs: base,
  });

  const projection = new ProductProjection(sessionId);
  for (const event of events) {
    projection.applyEvent(event);
  }
  const rows = projection.getSnapshot().rows.window;

  const reasoningRows = rows.filter((row) => row.kind === "reasoning");
  assert.equal(reasoningRows.length, 2, "both reasoning rows hydrated");
  assert.equal(reasoningRows[0]!.createdAt, r1Start);
  assert.equal(reasoningRows[0]!.endedAt, r1End);
  assert.equal(reasoningRows[0]!.endedAt! - reasoningRows[0]!.createdAt, 3_200);
  assert.equal(reasoningRows[1]!.createdAt, r2Start);
  assert.equal(reasoningRows[1]!.endedAt, r2End);
  assert.equal(reasoningRows[1]!.endedAt! - reasoningRows[1]!.createdAt, 4_500);

  const toolRows = rows.filter((row) => row.kind === "toolCall");
  assert.equal(toolRows.length, 1, "tool row hydrated");
  assert.equal(toolRows[0]!.startedAt, toolStart);
  assert.equal(toolRows[0]!.endedAt, toolEnd);
  assert.equal(toolRows[0]!.endedAt! - toolRows[0]!.startedAt!, 2_500);
});
