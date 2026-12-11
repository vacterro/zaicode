import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { replaceQueueItemAttachments } from "../src/runtime/methods/queue-attachment-replace.js";

// T-425 (SAIHANDOFF workstream 2): a still-queued item keeps only attachment
// REFERENCES -- admission copied the bytes once and every later consumer reads
// that copy. Swapping a queued item's files must therefore rewrite the durable
// reference the cold recovery path reads, before promotion, without moving the
// item. These cases pin the refusals and the ledger rewrite.

const trace = { traceId: "trace-t425" } as any;

const DURABLE_URI = {
  ref: "zcode-artifact://sess_t425/artifact-one",
  fileName: "one.txt",
  mime: "text/plain",
  bytes: 12,
  sha256: `sha256:${"a".repeat(64)}`,
};

const DATA_REF = {
  ref: "data:text/plain;base64,aGVsbG8=",
  fileName: "inline.txt",
  mime: "text/plain",
  bytes: 5,
};

/**
 * The protocol-boundary mapping the caller supplies. Only its shape matters
 * here; core never interprets it, it just hands the array to a live drain.
 */
function toAttachment(ref: { ref: string; fileName: string; mime: string; bytes: number }) {
  return {
    content: ref.ref,
    filename: ref.fileName,
    mimeType: ref.mime,
    sizeBytes: ref.bytes,
    type: ref.mime.startsWith("image/") ? "image" : "file",
  } as any;
}

function intent(queueItemId: string, attachmentRefs = [DURABLE_URI]) {
  return {
    sourceCommandId: `cmd_${queueItemId}`,
    queueItemId,
    clientId: "test",
    kind: "sendText",
    text: "look at this",
    admissionSeq: 1,
    admittedAt: 1_700_000_000_000,
    requestedDelivery: "queue",
    admittedDelivery: "queue",
    queuePosition: 0,
    attachmentRefs,
  };
}

interface Harness {
  events: any[];
  writes: any[];
  held: any[];
  runtime: any;
}

function harness(
  options: {
    active?: any[];
    held?: any[];
    reserved?: string[];
    writeFailure?: Error;
  } = {},
): Harness {
  const events: any[] = [];
  const writes: any[] = [];
  const runtime: any = {
    sessionId: "sess_t425",
    activeTurn: options.active ? { turnId: "turn_t425", traceContext: trace, pendingInputs: options.active } : undefined,
    pendingInputReservations: new Set(options.reserved ?? []),
    logger: { debug() {}, info() {}, warn() {} },
    sessionStore: {
      updateSessionInputs: async (input: any) => {
        if (options.writeFailure) throw options.writeFailure;
        writes.push(input);
      },
    },
    rebuildProjection: async () => ({ pendingSteerInputs: options.held ?? [] }),
    appendEvent: async (event: any) => {
      events.push(event);
    },
  };
  return { events, writes, held: options.held ?? [], runtime };
}

test("replacing attachments rewrites the durable ledger ref and keeps the item in place", async () => {
  const oldRefs = [DURABLE_URI];
  const active = [
    { id: "queue_one", input: "look at this", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one", oldRefs), attachments: oldRefs.map(toAttachment) },
    { id: "queue_two", input: "second", queuedAt: new Date(2), traceId: "t", turnId: "turn_t425", intent: intent("queue_two") },
  ];
  const s = harness({ active });
  const replacement = [
    { ...DURABLE_URI, ref: "zcode-artifact://sess_t425/artifact-two", fileName: "two.txt" },
  ];
  const mapped = replacement.map(toAttachment);

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_one",
    attachmentRefs: replacement,
    attachments: mapped,
    traceContext: trace,
  });

  assert.equal(ok, true);
  // The ledger is the authority a restart reads, so it must be written first.
  assert.deepEqual(s.writes, [
    { sessionID: "sess_t425", updates: [{ id: "queue_one", attachments: replacement }] },
  ]);
  // In-place: same id, same array position, new intent refs.
  assert.deepEqual(
    active.map((item) => item.id),
    ["queue_one", "queue_two"],
    "a replace must never reorder the queue",
  );
  assert.deepEqual(active[0].intent.attachmentRefs, replacement);
  assert.deepEqual(
    active[0].attachments,
    mapped,
    "the live drain resolves this array, so it must move with the ledger refs",
  );
  assert.deepEqual(active[1].intent.attachmentRefs, [DURABLE_URI]);
  const queued = s.events.at(-1);
  assert.equal(queued.type, SessionEventType.TurnSteerQueued);
  assert.equal(queued.payload.pendingInputId, "queue_one");
  assert.equal(queued.payload.input, "look at this", "text must not change");
  assert.deepEqual(
    queued.payload.intent.attachmentRefs,
    replacement,
    "the event must carry the new refs or the v4 projection keeps the old bytes",
  );
});

test("editing a pending guide replaces files for both the live drain and cold replay", async () => {
  const guide = {
    id: "queue_guide",
    input: "guide",
    queuedAt: new Date(1),
    traceId: "t",
    turnId: "turn_t425",
    delivery: "guide",
    intent: { ...intent("queue_guide"), admittedDelivery: "guide" },
    attachments: [toAttachment(DURABLE_URI)],
  };
  const s = harness({ active: [guide] });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_guide",
    attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, true);
  assert.equal(guide.delivery, "guide");
  assert.deepEqual(guide.attachments, [toAttachment(DATA_REF)]);
  assert.deepEqual(s.writes, [
    { sessionID: "sess_t425", updates: [{ id: "queue_guide", attachments: [DATA_REF] }] },
  ]);
  assert.equal(s.events[0].payload.delivery, "guide");
  assert.deepEqual(s.events[0].payload.intent.attachmentRefs, [DATA_REF]);
});

