import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import React from "react";
import { createRoot } from "react-dom/client";
import type { QueueItem } from "@zcode/shared/zcode-protocol-v4";

const happy = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: happy, configurable: true });
Object.defineProperty(globalThis, "document", { value: happy.document, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", { value: happy.HTMLElement, configurable: true });
Object.defineProperty(globalThis, "Element", { value: happy.Element, configurable: true });
Object.defineProperty(globalThis, "Node", { value: happy.Node, configurable: true });
Object.defineProperty(globalThis, "navigator", { value: happy.navigator, configurable: true });
Object.defineProperty(globalThis, "ResizeObserver", {
  value: class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  configurable: true,
});

function makeItem(overrides: Partial<QueueItem> = {}): QueueItem {
  return {
    queueItemId: "q-typed",
    kind: "sendText",
    text: "cc",
    delivery: "queue",
    attachments: [],
    admittedAt: Date.parse("2026-12-15T00:00:00Z"),
    order: { admissionSeq: 1 },
    dispatch: { state: "queued" },
    ...overrides,
  } as QueueItem;
}

async function renderPanel(item: QueueItem, turnActive = false) {
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { ConversationQueuePanel } = await import("../src/v4/ConversationQueuePanel.js");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const promoted: string[] = [];
  const sentNow: Array<{ id: string; idleOnly: boolean }> = [];
  root.render(
    React.createElement(
      ZCodeIntlProvider,
      null,
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(ConversationQueuePanel, {
          queue: { items: [item], autoDrain: true, pausedReason: null } as never,
          onPromoteToGuide: (id: string) => promoted.push(id),
          onSendNow: (id: string, idleOnly: boolean) => sentNow.push({ id, idleOnly }),
          onDeleteItem: () => {},
          onEditItem: () => {},
          turnActive,
        }),
      ),
    ),
  );
  for (let i = 0; i < 30; i += 1) {
    if (container.querySelector("[data-queue-action]")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return {
    container,
    promoted,
    sentNow,
    dispose: () => {
      root.unmount();
      container.remove();
    },
  };
}

// Incident 2026-12-15: a queued typed command (cc -> sendGoalCommand) offered
// "Suuna"; Core refuses it with guard.queueItemNotGuideable (typed-maintenance)
// and the operator saw a raw error. The panel must offer only what Core accepts.
test("T-855: a queued sendGoalCommand row offers run-now, never a guide Core refuses", async () => {
  const view = await renderPanel(makeItem({ kind: "sendGoalCommand" } as never));
  try {
    assert.equal(
      view.container.querySelector('[data-queue-action="guide"]'),
      null,
      "Suuna must not be offered for a typed goal command",
    );
    assert.equal(
      view.container.querySelector('[data-queue-action="interrupt_now"]'),
      null,
      "no second interrupt button duplicates run-now for a typed command",
    );
    const runNow = view.container.querySelector(
      '[data-queue-action="run_now"]',
    ) as HTMLButtonElement | null;
    assert.ok(runNow, "a typed command keeps one explicit run-now action");
    runNow.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(view.promoted, [], "no guide promotion is dispatched");
    assert.deepEqual(view.sentNow, [{ id: "q-typed", idleOnly: true }]);
  } finally {
    view.dispose();
  }
});

test("T-855: compact keeps run-now; an ordinary message keeps Suuna and Interrupt", async () => {
  const compact = await renderPanel(makeItem({ kind: "compact", text: "" } as never));
  try {
    assert.equal(compact.container.querySelector('[data-queue-action="guide"]'), null);
    assert.ok(compact.container.querySelector('[data-queue-action="run_now"]'));
  } finally {
    compact.dispose();
  }
  const message = await renderPanel(makeItem({ kind: "sendText", text: "fix the test" } as never), true);
  try {
    assert.ok(message.container.querySelector('[data-queue-action="guide"]'));
    assert.ok(message.container.querySelector('[data-queue-action="interrupt_now"]'));
  } finally {
    message.dispose();
  }
});

test("an idle ordinary row sends directly without offering Guide or Interrupt", async () => {
  const view = await renderPanel(makeItem({ text: "" }));
  try {
    assert.equal(view.container.querySelectorAll('[data-queue-action="guide"]').length, 0);
    assert.equal(view.container.querySelectorAll('[data-queue-action="interrupt_now"]').length, 0);
    const send = view.container.querySelector<HTMLButtonElement>('[data-queue-action="run_now"]');
    assert.ok(send && !send.disabled);
    send.click();
    assert.deepEqual(view.sentNow, [{ id: "q-typed", idleOnly: true }]);
  } finally {
    view.dispose();
  }
});

test("T-855: while a turn runs, a typed row's only action says it interrupts", async () => {
  // sendQueuedNow stops a running turn. A typed row lost its Suuna, so its one
  // button must not read as a harmless "run now" while a turn is active.
  const view = await renderPanel(makeItem({ kind: "sendGoalCommand" } as never), true);
  try {
    assert.equal(view.container.querySelector('[data-queue-action="guide"]'), null);
    assert.equal(view.container.querySelector('[data-queue-action="run_now"]'), null);
    const actions = view.container.querySelectorAll('[data-queue-action="interrupt_now"]');
    assert.equal(actions.length, 1, "exactly one, explicitly labelled interrupt");
    assert.match(String((actions[0] as HTMLElement).textContent), /\S/);
  } finally {
    view.dispose();
  }
});

test("T-855: the guideable predicate mirrors Core's guard", async () => {
  const { isQueueItemGuideable } = await import("../src/v4/ConversationQueuePanel.js");
  assert.equal(isQueueItemGuideable({ kind: "sendText" } as never), true);
  assert.equal(isQueueItemGuideable({ kind: "sendGoalCommand" } as never), false);
  assert.equal(isQueueItemGuideable({ kind: "compact" } as never), false);
});

test("T-855: SessionPane's Suuna handler returns before dispatching for a typed item", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/v4/SessionPane.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const handlePromoteQueueItemToGuide = useCallback(");
  const guard = source.indexOf("!isQueueItemGuideable(existingItem)", start);
  const dispatch = source.indexOf('"promoteQueueItemToGuide"', start);
  assert.ok(start > 0 && guard > start, "the handler checks the item kind");
  assert.ok(guard < dispatch, "the check comes before the first dispatch");
});
