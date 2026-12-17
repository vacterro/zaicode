// T23 (operator 2026-12-17 02:31): a background reviewer showed as a bare
// "Explore · running — Independent quality challenge" row with no way to see
// what it was doing. The unpaired subagent row now opens the child's live
// transcript in the side pane, through the same path as the paired Agent row.
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { Window } from "happy-dom";

register("./support/imageAssetLoader.mjs", import.meta.url);

function installDom() {
  const win = new Window({ url: "http://localhost/" });
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    CustomEvent: win.CustomEvent,
    customElements: win.customElements,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: win.navigator });
  return win;
}

const ROW = {
  kind: "subagent" as const,
  rowId: 41,
  turnId: "turn-1",
  createdAt: Date.UTC(2026, 11, 17, 0, 19, 48),
  createdAtSeq: 41,
  subagentType: "Explore",
  status: "running" as const,
  summaryText: "Independent quality challenge",
  startedAt: Date.UTC(2026, 11, 17, 0, 19, 48),
};

async function mount(row: Record<string, unknown>, context: Record<string, unknown>) {
  const win = installDom();
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { flushSync } = await import("react-dom");
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { ConversationRowView } = await import("../src/v4/ConversationRowView.js");
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  const root = createRoot(host as never);
  flushSync(() =>
    root.render(
      React.createElement(
        ZCodeIntlProvider,
        { initialLocale: "en-US" },
        React.createElement(ConversationRowView, { row: row as never, context: context as never }),
      ),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  return {
    host,
    done: () => {
      root.unmount();
      win.happyDOM.cancelAsync();
    },
  };
}

test("T23: an unpaired running subagent row opens the child's live transcript", async () => {
  const opened: unknown[] = [];
  const view = await mount(
    { ...ROW, childSessionId: "sess_child" },
    { sessionId: "sess_parent", onOpenSubagentSession: (request: unknown) => opened.push(request) },
  );
  try {
    const button = view.host.querySelector('[data-testid="v4-subagent-open-side-pane-sess_child"]');
    assert.ok(button, "the row is a button with the drill-down test id");
    assert.match(button.textContent ?? "", /Explore · running — Independent quality challenge/);
    assert.equal(button.getAttribute("title"), "Open subagent session");
    (button as unknown as { click(): void }).click();
    assert.deepEqual(opened, [
      {
        rootSessionId: "sess_parent",
        parentSessionId: "sess_parent",
        childSessionId: "sess_child",
        subagentType: "Explore",
        title: "Independent quality challenge",
      },
    ]);
  } finally {
    view.done();
  }
});

test("T23: without a child session or an opener the row stays plain text", async () => {
  for (const [row, context] of [
    [ROW, { sessionId: "sess_parent", onOpenSubagentSession: () => undefined }],
    [{ ...ROW, childSessionId: "sess_child" }, { sessionId: "sess_parent" }],
  ] as const) {
    const view = await mount(row, context);
    try {
      assert.equal(view.host.querySelector("button"), null);
      assert.match(view.host.textContent ?? "", /Explore · running — Independent quality challenge/);
    } finally {
      view.done();
    }
  }
});
