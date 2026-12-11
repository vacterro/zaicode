import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { V4CommandNoopError } from "../src/zcode-protocol-v4/v4-gateway.js";

// T-558 / SAIHANDOFF MODE 2: the three identical `goal cc all` queue rows.
//
// The product has several automatic goal producers (Auto Goal tail, background
// supervisor, scheduler, replay recovery). Each one builds its own commandId,
// so CommandInbox key-level idempotency cannot see them as one operation: the
// duplicate is logical, not literal. `sendGoalCommand` used to enqueue every
// envelope while the session was busy, so N automatic producers produced N
// authoritative queue rows for ONE pending goal decision, all rendering as the
// same "goal cc all" chip.
//
// These cases drive the real handler. The queue projection is a fixture, but
// admission, provenance classification and coalescing are production code.

const SESSION = "s-1";
const OBJECTIVE = "cc all";
const INTENT = "w::s-1::cc all";

function goalRow(status: string, objective = OBJECTIVE, targetID = "t-A"): any {
  return {
    sessionID: SESSION,
    targetID,
    objective,
    summaryTitle: null,
    status,
    tokenBudget: null,
    tokensUsed: 3,
    timeUsedSeconds: 7,
    time: { created: 111, updated: 222 },
  };
}

/** One session; the queue is a real array the handler appends to. */
function subject(options: { goal?: any; busy?: boolean } = {}): any {
  const goal = options.goal === undefined ? goalRow("active") : options.goal;
  const busy = options.busy ?? true;
  const queue: any[] = [];
  const counters = { enqueue: 0, steer: 0, setTarget: 0, writes: [] as any[] };

  const record: any = {
    app: {
      sessionId: SESSION,
      getMode: () => "build",
      getModel: () => "fixture:model",
      runtime: {
        getPlanEnabled: () => false,
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        setExecutionState: async () => undefined,
        getActiveTurnInfo: () => (busy ? { kind: "prompt" } : null),
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease: () => undefined,
      },
      readTarget: async () => goal,
      ledgerHumanIngress: null,
      readLatestHumanIngress: async () => record.app.ledgerHumanIngress,
      setTarget: async (input: any) => {
        counters.setTarget += 1;
        const next = {
          ...goal,
          targetID: `t-${counters.setTarget + 1}`,
          objective: input.objective,
          status: "active",
          time: { created: 1, updated: 1 },
        };
        counters.writes.push(next);
        return next;
      },
      updateTargetStatus: async (status: string) => {
        goal.status = status;
        return goal;
      },
      continueActiveTarget: async () => null,
      // Production parity: the queue row is built from the admitted intent.
      enqueueDeferredInput: async (text: string, input: any) => {
        counters.enqueue += 1;
        const intent = input.intent;
        queue.push({
          queueItemId: intent.queueItemId,
          sourceCommandId: intent.sourceCommandId,
          clientId: intent.clientId,
          kind: intent.kind,
          text,
          attachments: [],
          delivery: { requested: "queue", admitted: "queue" },
          order: { admissionSeq: intent.admissionSeq, queuePosition: queue.length },
          admittedAt: intent.admittedAt,
          provenance: intent.provenance,
          dispatch: { state: "queued" },
        });
        return { kind: "queued" };
      },
      steerTurn: async () => {
        counters.steer += 1;
        return { kind: "queued" };
      },
    },
    ...(busy ? { activeAbortController: new AbortController() } : {}),
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-1" },
  };

  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: (_sessionId: string, queueItemId: string) =>
      queue.find((item) => item.queueItemId === queueItemId) ?? null,
    // The hook the fix adds: admission reads the authoritative queue projection.
    listQueueItems: () => queue,
    getQueueLength: () => queue.length,
    hasQueueItemKind: (kind: string) => queue.some((item) => item.kind === kind),
    getInputRoutingMode: () => (busy ? "enqueue" : "startNow"),
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async () => undefined,
  };

  return { counters, goal, host, queue, record };
}

/** A provably automatic goal producer (the tail / supervisor / scheduler shape). */
function automaticEnvelope(commandId: string, options: { objective?: string; goalIntentId?: string } = {}): any {
  return {
    commandId,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendGoalCommand",
    issuedAt: 1,
    payload: {
      text: options.objective ?? OBJECTIVE,
      displayText: `/goal ${options.objective ?? OBJECTIVE}`,
      heldQueueDisposition: "keepQueueAndSend",
      inputProvenance: {
        origin: "agent_runtime",
        source: "goal_autocontinuation",
        originalUserIntentId: options.goalIntentId ?? INTENT,
        goalIntentId: options.goalIntentId ?? INTENT,
        producerId: "zaicode-auto-goal-tail",
      },
    },
  };
}

/** The operator's own /goal: no declaration, real command id space. */
function humanEnvelope(commandId: string, objective = OBJECTIVE): any {
  return {
    commandId,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendGoalCommand",
    issuedAt: 1,
    payload: { text: objective, displayText: `/goal ${objective}` },
  };
}

async function outcomeOf(promise: Promise<unknown>): Promise<"admitted" | { noop: string }> {
  try {
    await promise;
    return "admitted";
  } catch (error) {
    if (error instanceof V4CommandNoopError) return { noop: error.reasonCode };
    throw error;
  }
}

