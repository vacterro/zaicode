import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { setPendingInputDelivery } from "../src/runtime/methods/queue-delivery.js";
import {
  drainPendingInput,
  fallbackPendingGuidesToQueue,
  hasInlineGuidePendingInput,
  removePendingInputById,
} from "../src/runtime/methods/steering.js";
import { drainInlineGuideForNextRequest } from "../src/runtime/methods/turn-guide-drain.js";

const trace = { traceId: "trace-t753" } as any;

function heldItem(id: string, extra: any = {}) {
  return {
    pendingInputId: id,
    input: `text-${id}`,
    inputPreview: `text-${id}`,
    inputSize: 16,
    queuedAt: new Date(1_700_000_000_000),
    targetTurnId: "turn_old",
    traceId: "trace-old",
    intent: {
      sourceCommandId: `cmd-${id}`,
      queueItemId: id,
      clientId: "client-1",
      kind: "sendText",
      text: `text-${id}`,
      admissionSeq: 2,
      admittedAt: 1_700_000_000_000,
      requestedDelivery: "queue",
      admittedDelivery: "queue",
      queuePosition: 0,
      fallbackReasonCode: "guide.noToolBoundary",
    },
    ...extra,
  };
}

function createRuntimeHarness(options: {
  activeTurn?: any;
  held?: any[];
  queueExternalDrainActive?: boolean;
}) {
  const events: any[] = [];
  const persisted: any[] = [];
  const historyEntries: any[] = [];
  const runtime: any = {
    sessionId: "sess_t753",
    workingDirectory: process.cwd(),
    config: { mode: "agent", planEnabled: false },
    activeTurn: options.activeTurn,
    pendingInputReservations: new Map<string, string>(),
    pendingInputEdits: new Set<string>(),
    permissionFullAccessPending: false,
    queueExternalDrainActive: options.queueExternalDrainActive ?? false,
    logger: { debug() {}, info() {}, warn() {} },
    messageHistory: {
      addEntries(entries: any[]) {
        historyEntries.push(...entries);
      },
    },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => {
      events.push(event);
    },
    rebuildProjection: async () => ({ pendingSteerInputs: options.held ?? [] }),
    persistUserPrompt: async (
      messageId: string,
      input: string,
      attachments: any[],
      _traceContext: unknown,
      metadata: any,
    ) => {
      persisted.push({ messageId, input, attachments, metadata });
    },
    hasInlineGuidePendingInput,
    drainPendingInput,
    fallbackPendingGuidesToQueue,
  };
  return { runtime, events, persisted, historyEntries };
}

test("T-753: Suuna adopts a queued item from an earlier turn into the live activeTurn with attachments", async () => {
  const activeTurn = {
    kind: "regular",
    steerable: true,
    turnId: "turn_new",
    traceContext: trace,
    goalStateChangeReminderDeferralOpen: false,
    pendingInputs: [] as any[],
  };
  const attachment = {
    type: "text" as const,
    name: "player-bug.txt",
    mimeType: "text/plain",
    content: "player freezes on seek",
  };
  const h = createRuntimeHarness({
    activeTurn,
    held: [heldItem("queue_earlier_1")],
  });

  const outcome = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "queue_earlier_1",
    delivery: "guide",
    attachments: [attachment as any],
    traceContext: trace,
  });

  assert.equal(outcome, "changed", "cross-turn item must promote into activeTurn, not no-op");
  assert.equal(activeTurn.pendingInputs.length, 1);
  assert.equal(activeTurn.pendingInputs[0].id, "queue_earlier_1");
  assert.equal(activeTurn.pendingInputs[0].delivery, "guide");
  assert.equal(activeTurn.pendingInputs[0].turnId, "turn_new");
  assert.deepEqual(activeTurn.pendingInputs[0].attachments, [attachment]);
  assert.equal(activeTurn.pendingInputs[0].intent.admittedDelivery, "guide");
  assert.equal(
    activeTurn.pendingInputs[0].intent.fallbackReasonCode,
    undefined,
    "stale fallbackReasonCode is cleared on guide promotion",
  );
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, SessionEventType.TurnSteerDeliveryChanged);
  assert.equal(h.events[0].payload.admittedDelivery, "guide");
  assert.equal(h.events[0].payload.targetTurnId, "turn_new");
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, activeTurn), true);

  // Verify the adopted item actually drains into the active turn at the next safe boundary.
  const loopState: any = {
    activeTurn,
    events: h.events,
    turnTraceContext: trace,
    modelSelectionScope: "execution",
    turnRequestState: { entries: [] },
    currentUserMessageId: "msg_initial",
    repeatedToolCallSignature: "sig",
    repeatedToolCallStreakCount: 2,
  };
  const drained = await drainInlineGuideForNextRequest(h.runtime, loopState);
  assert.equal(drained, true);
  assert.equal(activeTurn.pendingInputs.length, 0);
  assert.equal(h.persisted.length, 1);
  assert.equal(h.persisted[0].input, "text-queue_earlier_1");
  assert.equal(h.persisted[0].metadata.steerDelivery, "guide");
  assert.equal(h.persisted[0].attachments.length, 1);
});

