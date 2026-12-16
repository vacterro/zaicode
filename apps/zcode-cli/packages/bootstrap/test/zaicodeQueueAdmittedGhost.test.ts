import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import {
  discardHeldPendingInputById,
  removePendingInputById,
  reservePendingInputById,
} from "../../core/src/runtime/methods/steering.js";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { inputIntentMetadata } from "../src/zcode-protocol-v4/commands/input-intent.js";
import { watchPromotedInputConsumption } from "../src/zcode-protocol-v4/commands/handlers/promotion-consumption-watch.js";

/**
 * Live 2026-12-15 17:33 (RESONIC_STUDY, sess_3aaf9c89…): a promotion started a turn
 * that failed at model_creation before persisting the user prompt. The queue row
 * was removed, the session_input row stayed admitted, and the Host re-seeded it
 * from the ledger into a projection the runtime no longer knew:
 *   - auto-drain: guard.queueItemReserved ("head owned by another dispatch") forever
 *   - delete: queue.dispositionUnknown -> "Sõnumi olekut ei saa veel kinnitada"
 */

const SESSION = "sess_ghost";
const trace = { traceId: "trace-ghost" } as any;

function ledgerRow(id: string, status = "admitted") {
  const sourceCommandId = id.replace(/^queue_/, "");
  const intent = {
    sourceCommandId,
    queueItemId: id,
    clientId: "client-1",
    kind: "sendText",
    admissionSeq: 1,
    admittedAt: 1_700_000_000_000,
    requestedDelivery: "queue",
    admittedDelivery: "queue",
  };
  return {
    id,
    sessionID: SESSION,
    kind: "sendText",
    delivery: "queue",
    admittedSequence: 1,
    status,
    payload: {
      text: "queued task",
      intent,
      conversationInputIntent: intent,
    },
  } as any;
}

function harness(options: {
  row?: any;
  held?: string[];
  messages?: any[];
  reserved?: Array<[string, string]>;
} = {}) {
  const events: any[] = [];
  const settled: any[] = [];
  const live = [...(options.held ?? [])];
  const runtime: any = {
    sessionId: SESSION,
    activeTurn: undefined,
    pendingInputReservations: new Map(options.reserved ?? []),
    pendingInputEdits: new Set<string>(),
    pendingInputDrains: 0,
    permissionFullAccessPending: false,
    logger: { debug() {}, info() {}, warn() {} },
    discardHeldPendingInputById,
    sessionStore: {
      getSessionInputById: async (id: string) =>
        options.row && options.row.id === id ? options.row : null,
      messages: async () => options.messages ?? [],
      markSessionInputPromoted: async (input: any) => {
        settled.push(["promoted", input]);
        if (options.row && options.row.id === input.id) options.row.status = "promoted";
      },
      settleSessionInput: async (input: any) => {
        settled.push(["settled", input]);
        if (options.row && options.row.id === input.id) options.row.status = input.status;
      },
    },
    rebuildProjection: async () => ({
      pendingSteerInputs: live.map((id) => ({ pendingInputId: id, targetTurnId: "turn_seed" })),
    }),
    appendEvent: async (event: any) => {
      events.push(event);
      const payload = event.payload as any;
      if (event.type === SessionEventType.TurnSteerQueued) {
        if (!live.includes(payload.pendingInputId)) live.push(payload.pendingInputId);
      }
      if (event.type === SessionEventType.TurnSteerDiscarded) {
        for (const id of payload.pendingInputIds ?? []) {
          const index = live.indexOf(id);
          if (index >= 0) live.splice(index, 1);
        }
      }
    },
  };
  return { runtime, events, settled, live };
}

test("queue ghost: a promotion adopts an admitted ledger row the runtime no longer projects", async () => {
  const id = "queue_cmd-adopt";
  const h = harness({ row: ledgerRow(id), held: [] });

  const reserved = await reservePendingInputById.call(h.runtime, {
    pendingInputId: id,
    reservationId: "res-1",
    traceContext: trace,
  });

  assert.equal(reserved, true, "the seeded row becomes reservable again");
  assert.equal(h.runtime.pendingInputReservations.get(id), "res-1");
  const queued = h.events.filter((event) => event.type === SessionEventType.TurnSteerQueued);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].payload.pendingInputId, id);
  assert.equal(queued[0].payload.input, "queued task");
  assert.equal(queued[0].payload.intent.queueItemId, id);
  assert.equal(queued[0].payload.delivery, "queue");
  assert.equal(
    h.events.at(-1).type,
    SessionEventType.TurnSteerDispatchChanged,
    "the reservation announces its own dispatch state after adoption",
  );
});

