import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { preemptActiveTurnAndWait } from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";
import { inputIntentMetadata } from "../src/zcode-protocol-v4/commands/input-intent.js";

// T-620 §5 / SAIHANDOFF-29 §18: a TECHNICAL preemption (startNow, Suuna
// `sendQueuedNow`, internal recovery) must stop the current execution attempt
// and nothing else. The durable goal intent stays ACTIVE — a persisted PAUSED
// used as a temporary mutex survives a crash and parks the goal forever.
//
// These drive the production barrier and the real `sendQueuedNow` handler
// against a real target row, and read the persisted target afterwards. They are
// behavioural oracles, not source-string assertions.

const SESSION = "s-preempt-1";

function subject(): any {
  const goal: any = {
    sessionID: SESSION,
    targetID: "t-A",
    objective: "keep the widget shipping",
    summaryTitle: null,
    status: "active",
    tokenBudget: null,
    tokensUsed: 1,
    timeUsedSeconds: 1,
    time: { created: 1, updated: 2 },
  };
  const counters = { status: 0, sent: 0, removed: 0, reserved: 0 };
  const statusWrites: any[] = [];
  const queueItems = new Map<string, any>();
  const record: any = {
    app: {
      sessionId: SESSION,
      getMode: () => "build",
      getModel: () => "fixture:model",
      runtime: {
        getPlanEnabled: () => false,
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        setExecutionState: async () => undefined,
        getActiveForegroundExecutionId: () => undefined,
        acquireForegroundPromotionLease: () => ({ kind: "acquired", leaseId: "lease-1" }),
        releaseForegroundPromotionLease: () => undefined,
      },
      readTarget: async () => goal,
      updateTargetStatus: async (status: string, origin?: string) => {
        counters.status += 1;
        statusWrites.push({ status, origin: origin ?? null });
        goal.status = status;
        return goal;
      },
      sendInput: async () => {
        counters.sent += 1;
        return { kind: "started" };
      },
      reserveQueueItem: async () => {
        counters.reserved += 1;
        return true;
      },
      releaseQueueItemReservation: async () => undefined,
      markQueueItemPromoting: async () => true,
      removeQueueItem: async () => {
        counters.removed += 1;
        return true;
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-preempt" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: (_sessionId: string, queueItemId: string) => queueItems.get(queueItemId) ?? null,
    getQueueLength: () => queueItems.size,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
  };
  return { counters, goal, host, queueItems, record, statusWrites };
}

/** A live foreground attempt owned by Bootstrap, released when it is aborted. */
function runningAttempt(s: any): void {
  s.record.activeAbortController = {
    signal: { aborted: false },
    abort: () => {
      s.record.activeAbortController = undefined;
    },
  };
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

const ORACLE = (s: any, label: string) => {
  assert.equal(s.goal.status, "active", `${label}: the goal intent is still ACTIVE`);
  assert.equal(s.goal.targetID, "t-A", `${label}: the goal identity is unchanged`);
  assert.equal(s.counters.status, 0, `${label}: no durable goal status write happened`);
  assert.deepEqual(s.statusWrites, [], `${label}: no operator/system pause was recorded`);
};

test("§5.1: the production preemption barrier stops the attempt without pausing the goal", async () => {
  const s = subject();
  runningAttempt(s);

  const stopped = await preemptActiveTurnAndWait(s.host, s.record, {
    abortMessage: "v4 sendText startNow preempts active turn",
    preserveQueueAutoDrainOnCancel: true,
  });

  assert.equal(stopped, false, "no Core foreground execution was running");
  assert.equal(s.record.activeAbortController, undefined, "the attempt was aborted and released");
  ORACLE(s, "barrier");
});

test("§5.2: Suuna (sendQueuedNow) promotes the selected input and keeps the same goal active", async () => {
  const s = subject();
  runningAttempt(s);
  const item = queuedSendText(s, "cmd-suuna-1", "continue with the next step");

  await (NATIVE_HANDLERS as any).sendQueuedNow(s.host, {
    commandId: "promote-suuna-1",
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendQueuedNow",
    payload: { queueItemId: item.queueItemId },
    issuedAt: 900,
    baseRevision: 1,
    baseLogEpoch: "e",
  });

  assert.equal(s.counters.sent, 1, "the selected input really started a new attempt");
  assert.equal(s.counters.removed, 1, "the promoted item left the queue");
  ORACLE(s, "suuna");
});
