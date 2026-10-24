import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import type { SessionInputRecord } from "@zcode/contracts";
import { recoverPersistedPendingSteerInputs } from "../src/runtime/methods/pending-input-recovery.js";

// T-419 (SAIHANDOFF ZAICODE-cb33fd5e): resume used to settle every admitted
// `session_input` row to discarded/session_resumed, so a restart silently
// deleted the user's queued handoffs. These cases drive the real recovery
// owner against a fake durable ledger and assert what must survive.

const trace = { traceId: "trace-t419" } as any;

function intent(sourceCommandId: string, admissionSeq: number, kind = "sendText") {
  return {
    sourceCommandId,
    admissionSeq,
    admittedAt: 1_700_000_000_000,
    kind,
    admittedDelivery: "queue",
  };
}

function admitted(
  id: string,
  sequence: number,
  patch: Partial<SessionInputRecord> = {},
): SessionInputRecord {
  return {
    id,
    sessionID: "sess_t419" as any,
    kind: "sendText",
    delivery: "queue",
    admittedSequence: sequence,
    status: "admitted",
    payload: {
      text: `input ${sequence}`,
      intent: intent(`cmd_${id}`, sequence),
      conversationInputIntent: intent(`cmd_${id}`, sequence),
    },
    ...patch,
  } as SessionInputRecord;
}

interface Harness {
  events: any[];
  readonly recoveredCalls: number;
  runtime: any;
}

function harness(options: {
  rows: SessionInputRecord[];
  live?: string[];
  messages?: Array<{ info: any }>;
  listFailure?: Error;
}): Harness {
  const events: any[] = [];
  const state = { recoveredCalls: 0 };
  const runtime: any = {
    sessionId: "sess_t419",
    logger: { info() {}, warn() {} },
    sessionStore: {
      listSessionInputs: async () => {
        if (options.listFailure) throw options.listFailure;
        return options.rows;
      },
      messages: async () => options.messages ?? [],
      markSessionInputPromoted: async () => {},
    },
    rebuildProjection: async () => {
      state.recoveredCalls += 1;
      return {
        pendingSteerInputs: (options.live ?? []).map((pendingInputId) => ({ pendingInputId })),
      };
    },
    appendEvent: async (event: any) => {
      events.push(event);
    },
  };
  return {
    events,
    get recoveredCalls() {
      return state.recoveredCalls;
    },
    runtime,
  };
}

test("restart replays every admitted input in admission order with identity intact", async () => {
  const first = admitted("queue_a", 1);
  const second = admitted("queue_b", 2);
  const s = harness({ rows: [first, second] });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.deepEqual(result, {
    recovered: 2,
    alreadyPromoted: 0,
    backgroundNotifications: 0,
    failed: 0,
  });
  assert.equal(s.events.length, 2);
  assert.deepEqual(
    s.events.map((event) => event.type),
    [SessionEventType.TurnSteerQueued, SessionEventType.TurnSteerQueued],
  );
  assert.deepEqual(
    s.events.map((event) => event.payload.pendingInputId),
    ["queue_a", "queue_b"],
    "FIFO must follow admitted_sequence, not whatever order the caller had",
  );
  assert.deepEqual(
    s.events.map((event) => event.payload.input),
    ["input 1", "input 2"],
  );
  assert.equal(s.events[0].payload.intent.sourceCommandId, "cmd_queue_a");
  assert.equal(s.events[1].payload.intent.sourceCommandId, "cmd_queue_b");
  assert.equal(s.events[0].payload.delivery, "queue");
});

test("a committed promotion is settled, never replayed as a second user turn", async () => {
  const done = admitted("queue_done", 1, { promotedMessageID: "msg_done" as any });
  const transcriptDone = admitted("queue_tx", 2);
  const s = harness({
    rows: [done, transcriptDone],
    messages: [{ info: { id: "msg_tx", role: "user", anchor: { sourceCommandId: "cmd_queue_tx" } } }],
  });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.alreadyPromoted, 2);
  assert.equal(result.recovered, 0);
  assert.deepEqual(s.events, [], "an executed input must not become a new queued turn");
});

test("an input already live in this process is not queued twice", async () => {
  const s = harness({ rows: [admitted("queue_live", 1)], live: ["queue_live"] });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.recovered, 0);
  assert.equal(result.failed, 0);
  assert.deepEqual(s.events, [], "concurrent resume must not duplicate the queue item");
});

