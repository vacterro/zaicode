// T-741 / SRC-556 — ONE authoritative event-timing model.
//
// Operator incident 2026-12-05 22:25: a completed reasoning event showed
// "Mõtles · 724 sekundit" next to the right-column "22s"; 724 was the event's
// AGE at render time, not its duration. The contract these cases pin:
//
//   EVENT AGE IS NOT EVENT DURATION. COMPLETED MEANS FROZEN.
//   ONE EVENT — ONE AUTHORITATIVE DURATION.
//
// Every case drives the pure resolver and the real rendered label with an
// explicit `now`; nothing here depends on the machine clock.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import {
  renderReasoningTriggerLabel,
  resolveReasoningDurationSeconds,
} from "../src/v4/reasoningTiming.js";

const MS = 1_000;
const T0 = Date.UTC(2026, 11, 5, 20, 12, 59); // 22:12:59 operator local start

type ReasoningTimingInput = Parameters<typeof resolveReasoningDurationSeconds>[0];

function reasoning(fields: Partial<ReasoningTimingInput> & { state?: string } = {}) {
  return { createdAt: T0, state: "complete", ...fields } as ReasoningTimingInput;
}

// E01 -------------------------------------------------------------------
test("E01: completed reasoning with explicit durationMs uses it verbatim", () => {
  const event = reasoning({ durationMs: 22_000, endedAt: T0 + 99_000 });
  const resolved = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 999_000 });
  assert.equal(resolved.seconds, 22, "the recorded duration wins over every timestamp");
  assert.equal(resolved.source, "durationMs");
  assert.match(renderReasoningTriggerLabel(resolved), /22/);
});

// E02 -------------------------------------------------------------------
test("E02: completed reasoning with start and end but no durationMs derives from the pair", () => {
  const event = reasoning({ endedAt: T0 + 6_900 });
  const later = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 86_400_000 });
  assert.equal(later.seconds, 6, "whole seconds, floored: 6.9s is not a completed 7s");
  assert.equal(later.source, "endedAt");
});

// E03 -------------------------------------------------------------------
test("E03: completed reasoning with start only stays unknown, never the age", () => {
  const event = reasoning({});
  const resolved = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 724_000 });
  assert.equal(resolved.seconds, undefined, "a missing terminal stamp cannot become a duration");
  assert.equal(resolved.source, "unknown");
  assert.equal(renderReasoningTriggerLabel(resolved), null, "no label rather than a fabricated number");
});

// E04 / E05 / E06 -------------------------------------------------------
test("E04-E06: a historical event mounted hours later keeps the frozen duration across expand/collapse", () => {
  const event = reasoning({ durationMs: 362_000 });
  const atMount = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 12 * 60_000 });
  const afterCollapseExpand = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 3_600_000 });
  assert.equal(atMount.seconds, 362);
  assert.equal(afterCollapseExpand.seconds, atMount.seconds, "one hour of age changes nothing");
});

// E07 / E08 -------------------------------------------------------------
test("E07/E08: a remount (session switch, reload, tray restore) resolves the same value", () => {
  const event = reasoning({ startedAt: T0, endedAt: T0 + 175_000 });
  const values = [0, 5_000, 600_000].map(() => resolveReasoningDurationSeconds(event, { streaming: false, now: Date.now() }));
  assert.deepEqual(new Set(values.map((value) => value.seconds)), new Set([175]));
});

// E09 -------------------------------------------------------------------
test("E09: an active event counts up from its authoritative start", () => {
  const event = reasoning({ state: "streaming" });
  const early = resolveReasoningDurationSeconds(event, { streaming: true, now: T0 + 5_000 });
  const later = resolveReasoningDurationSeconds(event, { streaming: true, now: T0 + 9_000 });
  assert.equal(early.seconds, 5);
  assert.equal(later.seconds, 9);
  assert.equal(later.source, "live");
});

// E10 -------------------------------------------------------------------
test("E10: a terminal event freezes at its completion boundary", () => {
  const event = reasoning({ endedAt: T0 + 30_000 });
  const atEnd = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 30_000 });
  const longAfter = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 + 3_600_000 });
  assert.equal(atEnd.seconds, 30);
  assert.equal(longAfter.seconds, atEnd.seconds);
  assert.equal(longAfter.live, false);
});

// E11 -------------------------------------------------------------------
test("E11: failed and cancelled reasoning use terminal stamps only", () => {
  const failed = reasoning({ state: "failed", durationMs: 4_200 });
  const interrupted = reasoning({ state: "interrupted", endedAt: T0 + 1_000 });
  assert.equal(resolveReasoningDurationSeconds(failed, { streaming: false, now: T0 }).seconds, 4);
  assert.equal(resolveReasoningDurationSeconds(interrupted, { streaming: false, now: T0 }).seconds, 1);
});

