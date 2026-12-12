// Run: node --import tsx --test test/zaicodeT804CtrlEnterQueue.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { inputIntentMetadata } from "../src/zcode-protocol-v4/commands/input-intent.js";
import {
  AUTO_DRAIN_RESERVED_RETRY_LIMIT,
  decideAutoDrainFailure,
  type AutoDrainReservedConflicts,
} from "../src/zcode-protocol-v4/queue-auto-drain.js";

// T-804 (SRC-611): after an ordinary Ctrl+Enter the queue row read "Järjekord
// peatati, sest vastus ebaõnnestus · guard.queueItemReserved" and every later
// message waited behind it. The Host log (2026-12-12 07:08) showed two auto-drain
// pauses of turns that actually ran:
//  - guard.queueItemReserved: the Ctrl+Enter admission was still in flight when
//    the auto-drain seeded its ledger row as the queue head and tried to promote
//    it; the admission owned it and started its own turn 400 ms later;
//  - fault.command.queuePromotionCommitFailed: the promoted turn started and
//    promoted its own input before the removal, which then found nothing.

const SESSION = "s-t804";

function subject(options: { removeResult: boolean; itemLeavesQueueOnStart: boolean }): any {
  const counters = { sent: 0, removed: 0, released: 0 };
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
        counters.sent += 1;
        // The started turn promotes its own input (SessionInputPromoted), which
        // removes the projection row before sendQueuedNow commits the removal.
        if (options.itemLeavesQueueOnStart && promotingId) queueItems.delete(promotingId);
        return { kind: "started" };
      },
      reserveQueueItem: async () => true,
      releaseQueueItemReservation: async () => {
        counters.released += 1;
      },
      markQueueItemPromoting: async (id: string) => {
        promotingId = id;
        return true;
      },
      removeQueueItem: async () => {
        counters.removed += 1;
        return options.removeResult;
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-t804" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: (_sessionId: string, queueItemId: string) => queueItems.get(queueItemId) ?? null,
    getQueueLength: () => queueItems.size,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
  };
  return { counters, host, queueItems, record };
}

function queuedSendText(s: any, commandId: string, text: string): any {
  const envelope = {
    commandId,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendText",
    payload: { text },
    issuedAt: 1,
  };
  const intent = inputIntentMetadata(envelope as any, { text, requestedDelivery: "queue" });
  const item = {
    queueItemId: intent.queueItemId,
    sourceCommandId: intent.sourceCommandId,
    clientId: intent.clientId,
    kind: intent.kind,
    text,
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: intent.admissionSeq, queuePosition: 0 },
    admittedAt: intent.admittedAt,
    provenance: intent.provenance,
  };
  s.queueItems.set(item.queueItemId, item);
  return item;
}

function autoDrainPromote(s: any, queueItemId: string): Promise<unknown> {
  return (NATIVE_HANDLERS as any).sendQueuedNow(
    s.host,
    {
      commandId: `auto-sendText-1-${queueItemId}`,
      clientId: "v4-auto-drain",
      sessionId: SESSION,
      type: "sendQueuedNow",
      payload: { queueItemId },
      issuedAt: 900,
      baseRevision: 0,
    },
    undefined,
    { autoDrainPromotion: true },
  );
}

test("T-804: a promotion whose own turn already took the item off the queue is committed, not a fault", async () => {
  const s = subject({ removeResult: false, itemLeavesQueueOnStart: true });
  const item = queuedSendText(s, "cmd-t804-1", "Также не пакует проекты.");
  await autoDrainPromote(s, item.queueItemId);
  assert.equal(s.counters.sent, 1, "the queued message started");
  assert.equal(s.counters.removed, 1, "the removal was attempted once");
  assert.equal(s.queueItems.has(item.queueItemId), false);
});

test("T-804: a removal that fails while the item is still queued remains a commit fault", async () => {
  const s = subject({ removeResult: false, itemLeavesQueueOnStart: false });
  const item = queuedSendText(s, "cmd-t804-2", "still here");
  await assert.rejects(autoDrainPromote(s, item.queueItemId), (error: any) => {
    assert.equal(error.reasonCode, "fault.command.queuePromotionCommitFailed");
    return true;
  });
  assert.equal(s.counters.released, 0, "a started promotion never releases its reservation");
});

test("T-804: the auto-drain re-evaluates a head another dispatch owns instead of pausing the queue", () => {
  const conflicts: AutoDrainReservedConflicts = new Map();
  const reserved = { sessionId: SESSION, queueItemId: "q-1", reasonCode: "guard.queueItemReserved" };
  for (let pass = 1; pass <= AUTO_DRAIN_RESERVED_RETRY_LIMIT; pass += 1) {
    assert.deepEqual(decideAutoDrainFailure(conflicts, reserved), {
      action: "retry",
      consecutiveReservedConflicts: pass,
    });
  }
  assert.equal(
    decideAutoDrainFailure(conflicts, reserved).action,
    "pause",
    "a reservation stuck past the limit is still reported",
  );
  assert.equal(conflicts.has(SESSION), false, "reporting it starts a fresh count");
});

test("T-804: a new head starts its own count, other sessions keep theirs", () => {
  const conflicts: AutoDrainReservedConflicts = new Map();
  const code = "guard.queueItemReserved";
  for (let pass = 0; pass < 5; pass += 1) {
    decideAutoDrainFailure(conflicts, { sessionId: SESSION, queueItemId: "q-1", reasonCode: code });
  }
  decideAutoDrainFailure(conflicts, { sessionId: "other", queueItemId: "q-9", reasonCode: code });
  assert.deepEqual(
    decideAutoDrainFailure(conflicts, { sessionId: SESSION, queueItemId: "q-2", reasonCode: code }),
    { action: "retry", consecutiveReservedConflicts: 1 },
  );
  assert.deepEqual(conflicts.get("other"), { queueItemId: "q-9", count: 1 });
});

test("T-804: every other auto-drain failure still pauses the queue and clears the count", () => {
  const conflicts: AutoDrainReservedConflicts = new Map();
  decideAutoDrainFailure(conflicts, {
    sessionId: SESSION,
    queueItemId: "q-1",
    reasonCode: "guard.queueItemReserved",
  });
  for (const reasonCode of [
    "fault.command.queuePromotionCommitFailed",
    "guard.recognizedContinueOperatorAuthorizationRequired",
    "promotion_failed",
  ]) {
    assert.equal(
      decideAutoDrainFailure(conflicts, { sessionId: SESSION, queueItemId: "q-1", reasonCode }).action,
      "pause",
      reasonCode,
    );
    assert.equal(conflicts.has(SESSION), false);
  }
});
