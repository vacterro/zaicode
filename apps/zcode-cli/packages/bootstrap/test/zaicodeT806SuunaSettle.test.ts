// Run: node --import tsx --test test/zaicodeT806SuunaSettle.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import {
  ACTIVE_TURN_SETTLE_TIMEOUT_MS,
  preemptActiveTurnAndWait,
} from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";
import { inputIntentMetadata } from "../src/zcode-protocol-v4/commands/input-intent.js";
import { computeAvailability } from "../src/zcode-protocol-v4/projection-state.js";

// T-806 (SRC-613): "Suuna pole rakendatud: activePrompt.turn_not_steerable: Core
// prompt admission rejected: turn_not_steerable". Suuna (sendQueuedNow) stops
// the current execution and then admits the queued input with requireIdle. The
// Core turn record can outlive its foreground execution (a stream that honours
// the abort late, the T-780 grace release), and the idle admission refused the
// promoted input while it was still there. The preemption barrier now waits for
// the turn to settle, bounded.

const SESSION = "s-t806";

function subject(turnSettlesAfterMs: number | null): any {
  let activeTurn: { turnId: string } | undefined;
  const counters = { sent: 0, rejected: 0, removed: 0 };
  const queueItems = new Map<string, any>();
  const runtime: any = {
    getPlanEnabled: () => false,
    getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
    setExecutionState: async () => undefined,
    // The foreground execution is released at once; the turn record lingers.
    getActiveForegroundExecutionId: () => undefined,
    stopActiveForegroundExecution: () => {
      if (!activeTurn) return { kind: "idle" };
      if (turnSettlesAfterMs !== null) {
        setTimeout(() => {
          activeTurn = undefined;
        }, turnSettlesAfterMs);
      }
      return { kind: "stopped", foregroundExecutionId: "fg-1" };
    },
    getActiveTurnInfo: () =>
      activeTurn ? { kind: "prompt", queueLength: 0, steerable: true, turnId: activeTurn.turnId } : undefined,
    acquireForegroundPromotionLease: ({ mode }: { mode: string }) =>
      mode === "idle-only" && activeTurn ? { kind: "busy" } : { kind: "acquired", leaseId: "lease-1" },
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
      // Core admission with requireIdle: a live turn record refuses the input.
      sendInput: async (_input: unknown, options: { requireIdle?: boolean }) => {
        if (options?.requireIdle && activeTurn) {
          counters.rejected += 1;
          return { kind: "rejected", reason: "turn_not_steerable", activeTurnId: activeTurn.turnId };
        }
        counters.sent += 1;
        return { kind: "started" };
      },
      reserveQueueItem: async () => true,
      releaseQueueItemReservation: async () => undefined,
      markQueueItemPromoting: async () => true,
      removeQueueItem: async () => {
        counters.removed += 1;
        return true;
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-t806" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: (_sessionId: string, queueItemId: string) => queueItems.get(queueItemId) ?? null,
    getQueueLength: () => queueItems.size,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
  };
  return {
    counters,
    host,
    queueItems,
    record,
    runtime,
    startTurn: () => {
      activeTurn = { turnId: "turn-1" };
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

function suuna(s: any, queueItemId: string, idleOnly?: boolean): Promise<unknown> {
  return (NATIVE_HANDLERS as any).sendQueuedNow(s.host, {
    commandId: "promote-t806",
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendQueuedNow",
    payload: { queueItemId, idleOnly },
    issuedAt: 900,
    baseRevision: 1,
    baseLogEpoch: "e",
  });
}

test("T-806: the preemption barrier waits until the Core turn record settles", async () => {
  const s = subject(150);
  s.startTurn();
  const started = Date.now();
  const stopped = await preemptActiveTurnAndWait(s.host, s.record, {
    abortMessage: "v4 sendQueuedNow preempts active turn",
    preserveQueueAutoDrainOnCancel: true,
  });
  assert.equal(stopped, true);
  assert.equal(s.runtime.getActiveTurnInfo(), undefined, "returns only after the turn record is gone");
  assert.ok(Date.now() - started >= 100, "it actually waited for the late settlement");
});

test("send now is available for a held idle row and remains blocked during compaction", () => {
  const held = {
    phase: "completedInterrupted",
    goalStatus: "paused",
    compacting: false,
    goalVerifying: false,
    queueLength: 1,
    autoDrain: false,
  } as const;
  const idleAvailability = computeAvailability(held);
  assert.equal(idleAvailability.sendQueuedWhenIdle?.allowed, true);
  assert.equal(idleAvailability.sendQueuedNow.allowed, false, "older clients keep the running-turn guard");
  assert.equal(computeAvailability({ ...held, compacting: true }).sendQueuedWhenIdle?.allowed, false);
  assert.equal(computeAvailability({ ...held, phase: "running" }).sendQueuedWhenIdle, undefined);
});

test("a running turn can win the race with an idle-only send without being interrupted", async () => {
  const s = subject(1);
  s.startTurn();
  const item = queuedSendText(s, "cmd-idle-race", "keep this input pending");
  await assert.rejects(suuna(s, item.queueItemId, true));
  assert.ok(s.runtime.getActiveTurnInfo());
  assert.equal(s.counters.sent, 0);
  assert.equal(s.counters.removed, 0);
});

test("T-806: Suuna promotes the queued input when the stopped turn settles late", async () => {
  const s = subject(150);
  s.startTurn();
  const item = queuedSendText(s, "cmd-t806-1", "Также не пакует проекты.");
  await suuna(s, item.queueItemId);
  assert.equal(s.counters.rejected, 0, "no turn_not_steerable refusal reaches the operator");
  assert.equal(s.counters.sent, 1, "the selected input started");
  assert.equal(s.counters.removed, 1, "the promoted item left the queue");
});

test("T-806: a turn that never settles does not hang Suuna beyond the bounded wait", async () => {
  const s = subject(null);
  s.startTurn();
  const item = queuedSendText(s, "cmd-t806-2", "next");
  const started = Date.now();
  await assert.rejects(suuna(s, item.queueItemId));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= ACTIVE_TURN_SETTLE_TIMEOUT_MS - 100, "it waited for the settle window");
  assert.ok(elapsed < ACTIVE_TURN_SETTLE_TIMEOUT_MS + 3_000, "and no longer");
  assert.equal(s.counters.sent, 0);
});