test("dead background notifications are classified, not replayed", async () => {
  const s = harness({
    rows: [admitted("bg_1", 1, { kind: "backgroundNotification" }), admitted("queue_next", 2)],
  });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.backgroundNotifications, 1);
  assert.equal(result.recovered, 1);
  assert.deepEqual(
    s.events.map((event) => event.payload.pendingInputId),
    ["queue_next"],
  );
});

test("a user reorder survives the restart instead of reverting to admission order", async () => {
  // Two inputs were admitted a then b; the operator then dragged b above a. Core
  // persisted queuePosition for both (0/1 inverted from admission sequence).
  const first = admitted("queue_a", 1, {
    payload: {
      text: "input a",
      intent: { ...intent("cmd_queue_a", 1), queuePosition: 1 },
      conversationInputIntent: { ...intent("cmd_queue_a", 1), queuePosition: 1 },
    } as any,
  });
  const second = admitted("queue_b", 2, {
    payload: {
      text: "input b",
      intent: { ...intent("cmd_queue_b", 2), queuePosition: 0 },
      conversationInputIntent: { ...intent("cmd_queue_b", 2), queuePosition: 0 },
    } as any,
  });
  const s = harness({ rows: [first, second] });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.recovered, 2);
  assert.deepEqual(
    s.events.map((event) => event.payload.pendingInputId),
    ["queue_b", "queue_a"],
    "durable queuePosition is the operator's order; admission sequence is not",
  );
});

test("an input queued after a reorder still lands at the tail", async () => {
  const reorderedFirst = admitted("queue_a", 1, {
    payload: {
      text: "input a",
      intent: { ...intent("cmd_queue_a", 1), queuePosition: 1 },
    } as any,
  });
  const reorderedSecond = admitted("queue_b", 2, {
    payload: {
      text: "input b",
      intent: { ...intent("cmd_queue_b", 2), queuePosition: 0 },
    } as any,
  });
  // Admitted last and never positioned: it belongs after everything reordered.
  const fresh = admitted("queue_c", 3);
  const s = harness({ rows: [reorderedFirst, reorderedSecond, fresh] });

  await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.deepEqual(
    s.events.map((event) => event.payload.pendingInputId),
    ["queue_b", "queue_a", "queue_c"],
    "an unpositioned input must not jump ahead of positioned ones",
  );
});

test("a second restart right after recovery keeps the same order and count", async () => {
  const rows = [
    admitted("queue_a", 1),
    admitted("queue_b", 2),
    admitted("queue_c", 3),
  ];
  const first = harness({ rows });
  await recoverPersistedPendingSteerInputs.call(first.runtime, trace);
  const firstOrder = first.events.map((event) => event.payload.pendingInputId);

  // The ledger is unchanged by recovery (no terminal write for live items), so the
  // next launch replays the same rows. Idempotency must hold across that restart.
  const second = harness({ rows });
  await recoverPersistedPendingSteerInputs.call(second.runtime, trace);
  const secondOrder = second.events.map((event) => event.payload.pendingInputId);

  assert.deepEqual(secondOrder, firstOrder);
  assert.equal(secondOrder.length, 3, "recovery must not grow the queue");
});

test("an unreadable ledger fails loudly instead of reporting an empty queue", async () => {
  const s = harness({ rows: [], listFailure: new Error("db locked") });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.failed, 1);
  assert.equal(result.recovered, 0);
});

test("an empty admitted row is counted as failed and kept out of the queue", async () => {
  const empty = admitted("queue_empty", 1, { payload: { text: "   " } as any });
  const s = harness({ rows: [empty] });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.failed, 1);
  assert.equal(result.recovered, 0);
  assert.deepEqual(s.events, []);
});

test("attachment-only admitted rows are valid and recover their refs", async () => {
  const attachment = {
    ref: "zcode-artifact://sess_t419/art_1",
    fileName: "notes.txt",
    mime: "text/plain",
    bytes: 12,
  };
  const row = admitted("queue_file", 1, {
    payload: {
      text: "",
      intent: { ...intent("cmd_queue_file", 1), attachmentRefs: [attachment] },
    } as any,
  });
  const s = harness({ rows: [row] });

  const result = await recoverPersistedPendingSteerInputs.call(s.runtime, trace);

  assert.equal(result.recovered, 1);
  assert.equal(s.events[0].payload.intent.attachmentRefs[0].ref, attachment.ref);
});