test("a live item with no intent refuses instead of writing a ledger row nobody reads", async () => {
  const active = [
    { id: "queue_bare", input: "bare", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425" },
  ];
  const s = harness({ active });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_bare",
    attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, false, "without intent the re-emitted event cannot carry the new refs");
  assert.deepEqual(s.writes, []);
  assert.deepEqual(s.events, []);
});

test("a mapped array shorter than the refs refuses -- it would drop a promised file", async () => {
  const active = [
    { id: "queue_one", input: "x", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one") },
  ];
  const s = harness({ active });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_one",
    attachmentRefs: [DURABLE_URI, DATA_REF],
    attachments: [DURABLE_URI].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, false);
  assert.deepEqual(s.writes, []);
  assert.deepEqual(s.events, []);
});

test("a reserved item refuses the replace, like the text edit it mirrors", async () => {
  const active = [
    { id: "queue_one", input: "x", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one") },
  ];
  const s = harness({ active, reserved: ["queue_one"] });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_one",
    attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, false);
  assert.deepEqual(s.writes, [], "a reserved item already promised its bytes to a dispatch");
  assert.deepEqual(s.events, []);
  assert.deepEqual(active[0].intent.attachmentRefs, [DURABLE_URI]);
});

test("a bare local path replacement is refused -- it would downgrade a recoverable item", async () => {
  const active = [
    { id: "queue_one", input: "x", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one") },
  ];
  const s = harness({ active });

  const barePath = { ref: "C:\\Users\\someone\\Desktop\\notes.txt", fileName: "notes.txt", mime: "text/plain", bytes: 3 };
  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_one",
    attachmentRefs: [barePath],
    attachments: [barePath].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, false);
  assert.deepEqual(s.writes, []);
  assert.deepEqual(s.events, []);
});

test("a URI ref without a sha256 promise is not durable either", async () => {
  const active = [
    { id: "queue_one", input: "x", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one") },
  ];
  const s = harness({ active });
  const unproven = { ...DURABLE_URI, sha256: undefined };
  // Malformed promises must be refused too, not just absent ones.
  const truncated = { ...DURABLE_URI, sha256: "sha256:abc" };

  for (const ref of [unproven, truncated]) {
    const ok = await replaceQueueItemAttachments.call(s.runtime, {
      pendingInputId: "queue_one",
      attachmentRefs: [ref],
      attachments: [ref].map(toAttachment),
      traceContext: trace,
    });
    assert.equal(ok, false);
  }
  assert.deepEqual(s.writes, []);
});

test("an inline data: ref carries its own bytes and is accepted", async () => {
  const active = [
    { id: "queue_one", input: "x", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one") },
  ];
  const s = harness({ active });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_one",
    attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, true);
  assert.deepEqual(s.writes[0].updates, [{ id: "queue_one", attachments: [DATA_REF] }]);
});

test("a held item after restart is rewritten from the projection, not left stale", async () => {
  const held = [
    {
      pendingInputId: "queue_held",
      input: "still queued",
      intent: intent("queue_held"),
      targetTurnId: "turn_old",
    },
  ];
  const s = harness({ held });
  const replacement = [{ ...DURABLE_URI, ref: "zcode-artifact://sess_t425/artifact-three" }];

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_held",
    attachmentRefs: replacement,
    attachments: replacement.map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, true, "a queued item lives in the projection after a restart");
  assert.deepEqual(s.writes, [
    { sessionID: "sess_t425", updates: [{ id: "queue_held", attachments: replacement }] },
  ]);
  const queued = s.events.at(-1);
  assert.equal(queued.type, SessionEventType.TurnSteerQueued);
  assert.equal(queued.payload.pendingInputId, "queue_held");
  assert.deepEqual(queued.payload.intent.attachmentRefs, replacement);
});

test("a held item with no intent refuses: the ledger could not carry the refs", async () => {
  const held = [{ pendingInputId: "queue_held", input: "legacy", targetTurnId: "turn_old" }];
  const s = harness({ held });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_held",
    attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, false, "reporting success while writing nothing would keep the old bytes");
  assert.deepEqual(s.writes, []);
  assert.deepEqual(s.events, []);
});

test("an unknown id refuses instead of creating a queue entry", async () => {
  const s = harness({ held: [] });

  const ok = await replaceQueueItemAttachments.call(s.runtime, {
    pendingInputId: "queue_missing",
    attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
    traceContext: trace,
  });

  assert.equal(ok, false);
  assert.deepEqual(s.writes, []);
  assert.deepEqual(s.events, []);
});

test("a failed ledger write propagates and emits no event", async () => {
  const active = [
    { id: "queue_one", input: "x", queuedAt: new Date(1), traceId: "t", turnId: "turn_t425", intent: intent("queue_one") },
  ];
  const s = harness({ active, writeFailure: new Error("db is locked") });

  await assert.rejects(
    replaceQueueItemAttachments.call(s.runtime, {
      pendingInputId: "queue_one",
      attachmentRefs: [DATA_REF],
    attachments: [DATA_REF].map(toAttachment),
      traceContext: trace,
    }),
    /db is locked/,
  );

  // No event means no projection claiming bytes the ledger never accepted.
  assert.deepEqual(s.events, []);
  assert.deepEqual(active[0].intent.attachmentRefs, [DURABLE_URI]);
});
