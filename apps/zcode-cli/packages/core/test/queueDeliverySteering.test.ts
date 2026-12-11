import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import {
  beginPendingInputEdit,
  endPendingInputEdit,
  setPendingInputDelivery,
} from "../src/runtime/methods/queue-delivery.js";
import {
  discardHeldPendingInputById,
  fallbackPendingGuidesToQueue,
  hasInlineGuidePendingInput,
  removePendingInputById,
} from "../src/runtime/methods/steering.js";

// T-738: "Suuna" promotes ONE queued item to the guide lane without stopping
// the active turn. These cases pin the identity/position/attachment
// preservation, the authoritative delivery event, and the edit-in-flight fence.

const trace = { traceId: "trace-t738" } as any;

function pendingInput(id: string, delivery: "queue" | "guide" = "queue", extra: any = {}) {
  return {
    id,
    input: `text-${id}`,
    queuedAt: new Date(1),
    traceId: "trace-t738",
    queryId: `query-${id}`,
    delivery,
    turnId: "turn_t738",
    intent: {
      sourceCommandId: `cmd-${id}`,
      queueItemId: id,
      clientId: "client",
      kind: "sendText",
      text: `text-${id}`,
      admissionSeq: 1,
      admittedAt: 1_700_000_000_000,
      requestedDelivery: "queue",
      admittedDelivery: delivery,
      queuePosition: 0,
    },
    ...extra,
  };
}

function harness(options: { active?: any[]; held?: any[]; reserved?: string[] } = {}) {
  const events: any[] = [];
  const activeTurn = {
    kind: "regular",
    steerable: true,
    turnId: "turn_t738",
    traceContext: trace,
    goalStateChangeReminderDeferralOpen: false,
    pendingInputs: options.active ?? [],
  };
  const runtime: any = {
    sessionId: "sess_t738",
    activeTurn,
    pendingInputReservations: new Map((options.reserved ?? []).map((id) => [id, "reservation"])),
    pendingInputEdits: new Set<string>(),
    permissionFullAccessPending: false,
    queueExternalDrainActive: false,
    logger: { debug() {}, info() {}, warn() {} },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => {
      events.push(event);
    },
    rebuildProjection: async () => ({ pendingSteerInputs: options.held ?? [] }),
    discardHeldPendingInputById,
  };
  return { runtime, activeTurn, events };
}

test("T-738: queue -> guide keeps identity, text, attachments and position", async () => {
  const attachment = { content: "data:text/plain;base64,aGVsbG8=", mimeType: "text/plain" };
  const first = pendingInput("first");
  const target = pendingInput("target", "queue", { attachments: [attachment] });
  const third = pendingInput("third");
  const h = harness({ active: [first, target, third] });

  const outcome = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "target",
    delivery: "guide",
    expectedTurnId: "turn_t738" as any,
    traceContext: trace,
  });

  assert.equal(outcome, "changed");
  assert.equal(h.activeTurn.pendingInputs.length, 3, "no item was removed or duplicated");
  assert.equal(h.activeTurn.pendingInputs[1].id, "target", "the position is preserved");
  assert.equal(h.activeTurn.pendingInputs[1].input, "text-target");
  assert.deepEqual(h.activeTurn.pendingInputs[1].attachments, [attachment]);
  assert.equal(h.activeTurn.pendingInputs[1].delivery, "guide");
  assert.equal(h.activeTurn.pendingInputs[1].intent.admittedDelivery, "guide");
  assert.equal(h.activeTurn.pendingInputs[1].intent.queuePosition, 1);
  assert.equal(h.activeTurn.pendingInputs[1].intent.sourceCommandId, "cmd-target");

  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, SessionEventType.TurnSteerDeliveryChanged);
  assert.deepEqual(h.events[0].payload, {
    admittedDelivery: "guide",
    intent: h.activeTurn.pendingInputs[1].intent,
    pendingInputId: "target",
    requestedDelivery: "queue",
    targetTurnId: "turn_t738",
  });
  assert.equal(
    hasInlineGuidePendingInput.call(h.runtime, h.activeTurn),
    true,
    "the promoted item is now eligible for the existing guide drain",
  );
});

test("T-738: guide -> queue returns the item to the ordinary lane", async () => {
  const target = pendingInput("target", "guide");
  const h = harness({ active: [target] });
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), true);

  const outcome = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "target",
    delivery: "queue",
    traceContext: trace,
  });
  assert.equal(outcome, "changed");
  assert.equal(h.activeTurn.pendingInputs[0].delivery, "queue");
  assert.equal(h.activeTurn.pendingInputs[0].intent.admittedDelivery, "queue");
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), false);
});

test("T-738: idempotent and guarded outcomes are truthful", async () => {
  const h = harness({ active: [pendingInput("a", "guide"), pendingInput("typed")] });
  h.activeTurn.pendingInputs[1].commandKind = "compact";

  assert.equal(
    await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "a",
      delivery: "guide",
      traceContext: trace,
    }),
    "unchanged",
  );
  assert.equal(
    await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "typed",
      delivery: "guide",
      traceContext: trace,
    }),
    "not_guideable",
  );
  assert.equal(
    await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "missing",
      delivery: "guide",
      traceContext: trace,
    }),
    "missing",
  );

  const reserved = harness({ active: [pendingInput("r")], reserved: ["r"] });
  assert.equal(
    await setPendingInputDelivery.call(reserved.runtime, {
      pendingInputId: "r",
      delivery: "guide",
      traceContext: trace,
    }),
    "reserved",
  );

  const idle = harness({ held: [{ pendingInputId: "held", targetTurnId: "turn_old" }] });
  idle.runtime.activeTurn = undefined;
  assert.equal(
    await setPendingInputDelivery.call(idle.runtime, {
      pendingInputId: "held",
      delivery: "guide",
      traceContext: trace,
    }),
    "unchanged",
    "T-748: a finished turn has no guide lane; the message stays queued for the next turn (not an error)",
  );
});

