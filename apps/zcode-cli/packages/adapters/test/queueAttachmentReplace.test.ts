import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

// T-425 (SAIHANDOFF workstream 2): the queue keeps only attachment REFERENCES,
// and a cold recovery reads them from the admitted ledger row. A replace must
// therefore land in that row -- both the runtime-shaped `intent` and the newer
// `conversationInputIntent` -- and must do so atomically with the rest of the
// patch. These cases drive the real SQLite store.

const SESSION = "sess_t425" as any;

function store(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t425-attach-"));
  const sessionStore = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  sessionStore.createSession({
    id: SESSION,
    projectID: "proj_t425" as any,
    slug: "t425",
    directory: root,
    title: "t425",
    version: "test",
  });
  return { store: sessionStore, root };
}

function ref(name: string) {
  return {
    ref: `zcode-artifact://${SESSION}/${name}`,
    fileName: `${name}.txt`,
    mime: "text/plain",
    bytes: 7,
    sha256: `sha256:${name.charCodeAt(0).toString(16).padStart(2, "0").repeat(32)}`,
  };
}

function intentOf(id: string, attachmentRefs: ReturnType<typeof ref>[]) {
  return {
    sourceCommandId: `cmd_${id}`,
    queueItemId: id,
    clientId: "test",
    kind: "sendText",
    text: "queued",
    admissionSeq: 1,
    admittedAt: 1,
    requestedDelivery: "queue",
    admittedDelivery: "queue",
    attachmentRefs,
  };
}