test("queue ghost: an already settled ledger row is never adopted again", async () => {
  const id = "queue_cmd-promoted";
  const h = harness({ row: ledgerRow(id, "promoted"), held: [] });

  const reserved = await reservePendingInputById.call(h.runtime, {
    pendingInputId: id,
    reservationId: "res-2",
    traceContext: trace,
  });

  assert.equal(reserved, false);
  assert.deepEqual(h.events, []);
  assert.equal(h.runtime.pendingInputReservations.size, 0);
});

test("queue ghost: a transcript user message settles the ledger instead of queueing a duplicate", async () => {
  const id = "queue_cmd-ran";
  const row = ledgerRow(id);
  const h = harness({
    row,
    held: [],
    messages: [{ info: { id: "msg_ran", role: "user", anchor: { sourceCommandId: "cmd-ran" } } }],
  });

  const reserved = await reservePendingInputById.call(h.runtime, {
    pendingInputId: id,
    reservationId: "res-3",
    traceContext: trace,
  });

  assert.equal(reserved, false, "the already-executed input is not queued a second time");
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.settled, [
    ["promoted", { id, sessionID: SESSION, promotedMessageID: "msg_ran" }],
  ]);
});

test("queue ghost: cancelling an admitted row the runtime no longer projects settles it cancelled", async () => {
  const id = "queue_cmd-cancel";
  const row = ledgerRow(id);
  const h = harness({ row, held: [] });

  const removed = await removePendingInputById.call(h.runtime, {
    pendingInputId: id,
    reason: "user_removed",
    traceContext: trace,
  });

  assert.equal(removed, true, "delete now succeeds instead of returning an unknown disposition");
  assert.equal(row.status, "cancelled");
  assert.deepEqual(h.settled, [
    ["settled", { id, sessionID: SESSION, status: "cancelled", reason: "user_removed" }],
  ]);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, SessionEventType.TurnSteerDiscarded);
  assert.deepEqual(h.events[0].payload.pendingInputIds, [id]);
  assert.equal(h.events[0].payload.reason, "user_removed");
});

test("queue ghost: a row reserved by another dispatch is still not cancellable", async () => {
  const id = "queue_cmd-owned";
  const h = harness({ row: ledgerRow(id), held: [], reserved: [[id, "other-reservation"]] });

  const removed = await removePendingInputById.call(h.runtime, {
    pendingInputId: id,
    reason: "user_removed",
    traceContext: trace,
  });

  assert.equal(removed, false);
  assert.equal(h.settled.length, 0);
  assert.deepEqual(h.events, []);
});

test("queue ghost: a promoted removal never cancels the ledger row", async () => {
  const id = "queue_cmd-promote";
  const row = ledgerRow(id);
  const h = harness({ row, held: [] });

  const removed = await removePendingInputById.call(h.runtime, {
    pendingInputId: id,
    reason: "promoted",
    traceContext: trace,
  });

  assert.equal(removed, false);
  assert.equal(row.status, "admitted");
  assert.deepEqual(h.settled, []);
  assert.deepEqual(h.events, []);
});

