import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import * as recall from "../src/v4/queueComposerRecall.js";

// T-865 (SAIHANDOFF XI D): with nothing queued, ArrowUp in an empty composer fell back to the text-only
// prompt history, so the last sent message came back without its attachments. It now comes back from
// the transcript with its text and the same attachment refs; nothing is sent, the transcript and the
// queue are not touched.

const SOURCE = (path: string) =>
  readFileSync(join(import.meta.dirname, "..", "src", path), "utf8").replace(/\r\n/g, "\n");

const FILE = { ref: "artifact://s1/a1", fileName: "shot.png", mime: "image/png", bytes: 42 };

function userRow(overrides: Record<string, unknown> = {}): ConversationRow {
  return {
    rowId: "r-user",
    turnId: "t1",
    kind: "userInput",
    text: "fix the header",
    origin: "realUser",
    attachments: [FILE],
    ...overrides,
  } as unknown as ConversationRow;
}

function assistantRow(): ConversationRow {
  return { rowId: "r-a", turnId: "t1", kind: "assistantText", text: "done" } as unknown as ConversationRow;
}

const content = (rows: ConversationRow[], stripAutoGoal = false) =>
  (recall as Record<string, unknown>).lastSentUserInputComposerContent
    ? (recall as unknown as {
        lastSentUserInputComposerContent: (
          rows: readonly ConversationRow[],
          options: { stripAutoGoal: boolean },
        ) => { text: string; attachments: readonly unknown[] } | null;
      }).lastSentUserInputComposerContent(rows, { stripAutoGoal })
    : undefined;

test("T-865: the newest sent message comes back with its text and the same attachment refs", () => {
  const rows = [userRow({ rowId: "old", text: "older", attachments: [] }), assistantRow(), userRow(), assistantRow()];
  const frozen = JSON.stringify(rows);
  const result = content(rows);
  assert.ok(result, "a recall function exists and finds the message");
  assert.equal(result.text, "fix the header");
  assert.deepEqual(result.attachments, [FILE]);
  assert.notEqual(result.attachments[0], (rows[2] as unknown as { attachments: unknown[] }).attachments[0], "a copy, not the row's object");
  assert.equal(JSON.stringify(rows), frozen, "the transcript rows are not changed");
});

test("T-865: system-made rows are skipped and an engine epilogue is not recalled", () => {
  const rows = [
    userRow({ text: "operator text + tail", epilogueStart: 13 }),
    userRow({ rowId: "bg", origin: "backgroundResult", text: "background", attachments: [] }),
    userRow({ rowId: "goal", origin: "goalContinuation", text: "continue", attachments: [] }),
  ];
  const result = content(rows);
  assert.ok(result);
  assert.equal(result.text, "operator text");
  assert.deepEqual(result.attachments, [FILE]);
  assert.equal(content([userRow({ origin: "synthetic" })]), null);
});

test("T-865: the empty-composer ArrowUp uses the transcript only for a message with attachments, after the queue", () => {
  const pane = SOURCE("v4/SessionPane.tsx");
  const start = pane.indexOf("const handleEmptyComposerArrowUp");
  const body = pane.slice(start, pane.indexOf("const queueRecallActiveForCurrentComposer", start));
  const queueAt = body.indexOf("selectNewestEditableQueuedItem(");
  const sentAt = body.indexOf("lastSentUserInputComposerContent(");
  assert.ok(queueAt > 0 && sentAt > queueAt, "the queued message keeps priority; the sent one is the fallback");
  assert.match(body, /attachments\.length === 0\) return false/, "text-only messages stay with the text history");
  assert.doesNotMatch(body.slice(sentAt), /cancelQueueItem|dispatchCommand|sendText/, "recalling never sends or touches the queue");
});