test("a replace updates both the runtime intent and the canonical conversationInputIntent", async () => {
  const { store: sessionStore, root } = store();
  try {
    const oldRef = ref("a");
    const newRef = ref("b");
    const intent = intentOf("queue_one", [oldRef]);
    await sessionStore.saveSessionInput({
      id: "queue_one",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "queued",
        intent,
        // The newer admission shape writes both; the recovery path accepts either.
        conversationInputIntent: {
          ...intent,
          attachments: [oldRef],
          order: { admissionSeq: 1 },
          delivery: { requested: "queue", admitted: "queue" },
          dispatch: { state: "admitted" },
          admittedAt: 1,
        },
        attachments: [oldRef],
      },
    });

    await sessionStore.updateSessionInputs?.({
      sessionID: SESSION,
      updates: [{ id: "queue_one", attachments: [newRef] }],
    });

    const [row] = await sessionStore.listSessionInputs({ sessionID: SESSION, status: "admitted" });
    assert.ok(row);
    assert.deepEqual(row.payload.intent.attachmentRefs, [newRef]);
    assert.deepEqual(
      (row.payload.conversationInputIntent as any).attachments,
      [newRef],
      "the canonical record must agree with the runtime metadata",
    );
    assert.deepEqual(
      row.payload.attachments,
      [newRef],
      "the admission-time top-level copy must not go stale either",
    );
    assert.equal(row.payload.text, "queued", "a replace must not disturb the text");
    assert.deepEqual(row.payload.intent.queuePosition, undefined);
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a legacy row with only `intent` is patched instead of silently ignored", async () => {
  const { store: sessionStore, root } = store();
  try {
    const oldRef = ref("c");
    const newRef = ref("d");
    await sessionStore.saveSessionInput({
      id: "queue_legacy",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "queued", intent: intentOf("queue_legacy", [oldRef]) },
    });

    await sessionStore.updateSessionInputs?.({
      sessionID: SESSION,
      updates: [{ id: "queue_legacy", attachments: [newRef] }],
    });

    const [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.deepEqual(row!.payload.intent.attachmentRefs, [newRef]);
    assert.equal(row!.payload.text, "queued");
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("attachments and text travel in one transaction: a failure leaves neither applied", async () => {
  const { store: sessionStore, root } = store();
  try {
    await sessionStore.saveSessionInput({
      id: "queue_pair",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "before", intent: intentOf("queue_pair", [ref("e")]) },
    });
    await sessionStore.saveSessionInput({
      id: "queue_two",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "second", intent: intentOf("queue_two", [ref("f")]) },
    });

    // The second update carries a value JSON cannot encode, so the store's own
    // writer throws mid-transaction -- after the first row was already updated.
    const unserializable = { ref: "zcode-artifact://x/y", fileName: "y", mime: "text/plain", bytes: 1 };
    (unserializable as any).self = unserializable;

    await assert.rejects(
      sessionStore.updateSessionInputs?.({
        sessionID: SESSION,
        updates: [
          { id: "queue_pair", text: "after", attachments: [ref("g")] },
          { id: "queue_two", attachments: [unserializable as any] },
        ],
      }),
    );

    const rows = await sessionStore.listSessionInputs({ sessionID: SESSION });
    const first = rows.find((row) => row.id === "queue_pair")!;
    const second = rows.find((row) => row.id === "queue_two")!;
    assert.equal(first.payload.text, "before", "the first row must roll back with the failed batch");
    assert.deepEqual(first.payload.intent.attachmentRefs, [ref("e")]);
    assert.deepEqual(second.payload.intent.attachmentRefs, [ref("f")]);
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an empty array clears the refs, and absence leaves them alone", async () => {
  const { store: sessionStore, root } = store();
  try {
    const original = [ref("h")];
    await sessionStore.saveSessionInput({
      id: "queue_clear",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "queued", intent: intentOf("queue_clear", original) },
    });

    // Absence preserves: a text-only edit must not wipe the attachments.
    await sessionStore.updateSessionInputs?.({
      sessionID: SESSION,
      updates: [{ id: "queue_clear", text: "edited" }],
    });
    let [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.deepEqual(row!.payload.intent.attachmentRefs, original);

    // Explicit [] is the instruction "this item now carries none".
    await sessionStore.updateSessionInputs?.({
      sessionID: SESSION,
      updates: [{ id: "queue_clear", attachments: [] }],
    });
    [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.deepEqual(row!.payload.intent.attachmentRefs, []);
    assert.equal(row!.payload.text, "edited");
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promoted row is never rewritten by a late replace", async () => {
  const { store: sessionStore, root } = store();
  try {
    await sessionStore.saveSessionInput({
      id: "queue_done",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "queued", intent: intentOf("queue_done", [ref("i")]) },
    });
    await sessionStore.settleSessionInput?.({
      id: "queue_done",
      sessionID: SESSION,
      status: "cancelled",
      reason: "test",
    });

    await sessionStore.updateSessionInputs?.({
      sessionID: SESSION,
      updates: [{ id: "queue_done", attachments: [ref("j")] }],
    });

    const [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.deepEqual(
      row!.payload.intent.attachmentRefs,
      [ref("i")],
      "only admitted rows are editable, so a settled row keeps what it executed with",
    );
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

// ── T-425 REVIEW: the canonical queued writer must not erase what it cannot carry ──
//
// `persistDurableSessionEvent` rebuilds the payload from the TurnSteerQueued event
// and calls saveSessionInput, whose upsert used to replace the whole payload. That
// path runs on admission, on every attachment replace, and on every cold-resume
// replay, so the admission-only keys below were deleted by ordinary use.

test("a queued re-emit keeps the admission-only keys it cannot express", async () => {
  const { store: sessionStore, root } = store();
  try {
    const oldRef = ref("k");
    const newRef = ref("l");
    // Admission: the v4 bridge writes these keys alongside the intent.
    await sessionStore.saveSessionInput({
      id: "queue_reemit",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "queued",
        intent: intentOf("queue_reemit", [oldRef]),
        conversationInputIntent: { attachments: [oldRef] },
        attachments: [oldRef],
        sourceCommandType: "createSession",
        sharedContextRefs: [{ context_id: "ctx_1" }],
      },
    });

    // The replace path patches the row...
    await sessionStore.updateSessionInputs?.({
      sessionID: SESSION,
      updates: [{ id: "queue_reemit", attachments: [newRef] }],
    });
    // ...then the re-emitted TurnSteerQueued arrives with only what the event has.
    await sessionStore.saveSessionInput({
      id: "queue_reemit",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "queued",
        intent: intentOf("queue_reemit", [newRef]),
        conversationInputIntent: { attachments: [newRef] },
      },
    });

    const [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.equal(
      row!.payload.sourceCommandType,
      "createSession",
      "create-session-command-fact.ts reads this to dedup a createSession whose ACK was lost",
    );
    assert.deepEqual(
      row!.payload.sharedContextRefs,
      [{ context_id: "ctx_1" }],
      "the admission-only context reservation must not vanish on a re-emit",
    );
    assert.deepEqual(row!.payload.attachments, [newRef], "the replace patch must survive the re-emit");
    assert.deepEqual(row!.payload.intent.attachmentRefs, [newRef]);
    assert.deepEqual((row!.payload.conversationInputIntent as any).attachments, [newRef]);
    assert.equal(row!.payload.text, "queued");
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a writer-owned key absent from the re-emit is removed, not carried stale", async () => {
  const { store: sessionStore, root } = store();
  try {
    await sessionStore.saveSessionInput({
      id: "queue_stale",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "first",
        intent: intentOf("queue_stale", [ref("m")]),
        conversationInputIntent: { attachments: [ref("m")] },
      },
    });
    // A later event carries text only. The old intent must not linger and claim
    // refs this row no longer means.
    await sessionStore.saveSessionInput({
      id: "queue_stale",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "second" },
    });

    const [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.equal(row!.payload.text, "second");
    assert.equal(
      row!.payload.intent,
      undefined,
      "a preserved key would make the cold path replay a ref the live row dropped",
    );
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a row that never had an admission key gains none", async () => {
  const { store: sessionStore, root } = store();
  try {
    await sessionStore.saveSessionInput({
      id: "queue_plain",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "plain", intent: intentOf("queue_plain", []) },
    });
    await sessionStore.saveSessionInput({
      id: "queue_plain",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "plain again", intent: intentOf("queue_plain", []) },
    });

    const [row] = await sessionStore.listSessionInputs({ sessionID: SESSION });
    assert.equal(
      Object.prototype.hasOwnProperty.call(row!.payload, "sourceCommandType"),
      false,
      "preservation must not invent an absent admission fact",
    );
    assert.equal(row!.payload.text, "plain again");
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a non-JSON legacy payload is replaced instead of failing the write", async () => {
  const { store: sessionStore, root } = store();
  try {
    // The upsert merges the old payload with json_each, which throws on a
    // non-JSON string. A legacy/corrupt row must not make admission fail closed.
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(join(root, "db.sqlite"));
    try {
      raw
        .prepare(
          "insert into session_input (id, session_id, kind, delivery, payload, admitted_sequence, status, time_created, time_updated) values (?, ?, 'sendText', 'queue', 'not json', 0, 'admitted', 0, 0)",
        )
        .run("queue_corrupt", SESSION);
    } finally {
      raw.close();
    }

    await sessionStore.saveSessionInput({
      id: "queue_corrupt",
      sessionID: SESSION,
      kind: "sendText",
      delivery: "queue",
      payload: { text: "recovered", intent: intentOf("queue_corrupt", []) },
    });

    const rows = await sessionStore.listSessionInputs({ sessionID: SESSION });
    const row = rows.find((candidate) => candidate.id === "queue_corrupt");
    assert.equal(row?.payload.text, "recovered");
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});
