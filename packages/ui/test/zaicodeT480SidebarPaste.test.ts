import assert from "node:assert/strict";
import test from "node:test";
import {
  dispatchZaicodeSidebarPaste,
  setZaicodeSidebarPasteHover,
  zaicodeSidebarPasteAdmits,
  zaicodeSidebarPasteHovered,
  zaicodeSidebarPasteShouldHandle,
  type ZaicodeSidebarPasteTarget,
} from "../src/zaicode/zaicodeSidebarPaste.js";
import { armZaicodeAutoGoalTail, resetZaicodeAutoGoalTailForTest, zaicodeAutoGoalTailFor } from "../src/zaicode/zaicodeAutoGoalTail.js";

const target: ZaicodeSidebarPasteTarget = {
  projectKey: "C:/fixture",
  workspacePath: "C:/fixture",
  sessionId: "sess-1",
  label: "fixture",
};
const key = (patch: Partial<KeyboardEvent> = {}) =>
  ({ key: "v", ctrlKey: true, metaKey: false, altKey: false, repeat: false, ...patch }) as KeyboardEvent;

test("T-480: hover Ctrl+V is claimed exactly once for the hovered row", () => {
  assert.equal(zaicodeSidebarPasteShouldHandle(key(), null, true), false, "no hover target, no paste");
  setZaicodeSidebarPasteHover(target);
  assert.equal(zaicodeSidebarPasteShouldHandle(key(), zaicodeSidebarPasteHovered(), true), true);
  assert.equal(zaicodeSidebarPasteShouldHandle(key(), zaicodeSidebarPasteHovered(), false), false, "outside product mode");
  assert.equal(zaicodeSidebarPasteShouldHandle(key({ repeat: true }), zaicodeSidebarPasteHovered(), true), false, "key repeat never double-pastes");
  assert.equal(zaicodeSidebarPasteShouldHandle(key({ ctrlKey: false, metaKey: false }), zaicodeSidebarPasteHovered(), true), false, "plain v types, it does not paste");
  assert.equal(zaicodeSidebarPasteShouldHandle(key({ altKey: true }), zaicodeSidebarPasteHovered(), true), false, "Alt+V belongs to other chords");
  assert.equal(zaicodeSidebarPasteShouldHandle(key({ key: "c" }), zaicodeSidebarPasteHovered(), true), false, "only v pastes");
  setZaicodeSidebarPasteHover(null);
  assert.equal(zaicodeSidebarPasteShouldHandle(key(), zaicodeSidebarPasteHovered(), true), false, "leaving the row disarms the aim");
});

test("T-480: a session waiting on a human answer is never pasted into", () => {
  assert.deepEqual(zaicodeSidebarPasteAdmits({ running: false, waiting: true }), {
    admit: false,
    why: "it waits for your answer",
  });
  assert.deepEqual(zaicodeSidebarPasteAdmits({ running: true, waiting: false }), { admit: true }, "running admits: the CLI queue is the authority");
  assert.deepEqual(zaicodeSidebarPasteAdmits(null), { admit: true }, "an unknown session admits: the host admission decides");
});

test("T-480: the real clipboard payload goes through the native dispatch, then /goal cc all is armed", async () => {
  resetZaicodeAutoGoalTailForTest();
  const sent: Array<{ sessionId: string; text: string }> = [];
  const armed: ZaicodeSidebarPasteTarget[] = [];
  const notes: string[] = [];
  const outcome = await dispatchZaicodeSidebarPaste({
    target,
    brief: { running: false, waiting: false },
    clipboardText: "Fix the failing auth tests on the payment branch",
    send: async (t, text) => {
      sent.push({ sessionId: t.sessionId, text });
    },
    // Same composition the hook mounts: arm the durable T-482 tail for the target.
    arm: (t) => {
      armed.push(t);
      armZaicodeAutoGoalTail({ projectKey: t.projectKey, sessionId: t.sessionId });
    },
    notify: (message) => notes.push(message),
  });
  assert.deepEqual(sent, [{ sessionId: "sess-1", text: "Fix the failing auth tests on the payment branch" }]);
  assert.deepEqual(armed, [target], "the send admission arms the tail; nothing arms without it");
  assert.deepEqual(outcome, { pasted: true, sessionId: "sess-1", textLength: 48, goalArmed: true });
  const tail = zaicodeAutoGoalTailFor(target.projectKey, target.sessionId);
  assert.ok(tail, "the armed tail is the durable T-482 one for THIS target");
  assert.equal(tail?.objective, "cc all");
  assert.match(notes[0] ?? "", /Pasted to "fixture"/);
});

test("T-480: a refused send arms nothing, and one keypress never sends twice", async () => {
  resetZaicodeAutoGoalTailForTest();
  const notes: string[] = [];
  const refused = await dispatchZaicodeSidebarPaste({
    target,
    brief: { running: false, waiting: false },
    clipboardText: "work",
    send: async () => {
      throw new Error("host answered refused");
    },
    arm: () => assert.fail("a refused send must not arm the goal tail"),
    notify: (message) => notes.push(message),
  });
  assert.equal(refused.pasted, false);
  assert.equal(zaicodeAutoGoalTailFor(target.projectKey, target.sessionId), null);
  assert.match(notes[0] ?? "", /failed: host answered refused/);

  // exactly-once per keypress: the in-flight guard collapses a second dispatch
  // that races the first for the same session.
  let sends = 0;
  const slow = dispatchZaicodeSidebarPaste({
    target: { ...target, sessionId: "sess-2" },
    brief: null,
    clipboardText: "work",
    send: async () => {
      sends += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    arm: () => {},
    notify: () => {},
  });
  const raced = await dispatchZaicodeSidebarPaste({
    target: { ...target, sessionId: "sess-2" },
    brief: null,
    clipboardText: "work",
    send: async () => {
      sends += 1;
    },
    arm: () => {},
    notify: () => {},
  });
  await slow;
  assert.equal(sends, 1, "the racing dispatch was refused, not queued");
  assert.equal(raced.pasted, false);

  const empty = await dispatchZaicodeSidebarPaste({
    target: { ...target, sessionId: "sess-3" },
    brief: null,
    clipboardText: null,
    send: async () => assert.fail("an empty clipboard sends nothing"),
    arm: () => {},
    notify: () => {},
  });
  assert.equal(empty.pasted, false, "no clipboard text, no paste");
});
