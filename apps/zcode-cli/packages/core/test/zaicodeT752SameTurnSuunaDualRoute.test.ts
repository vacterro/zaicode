import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { drainInlineGuideForNextRequest } from "../src/runtime/methods/turn-guide-drain.js";
import { finishModelStepWithoutToolCalls } from "../src/runtime/methods/turn-stop.js";
import {
  beginPendingInputEdit,
  endPendingInputEdit,
  setPendingInputDelivery,
} from "../src/runtime/methods/queue-delivery.js";
import {
  drainPendingInput,
  fallbackPendingGuidesToQueue,
  hasInlineGuidePendingInput,
  removePendingInputById,
} from "../src/runtime/methods/steering.js";
import { TurnMachineImpl } from "../src/runtime/deps.js";
import { createTurnState } from "../src/agent/turn-state.js";

/**
 * T-752 / MODE2-40 §7: Verify BOTH legitimate Suuna routes separately:
 *
 * Route A: A safe model-step boundary exists inside the active turn (after a tool
 * batch or at a text-only step boundary). The guide enters the next provider
 * request inside the SAME turn identity without Stop/preemption and without
 * consuming ordinary queued items ahead of it.
 *
 * Route B: The turn naturally completes before a safe boundary (non-steerable /
 * stop boundary). The guide falls back cleanly to ordinary next-turn queueing
 * without being lost and without failing with `not_steerable`.
 *
 * Edit and cancel remain available until authoritative consumption.
 */

const trace = { traceId: "trace-t752-suuna", sessionId: "sess_t752", turnId: "turn_original" } as any;

function makePendingInput(id: string, text: string, delivery: "queue" | "guide" = "queue") {
  return {
    id,
    input: text,
    queuedAt: new Date(1_700_000_000_000),
    traceId: "trace-t752-suuna",
    queryId: `query-${id}`,
    delivery,
    turnId: "turn_original",
    intent: {
      sourceCommandId: `cmd-${id}`,
      queueItemId: id,
      clientId: "ui-client",
      kind: "sendText" as const,
      text,
      admissionSeq: 1,
      admittedAt: 1_700_000_000_000,
      requestedDelivery: delivery,
      admittedDelivery: delivery,
      queuePosition: 0,
    },
  };
}

function createTurnHarness(options: {
  steerable?: boolean;
  pendingInputs: any[];
  automationCreateLimitReached?: boolean;
}) {
  const events: any[] = [];
  const persistedPrompts: Array<{ text: string; meta: any }> = [];
  const messageHistoryEntries: any[] = [];

  const activeTurn: any = {
    kind: "regular",
    steerable: options.steerable ?? true,
    turnId: "turn_original",
    traceContext: trace,
    goalStateChangeReminderDeferralOpen: false,
    pendingInputs: options.pendingInputs,
  };

  const runtime: any = {
    sessionId: "sess_t752",
    workingDirectory: "",
    config: { mode: "code", planEnabled: false },
    activeTurn,
    pendingInputReservations: new Map(),
    pendingInputEdits: new Set<string>(),
    pendingInputDrains: 0,
    permissionFullAccessPending: false,
    queueExternalDrainActive: false,
    artifactStore: undefined,
    fileSystemPort: undefined,
    imageProcessorPort: undefined,
    logger: { debug() {}, info() {}, warn() {} },
    messageHistory: {
      addEntries(entries: any[]) {
        messageHistoryEntries.push(...entries);
      },
      getMessageCount() {
        return messageHistoryEntries.length;
      },
    },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => {
      events.push(event);
    },
    persistPart: async () => undefined,
    persistUserPrompt: async (
      _messageId: string,
      text: string,
      _attachments: unknown,
      _trace: unknown,
      meta: unknown,
    ) => {
      persistedPrompts.push({ text, meta });
    },
    persistAssistantMessage: async () => true,
    runStopHooks: async () => ({ decision: "allow", additionalContexts: [] }),
    shouldContinueAfterStopHooks: () => false,
    hasInlineGuidePendingInput,
    drainPendingInput,
    fallbackPendingGuidesToQueue,
    rebuildProjection: async () => ({ pendingSteerInputs: [] }),
  };

  const initialState = createTurnState(
    "turn_original" as any,
    "sess_t752" as any,
    "trace-t752-suuna" as any,
    "initial prompt",
  );
  const startedState = new TurnMachineImpl(initialState).start();
  const callingState = new TurnMachineImpl(startedState).startModelRequest("test-model", []);
  const receivedState = new TurnMachineImpl(callingState).receiveModelResponse("step 1 done");
  const turnMachine = new TurnMachineImpl(receivedState);

  const state: any = {
    activeTurn,
    events,
    turnTraceContext: trace,
    turnAbortSignal: new AbortController().signal,
    model: { provider: "test", model: "test-model" },
    modelSelectionScope: "execution",
    modelResponse: "step 1 done",
    toolCallCount: 1,
    stopHookContinuationCount: 0,
    automationCreateLimitReached: options.automationCreateLimitReached === true,
    currentUserMessageId: "msg_initial",
    turnMachine,
    turnRequestState: {
      entries: [],
      outputTokenContinuations: 0,
    },
    modelHistoryRounds: 0,
    drainedSteerForNextRequest: undefined,
    repeatedToolCallSignature: undefined,
    repeatedToolCallStreakCount: 0,
  };

  return { runtime, activeTurn, state, events, persistedPrompts, messageHistoryEntries };
}

