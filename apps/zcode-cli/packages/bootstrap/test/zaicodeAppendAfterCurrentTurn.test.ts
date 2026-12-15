import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionFlowHandlers } from "../src/zcode-protocol-v4/commands/handlers/session-flow.js";

// SAIHANDOFF MODE 2 P0 / APPEND_AFTER_CURRENT_TURN (T-579).
//
// The operator's mid-turn addition must reach the Host as a DEFERRED input:
// the Host admits it now, the current turn keeps running, and the delivery
// waits for the next turn boundary. The forbidden alternative is the
// stop-current-turn-then-resend shape, which is what a preemptive `startNow`
// does. These cases drive the real `sendText` handler and read the exact
// delivery it hands to Core, plus the preemption side effects it may or may
// not cause.
//
// `sendInput` is the boundary of this test: Core's own admission decides the
// lane from the options below (`queueDelivery: "guide"` or its absence), and
// Core's inline drain skips the deferred lane
// (see core/test/zaicodeAppendAfterCurrentTurn.test.ts).

const SESSION = "s-append";

interface Subject {
  readonly deliveries: Array<{ text: string; options: any }>;
  readonly preemptions: string[];
  readonly autoDrainWrites: boolean[];
  readonly host: any;
  readonly record: any;
}

function subject(routingMode: "startNow" | "enqueue" | "guide" | "choice"): Subject {
  const deliveries: Array<{ text: string; options: any }> = [];
  const preemptions: string[] = [];
  const autoDrainWrites: boolean[] = [];
  const record: any = {
    app: {
      sessionId: SESSION,
      getMode: () => "build",
      getPlanEnabled: () => false,
      runtime: {
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        // An ordinary append must never reach this: it is the stop-shaped
        // preemption the operator's request forbids.
        stopActiveForegroundExecution: (options: any) => {
          preemptions.push(options.reason);
          return { kind: "stopped", foregroundExecutionId: "fg-1" };
        },
        getActiveForegroundExecutionId: () => undefined,
        hasActiveOrQueuedTurnWork: () => true,
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease: () => undefined,
      },
      setQueueAutoDrain: async (value: boolean) => {
        autoDrainWrites.push(value);
      },
      // No active goal: the goal-pause barrier is a no-op here, so a preemption
      // can only come from the send itself.
      readTarget: async () => null,
      sendInput: async (input: any, options: any) => {
        deliveries.push({ text: input.text, options });
        // Core admits a busy send into its pending-input FIFO.
        return { kind: "queued", pendingInputId: `pending-${deliveries.length}` };
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-append" },
  };
  const host: any = {
    getRecord: (sessionId: string) => (sessionId === SESSION ? record : undefined),
    getInputRoutingMode: () => routingMode,
    getQueueLength: () => 0,
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
    logger: { info() {}, warn() {}, debug() {} },
  };
  return { deliveries, preemptions, autoDrainWrites, host, record };
}

function envelope(commandId: string, text: string, payload: Record<string, unknown> = {}): any {
  return {
    commandId,
    clientId: "c-append",
    sessionId: SESSION,
    type: "sendText",
    payload: { text, ...payload },
    issuedAt: 1,
  };
}

test("APPEND: an ordinary busy send is admitted on the deferred lane, without preemption", async () => {
  const s = subject("enqueue");

  const result: any = await sessionFlowHandlers.sendText(s.host, envelope("cmd-1", "also update the changelog"));

  assert.deepEqual(s.preemptions, [], "APPEND must not stop the running turn");
  assert.deepEqual(s.autoDrainWrites, [], "APPEND must not touch queue auto-drain");
  assert.equal(s.deliveries.length, 1, "the addition is admitted exactly once");
  const [delivery] = s.deliveries;
  assert.equal(delivery.text, "also update the changelog");
  assert.equal(
    delivery.options.queueDelivery,
    undefined,
    "the plain lane is the deferred one: Core queues it instead of steering inline",
  );
  assert.equal(delivery.options.delivery, "start_turn");
  assert.equal(delivery.options.intent.requestedDelivery, "queue");
  assert.equal(delivery.options.inputPresentation, undefined, "no user-steer presentation");
  assert.equal(result.type, "inputAccepted");
  assert.equal(result.delivery, "queue");
  assert.equal(result.inputId, "cmd-1");
});

test("APPEND: several additions in a row each keep their own durable admission", async () => {
  const s = subject("enqueue");

  for (const [index, text] of ["A: keep going", "B: use Estonian", "C: then run tests"].entries()) {
    const result: any = await sessionFlowHandlers.sendText(
      s.host,
      envelope(`cmd-${index}`, text),
    );
    assert.equal(result.delivery, "queue");
    assert.equal(result.inputId, `cmd-${index}`, "each append keeps its own commandId");
  }

  assert.deepEqual(
    s.deliveries.map((delivery) => delivery.text),
    ["A: keep going", "B: use Estonian", "C: then run tests"],
    "FIFO: three sends, three admissions, none merged or dropped",
  );
  assert.deepEqual(s.preemptions, [], "three appends still cause zero interruptions");
  for (const delivery of s.deliveries) {
    assert.equal(delivery.options.intent.admittedDelivery, "queue");
  }
});

test("APPEND: an explicit guide request steers even when the session defaults to queue", async () => {
  const s = subject("enqueue");

  await sessionFlowHandlers.sendText(
    s.host,
    envelope("cmd-guide", "steer me", { requestedDelivery: "guide" }),
  );

  assert.equal(s.deliveries[0].options.queueDelivery, "guide", "the explicit gesture still steers");
  assert.equal(s.deliveries[0].options.intent.requestedDelivery, "guide");
  assert.deepEqual(s.preemptions, [], "guide steers into the turn; it does not stop it");
});

test("APPEND: held choice still never preempts — an absent disposition is refused, a kept queue starts idle", async () => {
  // held (inputRouting.mode = choice) is the idle paused-queue state, not a busy
  // one, so the metadata may say startNow; the invariant is that NOTHING here
  // stops a turn, and the request is either refused or admitted exactly once.
  const withoutDisposition = subject("choice");
  withoutDisposition.host.getQueueLength = () => 1;
  withoutDisposition.host.getQueueItem = (_sessionId: string, id: string) =>
    id === "qi-held" ? { queueItemId: "qi-held" } : null;

  await assert.rejects(
    sessionFlowHandlers.sendText(withoutDisposition.host, envelope("cmd-held", "keep going")),
    /heldQueueDisposition/,
    "a held queue is never silently bypassed without the operator's choice",
  );
  assert.deepEqual(withoutDisposition.preemptions, []);
  assert.equal(withoutDisposition.deliveries.length, 0);

  const kept = subject("choice");
  kept.host.getQueueLength = () => 1;
  kept.host.getQueueItem = (_sessionId: string, id: string) =>
    id === "qi-held" ? { queueItemId: "qi-held" } : null;
  await sessionFlowHandlers.sendText(
    kept.host,
    envelope("cmd-kept", "keep going", {
      heldQueueDisposition: "keepQueueAndSend",
      expectedHeldQueueItemIds: ["qi-held"],
    }),
  );

  assert.deepEqual(kept.preemptions, [], "keeping the queue is not a preemption");
  assert.equal(kept.deliveries.length, 1);
  assert.equal(kept.deliveries[0].options.queueDelivery, undefined);
  assert.equal(
    kept.deliveries[0].options.intent.requestedDelivery,
    kept.deliveries[0].options.intent.admittedDelivery,
    "metadata records the lane that was actually admitted",
  );
});

test("APPEND: an explicit Send Now while a turn runs is deferred, never preempts", async () => {
  const s = subject("enqueue");

  const result: any = await sessionFlowHandlers.sendText(
    s.host,
    envelope("cmd-now", "stop and do this instead", { requestedDelivery: "startNow" }),
  );

  // P0 (operator rule): a deliberate mid-turn send must not cancel the agent's
  // current action. The explicit Send Now gesture keeps its priority but is
  // admitted on the deferred lane; only the Stop command aborts a turn.
  assert.deepEqual(s.preemptions, [], "sending a message must never stop the running turn");
  assert.equal(s.deliveries.length, 1);
  assert.equal(s.deliveries[0].options.intent.requestedDelivery, "queue");
  assert.equal(s.deliveries[0].options.intent.admittedDelivery, "queue");
  assert.equal(s.deliveries[0].options.queueDelivery, undefined, "deferred lane, not inline steer");
  assert.equal(s.deliveries[0].options.inputPresentation, undefined, "no user-steer presentation");
  assert.equal(result.type, "inputAccepted");
  assert.equal(result.delivery, "queue");
});

test("APPEND: Send Now on an idle session still starts immediately and is not downgraded", async () => {
  const s = subject("startNow");

  await sessionFlowHandlers.sendText(
    s.host,
    envelope("cmd-idle-now", "start right away", { requestedDelivery: "startNow" }),
  );

  assert.deepEqual(s.preemptions, [], "an idle session has no turn to cancel");
  assert.equal(s.deliveries.length, 1);
  assert.equal(
    s.deliveries[0].options.intent.requestedDelivery,
    "startNow",
    "the idle gesture keeps its immediate meaning",
  );
});

test("T-853: a typed continuation on a held queue keeps the queue instead of being refused", async () => {
  // The composer never asks the clear/keep question for "cc"; the host used to
  // refuse it anyway with heldQueueDispositionRequired, every time.
  for (const token of ["cc", "сс", "ccc", "saipen continue"]) {
    const held = subject("choice");
    held.host.getQueueLength = () => 1;
    held.host.getQueueItem = (_sessionId: string, id: string) =>
      id === "qi-held" ? { queueItemId: "qi-held" } : null;
    let cleared = 0;
    held.record.app.clearQueueItems = async () => {
      cleared += 1;
    };
    try {
      await sessionFlowHandlers.sendText(held.host, envelope(`cmd-${token}`, token));
    } catch (error) {
      assert.doesNotMatch(String(error), /heldQueueDisposition/, `${token} is not a disposition refusal`);
    }
    assert.equal(cleared, 0, `${token} never clears the held queue`);
    assert.deepEqual(held.preemptions, []);
  }
  // An ordinary message still needs the operator's choice.
  const plain = subject("choice");
  plain.host.getQueueLength = () => 1;
  await assert.rejects(
    sessionFlowHandlers.sendText(plain.host, envelope("cmd-plain", "keep going")),
    /heldQueueDisposition/,
  );
});
