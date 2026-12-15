// Run: node --import tsx --test test/zaicodeT850PromotionCommitRetry.test.ts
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

function subject(options: { removeResult: boolean | boolean[]; itemLeavesQueueOnStart: boolean }): any {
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
        const results = options.removeResult;
        return Array.isArray(results) ? (results[counters.removed - 1] ?? false) : results;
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

// T-850 (X-2 13): the promotion commit removes the started item with its own reservation. Core refuses
// that removal while an inline drain or an edit is in flight; a refusal then left the row "promoting"
// for good, holding every message behind it. A refusal is retried briefly before it is a fault.

test("T-850: a removal refused once by an in-flight drain commits on the retry", async () => {
  const s = subject({ removeResult: [false, true], itemLeavesQueueOnStart: false });
  const item = queuedSendText(s, "cmd-t850-1", "after a busy moment");
  await autoDrainPromote(s, item.queueItemId);
  assert.equal(s.counters.sent, 1, "the message started once");
  assert.equal(s.counters.removed, 2, "the removal was retried with the same reservation");
  assert.equal(s.counters.released, 0, "a started promotion never releases its reservation");
});

test("T-850: a removal that keeps failing is still a commit fault, after a bounded number of tries", async () => {
  const s = subject({ removeResult: false, itemLeavesQueueOnStart: false });
  const item = queuedSendText(s, "cmd-t850-2", "still here");
  const started = Date.now();
  await assert.rejects(autoDrainPromote(s, item.queueItemId), (error: any) => {
    assert.equal(error.reasonCode, "fault.command.queuePromotionCommitFailed");
    return true;
  });
  assert.equal(s.counters.sent, 1, "the message was never started twice");
  assert.ok(s.counters.removed > 1 && s.counters.removed <= 10, `tries: ${s.counters.removed}`);
  assert.ok(Date.now() - started < 3000, "the fault is reported within the command budget");
});
