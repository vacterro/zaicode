// T34: loading earlier messages made the chat jump to a seemingly random position.
// Two causes, both in how the reading position survived a change at the head of the
// history window:
//   1. the restore point was the position at the moment loadOlder was TRIGGERED --
//      history is prefetched two viewports early, so the user kept scrolling while
//      the page loaded, and the restore threw that scrolling away;
//   2. a window cut inside a long turn keeps that turn under its turnId, so the
//      turn's own earlier rows were prepended INTO the unit being read. It grew at
//      its top, and the virtualizer only compensates growth of units wholly above
//      the viewport, so the text under the reader moved by the inserted height.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  headChangedUnitKey,
  prependVirtualAnchorAdjustment,
  shouldAdjustVirtualizerForItemSizeChange,
  type PrependVirtualAnchor,
} from "../src/v4/timelineScrollAnchor.js";

const timeline = readFileSync(join(import.meta.dirname, "../src/v4/ConversationTimeline.tsx"), "utf8");

/** The anchor the timeline records: the unit at the viewport top and its offset. */
function anchorAt(key: string, unitStart: number, scrollTop: number): PrependVirtualAnchor {
  return { key, offsetTop: unitStart - scrollTop, start: unitStart };
}

test("T34: the reading position a prepend restores is the latest one, not the one at the trigger", () => {
  // Unit "t9" starts at 900. The reader triggers the prefetch at scrollTop 1000 and,
  // while the page loads, scrolls on up to 400 (inside unit "t8", which starts at 300).
  const atTrigger = anchorAt("t9", 900, 1000);
  const latest = anchorAt("t8", 300, 400);
  // The page prepends 3000px of older turns: t8 now starts at 3300.
  const restored = (anchor: PrependVirtualAnchor, nextStart: number) =>
    400 + (prependVirtualAnchorAdjustment(anchor, { ...anchor, start: nextStart }, 400) ?? 0);
  assert.equal(restored(latest, 3300), 3400, "the text read at 400 stays under the reader");
  assert.equal(
    restored(atTrigger, 3900),
    4000,
    "pre-fix: the trigger-time anchor lands 600px below where the reader was",
  );
});

test("T34: the timeline records the reading position on every scroll and after every commit", () => {
  const handleScroll = timeline.slice(
    timeline.indexOf("const handleScroll = useCallback("),
    timeline.indexOf("const handleBackToBottom = useCallback("),
  );
  const capture = handleScroll.indexOf("captureViewportAnchor(element);");
  assert.ok(capture > 0, "handleScroll records the anchor");
  assert.ok(
    capture < handleScroll.indexOf("shouldTriggerLoadOlder("),
    "on every scroll event, not only when it triggers a load",
  );
  assert.doesNotMatch(handleScroll, /pendingPrependVirtualAnchorRef\.current =/, "no trigger-time anchor");
  const effect = timeline.slice(
    timeline.indexOf("const prev = prependAnchorRef.current;"),
    timeline.indexOf("// 底部锚定：内容变化"),
  );
  assert.match(effect, /if \(scrollRef\.current\) captureViewportAnchor\(scrollRef\.current\);\r?\n  \}\);/, "re-recorded at the end of each commit");
  assert.doesNotMatch(effect, /pendingPrependVirtualAnchorRef\.current = null/, "a prepend no longer drops the anchor");
});

test("T34: a unit that changed at its top keeps the reading position while it straddles the viewport", () => {
  const base = { following: false, suppressAdjustment: false, contentWidthChanging: false };
  // The cut leading turn spans 0..2000; the reader is at 800, inside it. Its own earlier
  // rows arrive at its top and it grows by 600.
  assert.equal(
    shouldAdjustVirtualizerForItemSizeChange({ ...base, itemEnd: 2000, scrollTop: 800 }),
    false,
    "pre-fix: a straddling unit's growth moved the text under the reader",
  );
  assert.equal(
    shouldAdjustVirtualizerForItemSizeChange({ ...base, itemEnd: 2000, scrollTop: 800, changedAtTop: { itemStart: 0 } }),
    true,
  );
  assert.equal(
    shouldAdjustVirtualizerForItemSizeChange({ ...base, itemEnd: 2000, scrollTop: 0, changedAtTop: { itemStart: 0 } }),
    true,
    "the reader at the very top of the unit keeps the text too",
  );
  assert.equal(
    shouldAdjustVirtualizerForItemSizeChange({ ...base, itemEnd: 2900, scrollTop: 800, changedAtTop: { itemStart: 900 } }),
    false,
    "a unit starting below the viewport top changes in view, nothing to compensate",
  );
  assert.equal(
    shouldAdjustVirtualizerForItemSizeChange({ ...base, following: true, itemEnd: 2000, scrollTop: 800, changedAtTop: { itemStart: 0 } }),
    false,
    "a reader following the bottom is never shifted",
  );
  // Ordinary growth (a straddling unit growing at its bottom) is still not compensated.
  assert.equal(shouldAdjustVirtualizerForItemSizeChange({ ...base, itemEnd: 2000, scrollTop: 800 }), false);
  assert.equal(shouldAdjustVirtualizerForItemSizeChange({ ...base, itemEnd: 700, scrollTop: 800 }), true);
});

test("T34: only the cut leading turn that gained or lost rows at its top is marked", () => {
  const unit = { key: "turn-b", turnId: "turn-b" };
  const row = (rowId: number, turnId: string) => ({ rowId, turnId });
  const mark = (rows: Array<{ rowId: number; turnId: string }>, previousFirstRowId: number | null = 100) =>
    headChangedUnitKey({ previousFirstRowId, previousFirstUnit: unit, rows });
  assert.equal(mark([row(40, "turn-a"), row(60, "turn-b"), row(100, "turn-b")]), "turn-b", "its own earlier rows were prepended");
  assert.equal(mark([row(40, "turn-a"), row(60, "turn-a"), row(100, "turn-b")]), null, "only earlier turns were prepended");
  assert.equal(mark([row(120, "turn-b"), row(130, "turn-c")]), "turn-b", "the head trim removed its first rows");
  assert.equal(mark([row(130, "turn-c")]), null, "the head trim removed the whole turn");
  assert.equal(mark([row(100, "turn-b"), row(110, "turn-b")]), null, "the head did not move");
  assert.equal(mark([row(40, "turn-b")], null), null, "no previous commit to compare");
});