test("T-753: explicit Suuna promotion drains even while queueExternalDrainActive is true", async () => {
  const implicitGuide = {
    id: "queue_implicit",
    input: "implicit",
    queuedAt: new Date(1),
    traceId: "trace-t753",
    delivery: "guide" as const,
    turnId: "turn_new",
    intent: {
      sourceCommandId: "cmd-implicit",
      queueItemId: "queue_implicit",
      clientId: "client-1",
      kind: "sendText",
      text: "implicit",
      admissionSeq: 1,
      admittedAt: 1,
      requestedDelivery: "guide",
      admittedDelivery: "guide",
      queuePosition: 0,
    },
  };
  const activeTurn = {
    kind: "regular",
    steerable: true,
    turnId: "turn_new",
    traceContext: trace,
    goalStateChangeReminderDeferralOpen: false,
    pendingInputs: [implicitGuide],
  };
  const h = createRuntimeHarness({
    activeTurn,
    held: [heldItem("queue_explicit")],
    queueExternalDrainActive: true,
  });

  // Implicit guide remains gated while external recovery drain is active.
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, activeTurn), false);

  // Explicit Suuna promotion of the held item bypasses external-drain suppression.
  const promoted = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "queue_explicit",
    delivery: "guide",
    traceContext: trace,
  });
  assert.equal(promoted, "changed");
  // Remove the earlier implicit guide so queue_explicit is head of guide lane.
  activeTurn.pendingInputs.shift();
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, activeTurn), true);
});

test("T-753: Suuna with no regular active turn records truthful guide.noActiveTurn fallback once", async () => {
  const held = heldItem("queue_idle_1", {
    intent: {
      sourceCommandId: "cmd-idle",
      queueItemId: "queue_idle_1",
      clientId: "client-1",
      kind: "sendText",
      text: "text-queue_idle_1",
      admissionSeq: 1,
      admittedAt: 1,
      requestedDelivery: "queue",
      admittedDelivery: "queue",
      queuePosition: 0,
    },
  });
  const h = createRuntimeHarness({ activeTurn: undefined, held: [held] });

  const first = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "queue_idle_1",
    delivery: "guide",
    traceContext: trace,
  });
  assert.equal(first, "unchanged");
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, SessionEventType.TurnSteerDeliveryChanged);
  assert.equal(h.events[0].payload.admittedDelivery, "queue");
  assert.equal(h.events[0].payload.requestedDelivery, "guide");
  assert.equal(h.events[0].payload.fallbackReasonCode, "guide.noActiveTurn");

  // Repeat click after fallbackReasonCode is already recorded is idempotent (no duplicate event).
  held.intent.fallbackReasonCode = "guide.noActiveTurn";
  const second = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "queue_idle_1",
    delivery: "guide",
    traceContext: trace,
  });
  assert.equal(second, "unchanged");
  assert.equal(h.events.length, 1);
});

test("T-753: adopted cross-turn item still supports turn-end fallback and cancellation", async () => {
  const activeTurn = {
    kind: "regular",
    steerable: false,
    turnId: "turn_new",
    traceContext: trace,
    goalStateChangeReminderDeferralOpen: false,
    pendingInputs: [] as any[],
  };
  const h = createRuntimeHarness({
    activeTurn,
    held: [heldItem("queue_adopted_cancel")],
  });

  assert.equal(
    await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "queue_adopted_cancel",
      delivery: "guide",
      traceContext: trace,
    }),
    "changed",
  );
  assert.equal(h.events[0].payload.deferReasonCode, "guide.turnNotSteerable");

  const fellBack = await fallbackPendingGuidesToQueue.call(h.runtime, {
    activeTurn,
    events: h.events,
    reasonCode: "guide.noToolBoundary",
    traceContext: trace,
  });
  assert.equal(fellBack, 1);
  assert.equal(activeTurn.pendingInputs[0].delivery, "queue");
  assert.equal(activeTurn.explicitGuideIds?.has("queue_adopted_cancel") ?? false, false);

  const removed = await removePendingInputById.call(h.runtime, {
    pendingInputId: "queue_adopted_cancel",
    reason: "user_removed",
    traceContext: trace,
  });
  assert.equal(removed, true);
  assert.equal(activeTurn.pendingInputs.length, 0);
});