test("T-752 D1 (Route A - tool boundary): Suuna guide enters next provider request in SAME turn without disturbing earlier queue item", async () => {
  const ordinary = makePendingInput("q_ordinary", "run this on the next turn", "queue");
  const steered = makePendingInput("q_suuna", "focus on auth.ts first", "queue");
  const h = createTurnHarness({ steerable: true, pendingInputs: [ordinary, steered] });

  // Operator presses Suuna on the second item while the turn is active
  const promoted = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "q_suuna",
    delivery: "guide",
    expectedTurnId: "turn_original" as any,
    traceContext: trace,
  });
  assert.equal(promoted, "changed");

  // Simulate safe tool-batch completion boundary calling drainInlineGuideForNextRequest
  const drained = await drainInlineGuideForNextRequest(h.runtime, h.state);
  assert.equal(drained, true, "safe boundary must consume the Suuna guide inline");

  // Same turn identity preserved; no Stop or preemption occurred
  assert.equal(h.state.activeTurn.turnId, "turn_original");
  assert.equal(h.state.turnAbortSignal.aborted, false);

  // Guide entered next provider request entries and persisted as steerDelivery=guide
  assert.equal(h.state.turnRequestState.entries.length, 1);
  assert.equal(h.messageHistoryEntries.length, 1);
  assert.equal(h.persistedPrompts.length, 1);
  assert.equal(h.persistedPrompts[0]!.text, "focus on auth.ts first");
  assert.equal(h.persistedPrompts[0]!.meta.steerDelivery, "guide");
  assert.equal(h.persistedPrompts[0]!.meta.sessionInputId, "q_suuna");

  // Ordinary queued item ahead of it stayed untouched for the next turn
  assert.deepEqual(
    h.activeTurn.pendingInputs.map((i: any) => i.id),
    ["q_ordinary"],
  );
  assert.equal(h.activeTurn.pendingInputs[0].delivery, "queue");
});