test("T-748 G02/G03: a temporarily non-steerable turn accepts the guide intent as deferred", async () => {
  for (const [flag, expectedReason] of [
    ["steerable", "guide.turnNotSteerable"],
    ["permissionFullAccessPending", "guide.permissionPending"],
  ] as const) {
    const target = pendingInput("target");
    const h = harness({ active: [target] });
    if (flag === "steerable") h.activeTurn.steerable = false;
    else h.runtime.permissionFullAccessPending = true;

    const outcome = await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "target",
      delivery: "guide",
      traceContext: trace,
    });
    assert.equal(outcome, "changed", `${flag}: the operator's intent is accepted, not refused`);
    assert.equal(target.delivery, "guide", `${flag}: the item moves to the guide lane`);
    assert.equal(target.intent.admittedDelivery, "guide");
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].payload.deferReasonCode, expectedReason);
    assert.equal(
      hasInlineGuidePendingInput.call(h.runtime, h.activeTurn),
      false,
      `${flag}: deferred delivery is gated by the existing safe-boundary drain`,
    );

    // G05: once the boundary becomes safe the SAME durable item is deliverable
    // without another operator action.
    if (flag === "steerable") h.activeTurn.steerable = true;
    else h.runtime.permissionFullAccessPending = false;
    assert.equal(
      hasInlineGuidePendingInput.call(h.runtime, h.activeTurn),
      true,
      `${flag}: the deferred guide reaches the next safe boundary`,
    );
  }
});

test("T-748 G08/G09: a deferred guide falls back to the queue when the turn ends", async () => {
  const target = pendingInput("target");
  const h = harness({ active: [target] });
  h.activeTurn.steerable = false;
  h.runtime.fallbackPendingGuidesToQueue = fallbackPendingGuidesToQueue;

  assert.equal(
    await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "target",
      delivery: "guide",
      traceContext: trace,
    }),
    "changed",
  );
  const changed = await fallbackPendingGuidesToQueue.call(h.runtime, {
    activeTurn: h.activeTurn,
    events: h.events,
    reasonCode: "guide.noToolBoundary",
    traceContext: trace,
  });
  assert.equal(changed, 1);
  assert.equal(target.delivery, "queue", "the original message is preserved in the ordinary queue");
  assert.equal(target.intent.admittedDelivery, "queue");
  assert.equal(target.intent.fallbackReasonCode, "guide.noToolBoundary");
  assert.equal(
    h.events.some(
      (event) =>
        event.payload?.pendingInputId === "target" &&
        event.payload?.admittedDelivery === "queue" &&
        event.payload?.fallbackReasonCode === "guide.noToolBoundary",
    ),
    true,
    "the fallback is authoritative and replayable",
  );
});

test("T-738: an edit in flight fences the item out of the guide drain", async () => {
  const h = harness({ active: [pendingInput("a", "guide")] });
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), true);
  beginPendingInputEdit.call(h.runtime, "a");
  assert.equal(
    hasInlineGuidePendingInput.call(h.runtime, h.activeTurn),
    false,
    "the old revision cannot be consumed while the combined edit lands",
  );
  endPendingInputEdit.call(h.runtime, "a");
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), true);
});

test("T-738: returning a guide fences it out of the drain until persistence settles", async () => {
  const h = harness({ active: [pendingInput("a", "guide")] });
  h.runtime.appendEvent = async () => {
    assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), false);
    throw new Error("persistence failed");
  };

  await assert.rejects(setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "a",
    delivery: "queue",
    traceContext: trace,
  }), /persistence failed/);
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), true);
});

test("T-738: cancelling a guide keeps its neighbour after the preceding guide starts draining", async () => {
  const first = pendingInput("first", "guide");
  const target = pendingInput("target", "guide");
  const neighbour = pendingInput("neighbour", "guide");
  const h = harness({ active: [first, target, neighbour] });
  h.runtime.sessionStore = {
    settleSessionInput: async () => {
      assert.equal(h.activeTurn.pendingInputs.shift(), first);
      assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), false);
    },
  };

  assert.equal(await removePendingInputById.call(h.runtime, {
    pendingInputId: target.id,
    reason: "user_removed",
    traceContext: trace,
  }), true);
  assert.deepEqual(h.activeTurn.pendingInputs, [neighbour]);
  assert.equal(hasInlineGuidePendingInput.call(h.runtime, h.activeTurn), true);
});

test("T-738: a stale projection cannot cancel or redirect a guide that started draining", async () => {
  const h = harness({ held: [{
    pendingInputId: "a",
    targetTurnId: "turn_t738",
    intent: { admittedDelivery: "guide" },
  }] });
  h.runtime.pendingInputDrains = 1;

  assert.equal(await removePendingInputById.call(h.runtime, {
    pendingInputId: "a",
    reason: "user_removed",
    traceContext: trace,
  }), false);
  assert.equal(await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "a",
    delivery: "queue",
    traceContext: trace,
  }), "reserved");
  assert.deepEqual(h.events, []);
});
