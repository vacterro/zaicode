import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
    queueItemId: "q-1",
    kind: "message",
    text: "Use strict types in helper.ts",
    delivery: "queue",
    attachments: [],
    admittedAt: Date.parse("2026-12-06T00:00:00Z"),
    order: { admissionSeq: 1 },
    dispatch: { state: "queued" },
    ...overrides,
  } as QueueItem;
}

test("T-743 M20/§3: ordinary queued item exposes BOTH non-preemptive Suuna (guide) and explicit Interrupt (run_now) actions", async () => {
  const { ZCodeIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { ConversationQueuePanel } = await import("../src/v4/ConversationQueuePanel.js");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const promoted: string[] = [];
  const interrupted: Array<{ id: string; idleOnly: boolean }> = [];
  const item = makeItem();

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
          onSendNow: (id: string, idleOnly: boolean) => interrupted.push({ id, idleOnly }),
          onDeleteItem: () => {},
          onEditItem: () => {},
          turnActive: true,
        }),
      ),
    ),
  );

  for (let i = 0; i < 30; i += 1) {
    if (container.querySelector('[data-queue-action="guide"]')) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const guideBtn = container.querySelector(
    '[data-queue-action="guide"]',
  ) as HTMLButtonElement | null;
  const interruptBtn = container.querySelector(
    '[data-queue-action="interrupt_now"]',
  ) as HTMLButtonElement | null;
  assert.ok(guideBtn, "Suuna (non-preemptive guide) button must be rendered");
  assert.ok(interruptBtn, "Explicit Interrupt button must be rendered separately");

  guideBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(promoted, ["q-1"]);
  assert.deepEqual(interrupted, []);

  interruptBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(interrupted, [{ id: "q-1", idleOnly: false }]);

  root.unmount();
  container.remove();
});

test("T-743 §5/§8: ConversationPendingGuideList exposes truthful lifecycle states (waiting, editing, injecting) and attachment visibility", async () => {
  const source = readFileSync(
    resolve(import.meta.dirname, "../src/v4/ConversationPendingGuideList.tsx"),
    "utf8",
  );
  assert.match(source, /data-pending-guide-lifecycle=\{deliveryState\}/);
  assert.match(source, /deliveryState === "injecting"/);
  assert.match(source, /deliveryState === "editing"/);
  assert.match(source, /item\.attachments \?\? \[\]/);
  assert.match(source, /disabled=\{isInjecting\}/);
});

test("T-743 M18/M19: SessionPane guards Suuna against double-click and reports already-consumed cancel races", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");
  assert.match(source, /pendingGuideQueueItemIdsRef\.current\.has\(queueItemId\)/);
  // T-750/T-755: the raw `queue.itemMissing` equality was replaced by the
  // shared lifecycle classifier; `queue.alreadyConsumed` stays an explicit
  // disposition in that classifier, never inferred from item absence.
  assert.match(source, /classifyQueueLifecycleRaceAck\(ack\)/);
  assert.match(source, /queueCancelInlineNotice\(disposition\)/);
  const disposition = readFileSync(
    resolve(import.meta.dirname, "../src/v4/queueCancelDisposition.ts"),
    "utf8",
  );
  assert.match(disposition, /queue\.alreadyConsumed/);
});

test("T-743 §6/M08: a pending guide stays edit-capable while it waits for the safe boundary", async () => {
  const { isQueueItemEditable } = await import("../src/v4/queueInlineEdit.js");
  // The product projection marks every guide-lane item `steer.state: "steering"`;
  // that must not mean "already submitted" for the pending bubble's Edit action.
  const guideWaiting = makeItem({
    delivery: { requested: "guide", admitted: "guide" },
    steer: { state: "steering" },
  } as never);
  assert.equal(isQueueItemEditable(guideWaiting as never), true);

  // A sendQueuedNow promotion already in flight still refuses, like a dispatch owner.
  const submitting = makeItem({ steer: { state: "submitting" } } as never);
  assert.equal(isQueueItemEditable(submitting as never), false);

  const reservedDispatch = makeItem({ dispatch: { state: "promoting" } } as never);
  assert.equal(isQueueItemEditable(reservedDispatch as never), false);
});