test("queue ghost: a promoted turn that ends unconsumed puts the input back and pauses the queue", async () => {
  const id = "queue_cmd-unconsumed";
  const calls: any = { adopted: [], autoDrain: [], mutations: [] };
  const host: any = {
    getSessionInputDisposition: async () => "admitted",
    logger: { info() {}, warn() {} },
    afterLegacyStateMutation: async (_record: unknown, reason: string) => {
      calls.mutations.push(reason);
    },
  };
  const record: any = {
    app: {
      sessionId: SESSION,
      runtime: {
        recoverAdmittedPendingInput: async (options: any) => {
          calls.adopted.push(options);
          return true;
        },
      },
      setQueueAutoDrain: async (autoDrain: boolean, options: any) => {
        calls.autoDrain.push([autoDrain, options]);
      },
    },
  };

  watchPromotedInputConsumption({
    host,
    record,
    queueItem: { queueItemId: id },
    completion: Promise.resolve(),
    traceContext: trace,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(calls.adopted.length, 1);
  assert.equal(calls.adopted[0].pendingInputId, id);
  assert.equal(calls.autoDrain.length, 1);
  assert.equal(calls.autoDrain[0][0], false);
  assert.equal(calls.autoDrain[0][1].pauseReason, "error");
  assert.equal(calls.autoDrain[0][1].pauseOrigin, "system");
  assert.equal(calls.autoDrain[0][1].pauseReasonCode, "promotion_failed");
  assert.deepEqual(calls.mutations, ["queue_promotion_unconsumed"]);
});

test("queue ghost: a consumed promotion leaves the queue and ledger untouched", async () => {
  let called = false;
  watchPromotedInputConsumption({
    host: {
      getSessionInputDisposition: async () => "promoted",
      logger: { info() {}, warn() {} },
    } as any,
    record: {
      app: {
        sessionId: SESSION,
        runtime: {},
        setQueueAutoDrain: async () => {
          called = true;
        },
      },
    } as any,
    queueItem: { queueItemId: "queue_cmd-ok" },
    completion: Promise.resolve(),
    traceContext: trace,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(called, false);
});


test("queue ghost: sendQueuedNow watches the started prompt and restores it when the turn ends unconsumed", async () => {
  const calls: any = { adopted: [], autoDrain: [], mutations: [] };
  const queueItems = new Map<string, any>();
  let promotingId: string | null = null;
  const runtime: any = {
    getPlanEnabled: () => false,
    getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
    setExecutionState: async () => undefined,
    getActiveForegroundExecutionId: () => undefined,
    stopActiveForegroundExecution: () => ({ kind: "idle" }),
    getActiveTurnInfo: () => undefined,
    acquireForegroundPromotionLease: () => ({ kind: "acquired", leaseId: "lease-1" }),
    releaseForegroundPromotionLease: () => undefined,
    recoverAdmittedPendingInput: async (options: any) => {
      calls.adopted.push(options);
      return true;
    },
  };
  const record: any = {
    app: {
      sessionId: SESSION,
      runtime,
      getMode: () => "build",
      getModel: () => "fixture:model",
      readTarget: async () => null,
      updateTargetStatus: async () => null,
      sendInput: async () => {
        // The started turn consumed the queue row before this handler's removal.
        if (promotingId) queueItems.delete(promotingId);
        return { kind: "started" };
      },
      reserveQueueItem: async () => true,
      releaseQueueItemReservation: async () => undefined,
      markQueueItemPromoting: async (id: string) => {
        promotingId = id;
        return true;
      },
      removeQueueItem: async () => true,
      setQueueAutoDrain: async (autoDrain: boolean, options: any) => {
        calls.autoDrain.push([autoDrain, options]);
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-send" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: (_sessionId: string, queueItemId: string) => queueItems.get(queueItemId) ?? null,
    getQueueLength: () => queueItems.size,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async (_record: unknown, reason: string) => {
      calls.mutations.push(reason);
    },
    getSessionInputDisposition: async () => "admitted",
    logger: { info() {}, warn() {} },
  };
  const commandId = "cmd-send";
  const envelope = {
    commandId,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendText",
    payload: { text: "queued task" },
    issuedAt: 1,
  };
  const intent = inputIntentMetadata(envelope as any, {
    text: "queued task",
    requestedDelivery: "queue",
  });
  const item = {
    queueItemId: intent.queueItemId,
    sourceCommandId: intent.sourceCommandId,
    clientId: intent.clientId,
    kind: intent.kind,
    text: "queued task",
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: intent.admissionSeq, queuePosition: 0 },
    admittedAt: intent.admittedAt,
    provenance: intent.provenance,
  };
  queueItems.set(item.queueItemId, item);

  await (NATIVE_HANDLERS as any).sendQueuedNow(
    host,
    {
      commandId: `auto-sendText-1-${item.queueItemId}`,
      clientId: "v4-auto-drain",
      sessionId: SESSION,
      type: "sendQueuedNow",
      payload: { queueItemId: item.queueItemId },
      issuedAt: 900,
      baseRevision: 0,
    },
    undefined,
    { autoDrainPromotion: true },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(calls.adopted.length, 1, "the watcher re-adopts the unconsumed ledger row");
  assert.equal(calls.adopted[0].pendingInputId, item.queueItemId);
  assert.equal(calls.autoDrain.length, 1, "the queue is held instead of spinning");
  assert.equal(calls.autoDrain[0][0], false);
  assert.equal(calls.autoDrain[0][1].pauseReasonCode, "promotion_failed");
  assert.ok(calls.mutations.includes("queue_promotion_unconsumed"));
});

test("queue ghost: an admitted row is the active turn's own pre-persist input, not a ghost", async () => {
  const id = "queue_cmd-running";
  const row = ledgerRow(id);
  const reserve = harness({ row, held: [] });
  reserve.runtime.activeTurn = { turnId: "turn_1", inputId: "cmd-running", pendingInputs: [] };
  assert.equal(
    await reservePendingInputById.call(reserve.runtime, {
      pendingInputId: id,
      reservationId: "res-running",
      traceContext: trace,
    }),
    false,
    "reserve never adopts a duplicate of the active turn's input",
  );
  assert.deepEqual(reserve.events, []);

  const cancel = harness({ row, held: [] });
  cancel.runtime.activeTurn = { turnId: "turn_1", inputId: "cmd-running", pendingInputs: [] };
  assert.equal(
    await removePendingInputById.call(cancel.runtime, {
      pendingInputId: id,
      reason: "user_removed",
      traceContext: trace,
    }),
    false,
    "cancel refuses while that input is the active turn",
  );
  assert.equal(row.status, "admitted");
  assert.deepEqual(cancel.events, []);
  assert.deepEqual(cancel.settled, []);
});