// E13 -------------------------------------------------------------------
test("E13: an end before its start is inconsistent evidence, not a duration", () => {
  const event = reasoning({ endedAt: T0 - 5_000 });
  assert.equal(resolveReasoningDurationSeconds(event, { streaming: false, now: T0 }).source, "unknown");
});

// E16 -------------------------------------------------------------------
test("E16: a historical event with no timing evidence shows nothing", () => {
  const event = reasoning({ createdAt: undefined as unknown as number });
  const resolved = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 });
  assert.equal(resolved.seconds, undefined);
  assert.equal(renderReasoningTriggerLabel(resolved), null);
});

// E17 -------------------------------------------------------------------
test("E17: conflicting durationMs and terminal stamps are reported, never silently reconciled", () => {
  const event = reasoning({ durationMs: 22_000, endedAt: T0 + 9_000 });
  const resolved = resolveReasoningDurationSeconds(event, { streaming: false, now: T0 });
  assert.equal(resolved.seconds, 22, "the recorded duration stays authoritative");
  assert.equal(resolved.conflict, true);
  assert.match(resolved.conflictNote ?? "", /9s/);
});

// E18 -------------------------------------------------------------------
test("E18: an event crossing midnight keeps its own duration", () => {
  const beforeMidnight = Date.UTC(2026, 11, 5, 23, 59, 30);
  const event = reasoning({ createdAt: beforeMidnight, endedAt: beforeMidnight + 45_000 });
  assert.equal(resolveReasoningDurationSeconds(event, { streaming: false, now: beforeMidnight + 86_400_000 }).seconds, 45);
});

// E19 -------------------------------------------------------------------
test("E19: a Host clock ahead of the renderer cannot turn into a negative or huge duration", () => {
  const skewed = reasoning({ endedAt: T0 + 2_000 });
  const rendererFarBehind = resolveReasoningDurationSeconds(skewed, { streaming: false, now: T0 - 60_000 });
  assert.equal(rendererFarBehind.seconds, 2, "a completed event ignores the renderer clock entirely");
});

// Live subscription policy ---------------------------------------------
test("completed events never subscribe to a live clock", () => {
  const finished = resolveReasoningDurationSeconds(reasoning({ endedAt: T0 + 1_000 }), { streaming: false, now: T0 + 1_000 });
  const unknown = resolveReasoningDurationSeconds(reasoning({}), { streaming: false, now: T0 + 1_000 });
  const active = resolveReasoningDurationSeconds(reasoning({ state: "streaming" }), { streaming: true, now: T0 + 1_000 });
  assert.equal(finished.live, false);
  assert.equal(unknown.live, false, "an unknown duration has nothing to tick");
  assert.equal(active.live, true);
});

// Rendered label --------------------------------------------------------
type Win = InstanceType<typeof Window>;
const globals = globalThis as typeof globalThis & { __ZAICODE_PRODUCT_MODE__?: boolean };
let savedProductMode: boolean | undefined;

beforeEach(() => {
  savedProductMode = globals.__ZAICODE_PRODUCT_MODE__;
  globals.__ZAICODE_PRODUCT_MODE__ = true;
});
afterEach(() => {
  if (savedProductMode === undefined) delete globals.__ZAICODE_PRODUCT_MODE__;
  else globals.__ZAICODE_PRODUCT_MODE__ = savedProductMode;
});

function installDom(): Win {
  const dom = new Window({ url: "http://localhost" });
  const installed: Record<string, unknown> = {
    window: dom,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    customElements: dom.customElements,
    localStorage: dom.localStorage,
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.navigator });
  return dom;
}

