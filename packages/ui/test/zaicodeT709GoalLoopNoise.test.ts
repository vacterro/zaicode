// T-709: a failing auto-continuation loop must not fill the transcript or the
// event timeline with identical rows.
//
// Run: node --import tsx --test test/zaicodeT709GoalLoopNoise.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { isVisibleAssistantWorkRow } from "../src/v4/conversationTurnRenderUnits.js";
import {
  ZAICODE_HOME_JOURNAL_COALESCE_MS,
  clearZaicodeHomeJournal,
  recordZaicodeHomeEvent,
  useZaicodeHomeJournal,
} from "../src/zaicode/home/zaicodeHomeJournal.js";

function productMode(enabled: boolean) {
  (globalThis as unknown as { __ZAICODE_PRODUCT_MODE__?: boolean }).__ZAICODE_PRODUCT_MODE__ = enabled;
}

function marker(outcome: "running" | "pass" | "failed" | "notSatisfied") {
  return { kind: "timelineMarker", marker: { type: "goalVerify", outcome } } as never;
}

test("T-709 R1: product mode hides a failed goal round, keeps the pass marker", () => {
  productMode(true);
  try {
    assert.equal(isVisibleAssistantWorkRow(marker("failed")), false);
    assert.equal(isVisibleAssistantWorkRow(marker("notSatisfied")), false);
    assert.equal(isVisibleAssistantWorkRow(marker("running")), true);
    assert.equal(isVisibleAssistantWorkRow(marker("pass")), true);
  } finally {
    productMode(false);
  }
});

test("T-709 R2: outside product mode every goal round stays visible", () => {
  productMode(false);
  assert.equal(isVisibleAssistantWorkRow(marker("failed")), true);
  assert.equal(isVisibleAssistantWorkRow(marker("notSatisfied")), true);
});

test("T-709 R3: ordinary work rows are unaffected by the goal filter", () => {
  productMode(true);
  try {
    assert.equal(isVisibleAssistantWorkRow({ kind: "toolCall", toolName: "Bash" } as never), true);
    assert.equal(isVisibleAssistantWorkRow({ kind: "reasoning", text: "why" } as never), true);
    assert.equal(isVisibleAssistantWorkRow({ kind: "reasoning", text: "  " } as never), false);
  } finally {
    productMode(false);
  }
});

test("T-709 R4: identical consecutive journal events collapse into one counted entry", () => {
  clearZaicodeHomeJournal();
  const at = 1_000_000;
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", at);
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", at + 1_000);
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", at + 2_000);
  const events = useZaicodeHomeJournal.getState().events;
  assert.equal(events.length, 1);
  assert.equal(events[0]?.count, 3);
  assert.equal(events[0]?.at, at, "the entry keeps the instant the storm started");
});

test("T-709 R5: a different failure or a gap past the window starts a new entry", () => {
  clearZaicodeHomeJournal();
  const at = 2_000_000;
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", at);
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Quota exceeded", at + 1_000);
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", at + 2_000);
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", at + 2_000 + ZAICODE_HOME_JOURNAL_COALESCE_MS + 1);
  const events = useZaicodeHomeJournal.getState().events;
  assert.equal(events.length, 4, "distinct bodies and out-of-window repeats each stand alone");
  assert.deepEqual(events.map((event) => event.count ?? 1), [1, 1, 1, 1]);
});

test("T-709 R6: a done event never collapses into a failed one", () => {
  clearZaicodeHomeJournal();
  recordZaicodeHomeEvent("agent.failed", "saipen continue", "Turn failed", 1_000_000);
  recordZaicodeHomeEvent("agent.done", "saipen continue", "Turn failed", 1_001_000);
  const events = useZaicodeHomeJournal.getState().events;
  assert.equal(events.length, 2);
});
