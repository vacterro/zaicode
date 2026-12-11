// T-734 / SRC-551 §14 — the operator's timing columns are a visibility
// choice over recorded fields, never a new measurement. These tests pin the
// formatter and the rendered modes so a settings change cannot silently hide
// or invent data.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { formatToolTimingDisplay, formatToolTimingInline } from "../src/ToolCallBlocks/toolTimingInline.js";
import { normalizeZaicodeSidebarPrefs } from "../src/zaicode/zaicodeSidebarPrefs.js";

test("T-734 formatting: each display mode paints only its recorded columns", () => {
  const timing = formatToolTimingInline(
    { startedAt: new Date(2026, 11, 4, 16, 29, 4).getTime(), completedAt: new Date(2026, 11, 4, 16, 29, 6, 400).getTime() },
    0,
  );
  assert.ok(timing);
  assert.equal(timing.start, "16:29:04");
  assert.equal(timing.elapsed, "2.4s");
  assert.equal(formatToolTimingDisplay(timing, "off"), null);
  assert.equal(formatToolTimingDisplay(timing, "start"), "16:29:04");
  assert.equal(formatToolTimingDisplay(timing, "elapsed"), "2.4s");
  assert.equal(formatToolTimingDisplay(timing, "start-elapsed"), "16:29:04 · 2.4s");
  assert.equal(formatToolTimingDisplay(timing, "detailed"), "04.12.2026 16:29:04 · 2.4s");
  // An instantaneous call has no duration; elapsed-only still shows the stamp.
  const instant = formatToolTimingInline({ startedAt: timing.startedAt, completedAt: timing.startedAt }, 0);
  assert.ok(instant);
  assert.equal(instant.elapsed, "0ms");
});

test("T-734 preferences: invalid or missing timing mode falls back to start + elapsed", () => {
  assert.equal(normalizeZaicodeSidebarPrefs(null).timingDisplay, "start-elapsed");
  assert.equal(normalizeZaicodeSidebarPrefs({ timingDisplay: "elapsed" }).timingDisplay, "elapsed");
  assert.equal(normalizeZaicodeSidebarPrefs({ timingDisplay: "bogus" }).timingDisplay, "start-elapsed");
});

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
    Event: dom.Event,
    MouseEvent: dom.MouseEvent,
    CustomEvent: dom.CustomEvent,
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

async function mountTiming(displayMode: string, props: { initializedAt: number; startedAt?: number; endedAt?: number; active?: boolean }) {
  const dom = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useZaicodeSidebarPrefs } = await import("../src/zaicode/zaicodeSidebarPrefs.js");
  const { ConversationEventTiming } = await import("../src/v4/ConversationEventTiming.js");
  useZaicodeSidebarPrefs.setState({ timingDisplay: displayMode as never });
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host);
  root.render(React.createElement(ConversationEventTiming, props));
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { dom, root, text: host.textContent ?? "", html: host.innerHTML };
}

test("T-734 rendering: off hides the columns; start, elapsed and detailed paint recorded values", async () => {
  const initializedAt = new Date(2026, 11, 4, 16, 29, 4).getTime();
  const endedAt = new Date(2026, 11, 4, 16, 36, 1, 119).getTime();
  const props = { initializedAt, startedAt: initializedAt + 292, endedAt };

  const off = await mountTiming("off", props);
  assert.equal(off.text, "");
  off.root.unmount();
  off.dom.happyDOM.cancelAsync();

  const start = await mountTiming("start", props);
  assert.match(start.text, /16:29:04/);
  assert.doesNotMatch(start.text, /6m 56s/);
  start.root.unmount();
  start.dom.happyDOM.cancelAsync();

  const elapsed = await mountTiming("elapsed", props);
  assert.match(elapsed.text, /6m 56s/);
  assert.doesNotMatch(elapsed.text, /16:29:04/);
  elapsed.root.unmount();
  elapsed.dom.happyDOM.cancelAsync();

  const detailed = await mountTiming("detailed", props);
  assert.match(detailed.text, /2026/);
  assert.match(detailed.text, /6m 56s/);
  detailed.root.unmount();
  detailed.dom.happyDOM.cancelAsync();
});
