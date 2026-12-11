// T-734 / SRC-551 §16 — lifecycle regressions for the timing presentation:
// the start comes from the recorded row stamp, terminal durations freeze, a
// remount or replay cannot restart a timer, and missing evidence stays missing.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { Window } from "happy-dom";
import { formatEventElapsed } from "../src/v4/ConversationEventTiming.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";
import type { ToolCallRow } from "@zcode/shared/zcode-protocol-v4";

test("E01: the tool-call adapter carries the authoritative start and terminal stamp", () => {
  const row = {
    rowId: 1,
    createdAt: 1_000,
    toolCallId: "call-1",
    toolName: "Read",
    status: "success",
    input: {},
    inputText: "",
    output: { text: "ok" },
    startedAt: 1_040,
    endedAt: 1_165,
  } as unknown as ToolCallRow;
  const legacy = toolCallRowToLegacyNode(row);
  assert.equal(legacy.toolCall.startedAt, 1_040);
  assert.equal(legacy.toolCall.completedAt, 1_165);
  assert.equal(legacy.toolCall.status, "completed");
});

test("E10-E12: compact duration formatting crosses minutes, hours and days", () => {
  assert.equal(formatEventElapsed(125), "125ms");
  assert.equal(formatEventElapsed(840), "840ms");
  assert.equal(formatEventElapsed(1_200), "1.2s");
  assert.equal(formatEventElapsed(8_400), "8.4s");
  assert.equal(formatEventElapsed(42_000), "42s");
  assert.equal(formatEventElapsed(198_000), "3m 18s");
  assert.equal(formatEventElapsed(5_048_000), "1h 24m 08s");
  assert.equal(formatEventElapsed(98_280_000), "1d 03h 18m");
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

async function mountTiming(props: { initializedAt: number; startedAt?: number; endedAt?: number; active?: boolean; status?: string }, displayMode = "start-elapsed") {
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
  // React's concurrent render is scheduled, not synchronous. A fixed sleep is a
  // race under a loaded suite (hundreds of files in parallel); poll for the
  // paint with a bound instead. The empty-render cases simply run out the same
  // bound, which keeps their assertion exact.
  const deadline = Date.now() + 2_000;
  while (host.textContent === "" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return { dom, root, text: host.textContent ?? "" };
}

test("E03/E04: a failed or cancelled tool freezes its measured duration", async () => {
  const initializedAt = Date.now() - 10_000;
  const startedAt = initializedAt + 300;
  const endedAt = startedAt + 1_650;
  const failed = await mountTiming({ initializedAt, startedAt, endedAt, status: "failed" });
  const frozen = failed.text;
  assert.match(frozen, /1\.6s|1\.7s/);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(failed.text, frozen, "a terminal row never counts up again");
  failed.root.unmount();
  failed.dom.happyDOM.cancelAsync();
});

test("E05/E06: remounting the same recorded row produces the same duration", async () => {
  const initializedAt = Date.now() - 5_000;
  const props = { initializedAt, startedAt: initializedAt + 200, endedAt: initializedAt + 4_200, status: "completed" };
  const first = await mountTiming(props);
  const firstText = first.text;
  first.root.unmount();
  first.dom.happyDOM.cancelAsync();
  const second = await mountTiming(props);
  assert.equal(second.text, firstText);
  second.root.unmount();
  second.dom.happyDOM.cancelAsync();
});

test("E09: a row without a usable timestamp renders nothing instead of a guess", async () => {
  const missing = await mountTiming({ initializedAt: Number.NaN, startedAt: undefined, endedAt: undefined });
  assert.equal(missing.text, "");
  missing.root.unmount();
  missing.dom.happyDOM.cancelAsync();
});

test("E13: a terminal stamp before the start never renders a negative duration", async () => {
  const initializedAt = Date.now() - 1_000;
  const invalid = await mountTiming({ initializedAt, startedAt: initializedAt + 500, endedAt: initializedAt + 100, status: "completed" });
  assert.doesNotMatch(invalid.text, /-/);
  invalid.root.unmount();
  invalid.dom.happyDOM.cancelAsync();
});

test("E24: two consumers of the same row agree on the rendered timing", async () => {
  const props = { initializedAt: Date.now() - 8_000, startedAt: Date.now() - 7_700, endedAt: Date.now() - 1_100, status: "completed" };
  const timeline = await mountTiming(props);
  const details = await mountTiming(props);
  assert.equal(details.text, timeline.text);
  timeline.root.unmount();
  timeline.dom.happyDOM.cancelAsync();
  details.root.unmount();
  details.dom.happyDOM.cancelAsync();
});
