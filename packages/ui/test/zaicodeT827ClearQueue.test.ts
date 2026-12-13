import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { QueueState } from "@zcode/shared/zcode-protocol-v4";
import {
  clearZaicodeQueue,
  type ZaicodeQueueCancelResult,
} from "../src/v4/useZaicodeClearQueue.js";
import { ZAICODE_HOTKEY_ACTIONS } from "../src/zaicode/zaicodeHotkeys.js";

const source = (path: string) =>
  readFileSync(join(import.meta.dirname, "../src", path), "utf8").replace(/\r\n/g, "\n");
const item = (queueItemId: string, state = "queued") =>
  ({
    queueItemId,
    text: `text ${queueItemId}`,
    dispatch: { state },
  }) as unknown as QueueState["items"][number];

test("every waiting message goes, from the tail; the one being delivered stays", async () => {
  const asked: string[] = [];
  const items = [item("a", "reserved"), item("b"), item("c"), item("d")];
  const removed = await clearZaicodeQueue(items, async (id) => {
    asked.push(id);
    return "cancelled";
  });
  assert.deepEqual(asked, ["d", "c", "b"]);
  assert.deepEqual(removed, ["text b", "text c", "text d"], "handed back in queue order");
  assert.deepEqual(
    items.map((entry) => entry.queueItemId),
    ["a", "b", "c", "d"],
    "the snapshot is not touched",
  );
});

test("a message that started meanwhile is not counted; a refusal ends the walk", async () => {
  const answers: Record<string, ZaicodeQueueCancelResult> = {
    d: "cancelled",
    c: "gone",
    b: "refused",
    a: "cancelled",
  };
  const asked: string[] = [];
  const removed = await clearZaicodeQueue(
    [item("a"), item("b"), item("c"), item("d")],
    async (id) => {
      asked.push(id);
      return answers[id]!;
    },
  );
  assert.deepEqual(asked, ["d", "c", "b"], "one refusal is shown once, not once per message");
  assert.deepEqual(removed, ["text d"]);
});

test("the key has a default, acts on the conversation in use and takes the waiting goal along", () => {
  const action = ZAICODE_HOTKEY_ACTIONS.find((entry) => entry.id === "queue.clear");
  assert.deepEqual(action && [action.group, action.scope, ...action.defaults], [
    "Composer",
    "app",
    "Alt+Delete",
    "",
  ]);
  const taken = ZAICODE_HOTKEY_ACTIONS.filter((entry) => entry.defaults.includes("Alt+Delete"));
  assert.equal(taken.length, 1, "no other action has this key");
  const panel = source("v4/ConversationQueuePanel.tsx");
  // Above the early return of an empty queue: hooks may not come and go.
  assert.ok(
    panel.indexOf("useZaicodeClearQueueHotkey(panelRef") <
      panel.indexOf("if (queue.items.length === 0) return null;"),
  );
  assert.match(panel, /queue\.items\.length > 0 \? onClearQueue : undefined/);
  assert.match(
    panel,
    /event\.shiftKey && onClearQueue \? onClearQueue\(\) : onDeleteItem\(item\.queueItemId\)/,
  );
  assert.match(
    source("v4/useZaicodeClearQueue.ts"),
    /clearZaicodeAutoGoalTail\(workspaceKey, sessionId\)/,
  );
  assert.match(source("v4/SessionPane.tsx"), /onClearQueue=\{handleClearQueue\}/);
});
