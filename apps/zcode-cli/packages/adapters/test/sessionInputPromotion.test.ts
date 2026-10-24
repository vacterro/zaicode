import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import type { MessageInfo } from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

// T-419: promotion is the one place that may write a user turn. A lost ACK, a
// second window, or a resume racing the drain must never write a second turn for
// the same admitted input.

function store(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t419-promote-"));
  const sessionStore = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  sessionStore.createSession({
    id: "sess_t419" as any,
    projectID: "proj_t419" as any,
    slug: "t419",
    directory: root,
    title: "t419",
    version: "test",
  });
  return { store: sessionStore, root };
}

async function admit(sessionStore: SqliteSessionStore, id: string, text: string) {
  await sessionStore.saveSessionInput({
    id,
    sessionID: "sess_t419" as any,
    kind: "sendText",
    delivery: "queue",
    payload: { text, intent: { sourceCommandId: `cmd_${id}`, admissionSeq: 1, admittedAt: 1 } },
  });
}

function userMessage(id: string, text: string): MessageInfo {
  return {
    id: id as any,
    sessionID: "sess_t419" as any,
    role: "user",
    time: { created: 1 },
    agent: "build",
    anchor: { origin: "realUser", sourceCommandId: `cmd_${id}` },
  } as MessageInfo;
}

test("a repeated promote reuses the first message instead of writing a second turn", async () => {
  const { store: sessionStore, root } = store();
  try {
    await admit(sessionStore, "queue_one", "hello");

    const first = await sessionStore.promoteSessionInput({
      id: "queue_one",
      sessionID: "sess_t419" as any,
      message: userMessage("msg_one", "hello"),
      parts: [
        {
          id: "part_one" as any,
          messageID: "msg_one" as any,
          sessionID: "sess_t419" as any,
          type: "text" as any,
          text: "hello",
          time: { created: 1 },
        } as any,
      ],
    });

    // Second attempt mimics a lost ACK retry / a second window racing the drain.
    const second = await sessionStore.promoteSessionInput({
      id: "queue_one",
      sessionID: "sess_t419" as any,
      message: userMessage("msg_two", "hello"),
      parts: [
        {
          id: "part_two" as any,
          messageID: "msg_two" as any,
          sessionID: "sess_t419" as any,
          type: "text" as any,
          text: "hello",
          time: { created: 2 },
        } as any,
      ],
    });

    assert.ok(first);
    assert.ok(second);
    assert.equal(first.messageID, "msg_one");
    assert.equal(second.messageID, "msg_one", "retry must reuse the committed message id");
    assert.equal(second.promotedSequence, first.promotedSequence);

    const messages = await sessionStore.messages({ sessionID: "sess_t419" as any });
    assert.equal(messages.filter((message) => message.info.role === "user").length, 1);

    const record = (await sessionStore.listSessionInputs({
      sessionID: "sess_t419" as any,
      status: "promoted",
    }))[0];
    assert.equal(record?.promotedMessageID, "msg_one");
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a promotion that concurrently lost its admitted row fails instead of double-writing", async () => {
  const { store: sessionStore, root } = store();
  try {
    await admit(sessionStore, "queue_cancel", "hello");
    await sessionStore.settleSessionInput?.({
      id: "queue_cancel",
      sessionID: "sess_t419" as any,
      status: "cancelled",
      reason: "user_cancelled",
    });

    await assert.rejects(
      sessionStore.promoteSessionInput({
        id: "queue_cancel",
        sessionID: "sess_t419" as any,
        message: userMessage("msg_cancel", "hello"),
        parts: [],
      }),
      /no longer promotable/,
    );

    const messages = await sessionStore.messages({ sessionID: "sess_t419" as any });
    assert.equal(
      messages.filter((message) => message.info.role === "user").length,
      0,
      "a non-promotable input must not leave a user turn behind",
    );
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the ledger orders admitted rows by admission sequence", async () => {
  const { store: sessionStore, root } = store();
  try {
    await admit(sessionStore, "queue_a", "first");
    await admit(sessionStore, "queue_b", "second");
    await admit(sessionStore, "queue_c", "third");

    const rows = await sessionStore.listSessionInputs({
      sessionID: "sess_t419" as any,
      status: "admitted",
    });
    assert.deepEqual(
      rows.map((row) => row.id),
      ["queue_a", "queue_b", "queue_c"],
    );
  } finally {
    sessionStore.close?.();
    rmSync(root, { recursive: true, force: true });
  }
});