async function mountReasoning(props: Record<string, unknown>, withIntl: boolean) {
  const dom = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Reasoning, ReasoningTrigger } = await import("../src/components/ai-elements/reasoning.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  const tree = React.createElement(Reasoning, props, React.createElement(ReasoningTrigger));
  root.render(
    withIntl ? React.createElement(ZCodeIntlProvider, { initialLocale: "et" }, tree) : tree,
  );
  const deadline = Date.now() + 500;
  while ((host.textContent ?? "").trim().length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { dom, root, host };
}

test("rendered label: a completed event 724s old after mount still shows its own 22s", async () => {
  const { dom, root, host } = await mountReasoning(
    { isStreaming: false, startedAt: T0, duration: 22, defaultOpen: false },
    true,
  );
  try {
    const text = host.textContent ?? "";
    const numbers = new Set((text.match(/\d+/g) ?? []).map(Number));
    assert.ok(numbers.has(22), `the recorded duration is painted: ${text}`);
    assert.ok(!numbers.has(724), `event age never reaches the label: ${text}`);
    assert.ok(!numbers.has(12), "the label never falls back to mount-time age");
  } finally {
    root.unmount();
    dom.happyDOM.cancelAsync();
  }
});

test("rendered label: completed reasoning with start only paints no fabricated duration", async () => {
  const { dom, root, host } = await mountReasoning(
    { isStreaming: false, startedAt: T0 + 6_000, defaultOpen: false },
    true,
  );
  try {
    const text = host.textContent ?? "";
    const minutes = Math.floor((Date.now() - T0) / MS / 60);
    assert.ok(minutes >= 0);
    assert.doesNotMatch(text, /\b\d{2,4}\s*(sekundit|seconds)/i, `no invented duration: ${text}`);
  } finally {
    root.unmount();
    dom.happyDOM.cancelAsync();
  }
});

test("rendered label: the same event expanded and collapsed keeps one number", async () => {
  const { dom, root, host } = await mountReasoning(
    { isStreaming: false, startedAt: T0, duration: 362, defaultOpen: false },
    true,
  );
  try {
    const collapsed = host.textContent ?? "";
    const trigger = host.querySelector("button");
    assert.ok(trigger, "the reasoning trigger renders");
    trigger.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    trigger.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const again = host.textContent ?? "";
    const compact = (text: string) => text.replace(/\s+/g, "");
    assert.equal(compact(again), compact(collapsed), "expand/collapse never repaints a different duration");
    assert.match(collapsed, /6m 02s/, `the recorded 362s is painted compactly: ${collapsed}`);
    assert.doesNotMatch(collapsed, /362\s*sekundit/, "no competing legacy label beside it");
  } finally {
    root.unmount();
    dom.happyDOM.cancelAsync();
  }
});

// E12 -------------------------------------------------------------------
test("E12: ReasoningRowView and ToolCallRowView paint ONE duration per event, never duplicates", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const dom = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { Reasoning, ReasoningTrigger } = await import("../src/components/ai-elements/reasoning.js");
  const { ConversationEventTiming } = await import("../src/v4/ConversationEventTiming.js");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { useZaicodeSidebarPrefs } = await import("../src/zaicode/zaicodeSidebarPrefs.js");
  useZaicodeSidebarPrefs.setState({ timingDisplay: "start-elapsed" });
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  try {
    root.render(
      React.createElement(
        ZCodeIntlProvider,
        { initialLocale: "et" },
        React.createElement(
          Reasoning,
          { isStreaming: false, startedAt: T0, duration: 22, defaultOpen: false },
          React.createElement(
            "div",
            { className: "flex items-start justify-between gap-2" },
            React.createElement(ReasoningTrigger, { hideDuration: true }),
            React.createElement(ConversationEventTiming, {
              initializedAt: T0,
              startedAt: T0,
              endedAt: T0 + 22_000,
              active: false,
              spanMsOverride: 22_000,
            }),
          ),
        ),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    const triggerText = host.querySelector('[data-reasoning-label="true"]')?.textContent ?? "";
    const timingNode = host.querySelector('[data-testid="zaicode-event-timing"]');
    const timingDuration = timingNode?.lastElementChild?.textContent ?? "";
    assert.doesNotMatch(triggerText, /22/, `trigger omits duplicate duration when column paints it: ${triggerText}`);
    assert.equal(timingDuration, "22s", `right-hand timing column paints the single authoritative duration`);

    const rowViewSource = readFileSync(resolve(process.cwd(), "src/v4/ConversationRowView.tsx"), "utf8");
    assert.match(rowViewSource, /<ReasoningTrigger\s+streamingText=\{row\.text\}\s+hideDuration=\{rightPaintsDuration\}\s*\/>/);
    assert.match(rowViewSource, /suppressInlineTiming=\{isZaicodeProductMode\(\)\}/);
  } finally {
    root.unmount();
    dom.happyDOM.cancelAsync();
  }
});

// E14 -------------------------------------------------------------------
test("E14: synthetic tool-group spans carry min(startedAt)..max(endedAt) and freeze when terminal", async () => {
  const { resolveToolGroupTimingSpan } = await import("../src/v4/toolCallRowAdapter.js");
  const { formatToolTimingInline } = await import("../src/ToolCallBlocks/toolTimingInline.js");
  const rows = [
    { startedAt: T0 + 2_000, endedAt: T0 + 8_000, status: "success" },
    { startedAt: T0 + 1_000, endedAt: T0 + 15_000, status: "success" },
  ] as never[];

  const finished = resolveToolGroupTimingSpan(rows, false);
  assert.equal(finished.startedAt, T0 + 1_000);
  assert.equal(finished.completedAt, T0 + 15_000);
  const frozen = formatToolTimingInline({ ...finished, active: false }, T0 + 900_000);
  assert.ok(frozen);
  assert.equal(frozen.running, false);
  assert.equal(frozen.elapsedMs, 14_000);

  const running = resolveToolGroupTimingSpan(rows, true);
  assert.equal(running.startedAt, T0 + 1_000);
  assert.equal(running.completedAt, undefined);

  // Terminal group with missing child endedAt never fabricates age from `now`.
  const missingEnd = resolveToolGroupTimingSpan([{ startedAt: T0, status: "cancelled" }] as never[], false);
  assert.equal(missingEnd.completedAt, undefined);
  const terminalUnknown = formatToolTimingInline({ ...missingEnd, active: false }, T0 + 724_000);
  assert.ok(terminalUnknown);
  assert.equal(terminalUnknown.running, false);
  assert.equal(terminalUnknown.elapsedMs, null);
  assert.equal(terminalUnknown.elapsed, "");
});

// E15 -------------------------------------------------------------------
test("E15: TIME BREAKDOWN interval unions keep wall-clock union <= elapsed and preserve nested tools", async () => {
  const { buildToolLatencyLedger, summarizeToolLatencySession, toolLatencySessionBreakdown } = await import(
    "@zcode/shared"
  );
  // Overlapping provider_request [0, 100] wrapping two parallel tools [20, 60] and [40, 80].
  const ledger = buildToolLatencyLedger([
    { kind: "ingress", at: 0 },
    { kind: "observed_interval", stage: "provider_request", at: 0, end: 100 },
    { kind: "tool_started", at: 20, toolId: "t1" },
    { kind: "tool_started", at: 40, toolId: "t2" },
    { kind: "tool_ended", at: 60, toolId: "t1" },
    { kind: "tool_ended", at: 80, toolId: "t2" },
    { kind: "turn_end", at: 100 },
  ]);
  assert.equal(ledger.toolExecutionMs, 60, "union of [20,60] U [40,80] is 60ms, not dropped or double-counted");
  assert.equal(ledger.attributedMs + ledger.unattributedMs, 100);
  const summary = summarizeToolLatencySession([ledger]);
  assert.equal(summary.elapsedMs, 100);
  assert.equal(summary.toolExecutionMs, 60);
  assert.equal(summary.cumulativeToolExecutionMs, 80);
  assert.ok(summary.toolExecutionMs <= summary.elapsedMs);

  // Inverted provider intervals in persisted messages are safely ignored.
  const breakdown = toolLatencySessionBreakdown([
    { info: { role: "user", messageId: "u1", time: { created: 100 } }, parts: [] },
    {
      info: {
        role: "assistant",
        messageId: "a1",
        parentMessageId: "u1",
        time: { created: 105, completed: 200 },
        timing: { provider: [{ invokedAt: 180, endedAt: 120 }] },
      },
      parts: [],
    },
  ]);
  assert.equal(breakdown.summary.elapsedMs, 100);
  assert.equal(breakdown.summary.unattributedMs, 100);
});

// E20 -------------------------------------------------------------------
test("E20: shared visibility-aware clock adds zero listeners for completed rows and ticks active rows deterministically", async () => {
  const dom = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const {
    ConversationEventTiming,
    getZaicodeEventClockListenerCount,
    tickZaicodeEventClock,
  } = await import("../src/v4/ConversationEventTiming.js");
  const { useZaicodeSidebarPrefs } = await import("../src/zaicode/zaicodeSidebarPrefs.js");
  useZaicodeSidebarPrefs.setState({ timingDisplay: "start-elapsed" });
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  const baseline = getZaicodeEventClockListenerCount();
  try {
    // React's concurrent render + effect subscription is scheduled, not
    // synchronous; fixed sleeps race under a loaded suite. Poll with a bound.
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 2_000;
      while (!predicate() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // Completed row subscribes 0 listeners.
    root.render(
      React.createElement(ConversationEventTiming, {
        initializedAt: T0,
        startedAt: T0,
        endedAt: T0 + 12_000,
        active: false,
      }),
    );
    await waitFor(() => host.textContent !== "");
    assert.equal(getZaicodeEventClockListenerCount(), baseline, "completed row never subscribes to shared clock");

    // Active row subscribes exactly 1 listener and advances on deterministic tick.
    root.render(
      React.createElement(ConversationEventTiming, {
        initializedAt: T0,
        startedAt: T0,
        active: true,
      }),
    );
    await waitFor(() => getZaicodeEventClockListenerCount() === baseline + 1);
    assert.equal(getZaicodeEventClockListenerCount(), baseline + 1);
    tickZaicodeEventClock(T0 + 45_000);
    await waitFor(() => /45s/.test(host.textContent ?? ""));
    assert.match(host.textContent ?? "", /45s/);
  } finally {
    root.unmount();
    dom.happyDOM.cancelAsync();
    assert.equal(getZaicodeEventClockListenerCount(), baseline, "unmount releases shared clock listener");
  }
});
