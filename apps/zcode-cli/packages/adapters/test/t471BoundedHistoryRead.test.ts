import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import test from "node:test";
import type { MessageInfo } from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

// T-471 R002: the first frame needs the tail of a conversation, but the read
// returned the whole transcript and the caller sliced afterwards. Measured on a
// real 25k-message session: 252 MB of part payload read to paint 0.2% of it.
// `limit` must therefore (a) actually bound what is read and (b) be byte-for-byte
// the tail of the unbounded read, or the optimisation silently rewrites history.

const SESSION = "sess_t471" as any;

function makeStore(): { store: SqliteSessionStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-t471-history-"));
  const store = new SqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  store.createSession({
    id: SESSION,
    projectID: "proj_t471" as any,
    slug: "t471",
    directory: root,
    title: "t471",
    version: "test",
  });
  return { store, root };
}

function message(id: string, created: number): MessageInfo {
  return {
    id: id as any,
    sessionID: SESSION,
    role: "user",
    time: { created },
    agent: "build",
    anchor: { origin: "realUser" },
  } as MessageInfo;
}

function part(messageId: string, id: string, text: string, created: number) {
  return {
    id: id as any,
    messageID: messageId as any,
    sessionID: SESSION,
    type: "text" as any,
    text,
    time: { created },
  } as any;
}

async function seed(store: SqliteSessionStore, count: number) {
  for (let index = 0; index < count; index += 1) {
    const id = `msg_${String(index).padStart(3, "0")}`;
    const created = 1_000 + index;
    await store.saveMessage(message(id, created));
    await store.savePart(part(id, `part_${index}_a`, `body ${index}`, created));
    await store.savePart(part(id, `part_${index}_b`, `extra ${index}`, created));
  }
}

test("T-471 RED: a limited read returns only the tail, in transcript order", async () => {
  const { store, root } = makeStore();
  try {
    await seed(store, 40);

    const all = await store.messages({ sessionID: SESSION });
    const tail = await store.messages({ sessionID: SESSION, limit: 5 });

    assert.equal(all.length, 40);
    assert.equal(tail.length, 5, "limit must bound the number of messages returned");
    assert.deepEqual(
      tail.map((entry) => entry.info.id),
      all.slice(-5).map((entry) => entry.info.id),
      "the limited read must be exactly the tail of the unbounded read, same order",
    );

    // The old bug read every part and decoded it even when one message was wanted.
    const partsRead = tail.reduce((sum, entry) => sum + entry.parts.length, 0);
    assert.equal(partsRead, 10, "only the returned messages' parts may be decoded");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-471 GREEN control: no limit still returns the whole transcript unchanged", async () => {
  const { store, root } = makeStore();
  try {
    await seed(store, 12);

    const all = await store.messages({ sessionID: SESSION });
    assert.equal(all.length, 12);
    assert.deepEqual(
      all.map((entry) => entry.info.id),
      Array.from({ length: 12 }, (_, index) => `msg_${String(index).padStart(3, "0")}`),
      "unbounded reads keep their original transcript order",
    );
    assert.equal(
      all.reduce((sum, entry) => sum + entry.parts.length, 0),
      24,
      "unbounded reads keep every part",
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-471 boundary: a limit larger than the transcript equals the full read", async () => {
  const { store, root } = makeStore();
  try {
    await seed(store, 7);

    const all = await store.messages({ sessionID: SESSION });
    for (const limit of [7, 8, 500]) {
      const bounded = await store.messages({ sessionID: SESSION, limit });
      assert.deepEqual(
        bounded,
        all,
        `limit ${limit} at or above the transcript size must be identical to no limit`,
      );
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-471 boundary: zero or negative limits stay unbounded, never empty", async () => {
  const { store, root } = makeStore();
  try {
    await seed(store, 4);

    const all = await store.messages({ sessionID: SESSION });
    for (const limit of [0, -1]) {
      const bounded = await store.messages({ sessionID: SESSION, limit });
      assert.deepEqual(
        bounded,
        all,
        `limit ${limit} must fall back to the full read, not silently empty the transcript`,
      );
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("T-471 boundary: an empty session reads as empty under either form", async () => {
  const { store, root } = makeStore();
  try {
    assert.deepEqual(await store.messages({ sessionID: SESSION }), []);
    assert.deepEqual(await store.messages({ sessionID: SESSION, limit: 5 }), []);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