test("T-558: 100 identical automatic goal admissions while busy admit ONE queue item", async () => {
  const s = subject();
  const outcomes: Array<"admitted" | { noop: string }> = [];
  for (let i = 0; i < 100; i += 1) {
    outcomes.push(
      await outcomeOf(NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope(`cmd-auto-${i}`))),
    );
  }
  assert.equal(s.queue.length, 1, "one logical automatic goal operation, one queue row");
  assert.equal(s.counters.enqueue, 1, "the duplicate producers never reach the queue writer");
  const coalesced = outcomes.filter((o) => typeof o !== "string");
  assert.equal(coalesced.length, 99, "every duplicate is reason-coded, not silently accepted");
  for (const o of coalesced) assert.equal(o.noop, "goal.automaticCoalesced");
  // The single row carries the surviving operation's own identity.
  assert.equal(s.queue[0].provenance.goalIntentId, INTENT);
});

test("T-558: coalescing holds when the automatic goal was already promoted (reserved/promoting)", async () => {
  const s = subject();
  await NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-a"));
  s.queue[0].dispatch = { state: "promoting" };
  const second = await outcomeOf(
    NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-b")),
  );
  assert.deepEqual(second, { noop: "goal.automaticCoalesced" });
  assert.equal(s.queue.length, 1);
});

test("T-558: the operator's own /goal is never coalesced away", async () => {
  const s = subject();
  await outcomeOf(NATIVE_HANDLERS.sendGoalCommand(s.host, humanEnvelope("cmd-human-1")));
  await outcomeOf(NATIVE_HANDLERS.sendGoalCommand(s.host, humanEnvelope("cmd-human-2")));
  assert.equal(s.queue.length, 2, "two deliberate human submissions stay two pieces of work");
});

test("T-558: different objectives are different operations", async () => {
  const s = subject();
  await NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-1"));
  await NATIVE_HANDLERS.sendGoalCommand(
    s.host,
    automaticEnvelope("cmd-auto-2", { objective: "translate the docs", goalIntentId: "w::s-1::translate" }),
  );
  assert.equal(s.queue.length, 2);
});

test("T-558: a different goal generation is never coalesced onto a superseded one", async () => {
  const s = subject();
  await NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-1"));
  // The durable goal moved on: the queued command now targets an older generation.
  s.goal.targetID = "t-B";
  await NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-2"));
  assert.equal(s.queue.length, 2, "a new generation is new work, not a duplicate");
});

test("T-558: an unknown-origin queued goal of the same objective is not duplicated either", async () => {
  const s = subject();
  // A row stored before T-283: no provenance at all. It may not be merged or
  // deleted, and it may not be joined by a second identical pending operation.
  s.queue.push({
    queueItemId: "queue_legacy",
    sourceCommandId: "legacy-1",
    clientId: "c-1",
    kind: "sendGoalCommand",
    text: `/goal ${OBJECTIVE}`,
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 0, queuePosition: 0 },
    admittedAt: 1,
    dispatch: { state: "queued" },
  });
  const outcome = await outcomeOf(
    NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-1")),
  );
  assert.deepEqual(outcome, { noop: "goal.automaticCoalesced" });
  assert.equal(s.queue.length, 1, "the legacy row is preserved byte-identical, no twin added");
  assert.equal(s.queue[0].queueItemId, "queue_legacy");
});

test("T-558: a human goal queued against a SUPERSEDED generation does not swallow new work", async () => {
  const s = subject();
  // The operator queued /goal cc all while generation t-A was live, then the
  // goal moved on. The automatic producer now decides against t-B: that is new
  // work, not a duplicate of the stale row.
  await NATIVE_HANDLERS.sendGoalCommand(s.host, humanEnvelope("cmd-human-1"));
  assert.equal(s.queue[0].provenance.goalGenerationId, "t-A");
  s.goal.targetID = "t-B";
  await NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-1"));
  assert.equal(s.queue.length, 2, "the live automatic goal is admitted beside the stale human row");
  assert.equal(s.queue[1].provenance.goalGenerationId, "t-B");
});

test("T-558: an identical automatic goal over an ALREADY ACTIVE generation is not re-issued", async () => {
  const s = subject({ goal: goalRow("active", OBJECTIVE, "t-A"), busy: false });
  s.record.app.setTarget = async (input: any) => {
    s.counters.setTarget += 1;
    return { ...s.goal, targetID: "t-B", objective: input.objective };
  };
  const outcome = await outcomeOf(
    NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-1")),
  );
  assert.deepEqual(outcome, { noop: "goal.automaticAlreadyOwned" });
  assert.equal(s.counters.setTarget, 0, "no new goal generation, no restarted continuation");
});

test("T-558: a terminal goal still refuses before coalescing (the fence wins)", async () => {
  const s = subject({ goal: goalRow("complete", OBJECTIVE, "t-A"), busy: false });
  await assert.rejects(
    NATIVE_HANDLERS.sendGoalCommand(s.host, automaticEnvelope("cmd-auto-1")),
    (error: any) => error?.reasonCode === "guard.goalGenerationTerminal",
  );
  assert.equal(s.counters.setTarget, 0);
});