test("T-752 D2 (Route A - text-only step boundary): finishModelStepWithoutToolCalls drains Suuna guide and continues SAME turn", async () => {
  const steered = makePendingInput("q_suuna_text", "also check edge case X", "queue");
  const h = createTurnHarness({ steerable: true, pendingInputs: [steered] });

  assert.equal(
    await setPendingInputDelivery.call(h.runtime, {
      pendingInputId: "q_suuna_text",
      delivery: "guide",
      traceContext: trace,
    }),
    "changed",
  );

  // Step finishes text-only while steerable: must drain guide and return "continue" in the SAME turn
  const flow = await finishModelStepWithoutToolCalls.call(h.runtime, h.state, {
    assistantPersistenceAnchor: { persisted: true, messageId: "asst_1" } as any,
    assistantCreatedAt: new Date(1_700_000_001_000),
    assistantMessageId: "asst_1" as any,
    modelTraceContext: trace,
    result: { text: "intermediate answer", finishReason: "stop", usage: {} } as any,
  });

  assert.equal(flow, "continue", "text-only safe boundary must continue the SAME turn with the guide");
  assert.equal(h.state.activeTurn.turnId, "turn_original");
  assert.equal(h.state.turnRequestState.entries.length, 2, "assistant step + inline user guide");
  assert.equal(h.state.turnRequestState.entries[0]?.message?.role, "assistant");
  assert.equal(h.state.turnRequestState.entries[1]?.message?.role, "user");
  assert.equal(h.persistedPrompts[0]!.text, "also check edge case X");
  assert.equal(h.persistedPrompts[0]!.meta.steerDelivery, "guide");
  assert.equal(h.activeTurn.pendingInputs.length, 0);
});

test("T-752 D3 (Route B - natural turn completion before safe boundary): deferred Suuna guide falls back to next-turn queue without loss", async () => {
  const steered = makePendingInput("q_suuna_deferred", "follow up after this turn", "queue");
  const h = createTurnHarness({ steerable: false, pendingInputs: [steered] });

  // Suuna on a non-steerable turn is accepted as deferred, never refused with not_steerable
  const accepted = await setPendingInputDelivery.call(h.runtime, {
    pendingInputId: "q_suuna_deferred",
    delivery: "guide",
    traceContext: trace,
  });
  assert.equal(accepted, "changed");
  assert.equal(steered.delivery, "guide");

  // Turn completes naturally without ever becoming steerable
  const flow = await finishModelStepWithoutToolCalls.call(h.runtime, h.state, {
    assistantPersistenceAnchor: { persisted: true, messageId: "asst_2" } as any,
    assistantCreatedAt: new Date(1_700_000_002_000),
    assistantMessageId: "asst_2" as any,
    modelTraceContext: trace,
    result: { text: "final answer", finishReason: "stop", usage: {} } as any,
  });

  assert.equal(flow, "break", "turn completes naturally without interrupting productive work");
  assert.equal(h.persistedPrompts.length, 0, "guide was not forcibly injected into a non-steerable turn");
  assert.equal(h.activeTurn.pendingInputs.length, 1, "message was NOT lost");
  assert.equal(steered.delivery, "queue", "fell back cleanly to next-turn ordinary queue");
  assert.equal(steered.intent.fallbackReasonCode, "guide.noToolBoundary");
  assert.equal(
    h.events.some(
      (e) =>
        e.type === SessionEventType.TurnSteerDeliveryChanged &&
        e.payload?.pendingInputId === "q_suuna_deferred" &&
        e.payload?.admittedDelivery === "queue" &&
        e.payload?.fallbackReasonCode === "guide.noToolBoundary",
    ),
    true,
  );
});

test("T-752 D4: edit and cancel remain honored right up until authoritative consumption", async () => {
  const steered = makePendingInput("q_suuna_mut", "draft guidance", "guide");
  const h = createTurnHarness({ steerable: true, pendingInputs: [steered] });

  // While editing is in flight, drainInlineGuideForNextRequest must NOT consume the old draft
  beginPendingInputEdit.call(h.runtime, "q_suuna_mut");
  assert.equal(await drainInlineGuideForNextRequest(h.runtime, h.state), false);
  steered.input = "updated guidance";
  endPendingInputEdit.call(h.runtime, "q_suuna_mut");

  // Cancelling before drain removes it completely so nothing is drained
  const removed = await removePendingInputById.call(h.runtime, {
    pendingInputId: "q_suuna_mut",
    reason: "user_removed",
    traceContext: trace,
  });
  assert.equal(removed, true);
  assert.equal(await drainInlineGuideForNextRequest(h.runtime, h.state), false);
  assert.equal(h.persistedPrompts.length, 0);
});
