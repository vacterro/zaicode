import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { MessageId, PartId, SessionId } from "@zcode/contracts";
import { createProjectId } from "@zcode/contracts";
import {
  createSqliteSessionStore,
  deleteSingleSession,
  listAlternateSessionDbPaths,
  readPersistedSessionsStorageDir,
} from "@zcode/adapters/storage";
import { tryRecoverMissingPersistedSession } from "../src/zcode-protocol/session-recovery.js";

test("Handoff 31 §2: readPersistedSessionsStorageDir checks .zaicode/v2/setting.json before .zcode/v2/setting.json", async () => {
  const home = await mkdtemp(join(tmpdir(), "zaicode-h31-paths-"));
  try {
    const zcodeDir = join(home, "custom-zcode-sessions");
    const zaicodeDir = join(home, "custom-zaicode-sessions");
    mkdirSync(join(home, ".zcode", "v2"), { recursive: true });
    writeFileSync(
      join(home, ".zcode", "v2", "setting.json"),
      JSON.stringify({ sessionsStorageDir: zcodeDir }),
    );
    assert.equal(readPersistedSessionsStorageDir(home), zcodeDir);

    mkdirSync(join(home, ".zaicode", "v2"), { recursive: true });
    writeFileSync(
      join(home, ".zaicode", "v2", "setting.json"),
      JSON.stringify({ sessionsStorageDir: zaicodeDir }),
    );
    assert.equal(readPersistedSessionsStorageDir(home), zaicodeDir);

    const primaryDb = join(zaicodeDir, "db.sqlite");
    const altDb = join(zcodeDir, "db.sqlite");
    mkdirSync(zaicodeDir, { recursive: true });
    mkdirSync(zcodeDir, { recursive: true });
    writeFileSync(primaryDb, "");
    writeFileSync(altDb, "");
    const alts = listAlternateSessionDbPaths(primaryDb, {}, { homeDir: home });
    assert.ok(alts.some((p) => p.toLowerCase() === altDb.toLowerCase()), "alternate DB discovered");
    assert.ok(!alts.some((p) => p.toLowerCase() === primaryDb.toLowerCase()), "primary DB excluded");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Handoff 31 §2: recovers missing session header from orphan messages in primary DB preserving sessionId", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-h31-orphan-"));
  const dbPath = join(dir, "primary.sqlite");
  const store = await createSqliteSessionStore({ dbPath });
  try {
    const sid = "sess_h31_orphan_1" as SessionId;
    const mid = "msg_h31_1" as MessageId;
    const pid = "part_h31_1" as PartId;
    await store.createSession({
      id: sid,
      projectID: createProjectId(dir),
      slug: String(sid),
      directory: dir,
      path: dir,
      title: "Original session",
      version: "1",
    });
    await store.saveMessage({
      id: mid,
      sessionID: sid,
      role: "user",
      time: { created: 1700000000000 },
    });
    await store.savePart({
      id: pid,
      sessionID: sid,
      messageID: mid,
      type: "text",
      text: "Recover my history verbatim",
    });

    // Simulate missing session header while orphan message/part rows survive.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec("PRAGMA foreign_keys = OFF; DELETE FROM session WHERE id = 'sess_h31_orphan_1';");
    rawDb.close();

    assert.equal(await store.getSession(sid), null, "header is missing before recovery");

    const result = await tryRecoverMissingPersistedSession({
      sessionStore: store,
      sessionId: sid,
      workspacePath: dir,
      alternateDbPaths: [],
    });
    assert.equal(result.recovered, true);
    assert.equal(result.source, "orphan_messages");
    assert.equal(result.session?.id, sid);

    const restored = await store.getSession(sid);
    assert.equal(restored?.id, sid);
    const msgs = await store.messages({ sessionID: sid });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.parts[0]?.type === "text" ? msgs[0]!.parts[0].text : "", "Recover my history verbatim");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Handoff 31 §2: recovers persisted session non-destructively from alternate storage root DB", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-h31-alt-"));
  const primaryPath = join(dir, "primary.sqlite");
  const altPath = join(dir, "alternate.sqlite");
  const primary = await createSqliteSessionStore({ dbPath: primaryPath });
  const alt = await createSqliteSessionStore({ dbPath: altPath });
  try {
    const sid = "sess_h31_alt_1" as SessionId;
    const mid = "msg_h31_alt_1" as MessageId;
    const pid = "part_h31_alt_1" as PartId;
    await alt.createSession({
      id: sid,
      projectID: createProjectId(dir),
      slug: String(sid),
      directory: dir,
      path: dir,
      title: "Houdini Audit Session",
      version: "1",
    });
    await alt.saveMessage({
      id: mid,
      sessionID: sid,
      role: "user",
      time: { created: 1700000001000 },
    });
    await alt.savePart({
      id: pid,
      sessionID: sid,
      messageID: mid,
      type: "text",
      text: "Persisted in alternate root",
    });

    assert.equal(await primary.getSession(sid), null);

    const recovered = await tryRecoverMissingPersistedSession({
      sessionStore: primary,
      sessionId: sid,
      workspacePath: dir,
      alternateDbPaths: [altPath],
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.source, "alternate_db");
    assert.equal(recovered.sourceDbPath, altPath);

    const inPrimary = await primary.getSession(sid);
    assert.equal(inPrimary?.id, sid);
    assert.equal(inPrimary?.title, "Houdini Audit Session");
    const msgs = await primary.messages({ sessionID: sid });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.parts[0]?.type === "text" ? msgs[0]!.parts[0].text : "", "Persisted in alternate root");

    // Source alternate DB was never modified or deleted.
    assert.equal((await alt.getSession(sid))?.id, sid);

    // Genuinely missing session reports none truthfully.
    const missing = await tryRecoverMissingPersistedSession({
      sessionStore: primary,
      sessionId: "sess_never_existed" as SessionId,
      workspacePath: dir,
      alternateDbPaths: [altPath],
    });
    assert.equal(missing.recovered, false);
    assert.equal(missing.source, "none");
    assert.deepEqual(missing.checkedDbPaths, [altPath]);
  } finally {
    primary.close();
    alt.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("T-744: retention snapshots the transcript and cold recovery restores the same identity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t744-trash-"));
  const dbPath = join(dir, "db.sqlite");
  const store = await createSqliteSessionStore({ dbPath });
  try {
    const sid = "sess_t744_trash_1" as SessionId;
    const mid = "msg_t744_trash_1" as MessageId;
    const pid = "part_t744_trash_1" as PartId;
    await store.createSession({
      id: sid,
      projectID: createProjectId(dir),
      slug: String(sid),
      directory: dir,
      path: dir,
      title: "Retention lost this session",
      version: "1",
    });
    await store.saveMessage({
      id: mid,
      sessionID: sid,
      role: "user",
      time: { created: 1700000002000 },
    });
    await store.savePart({
      id: pid,
      sessionID: sid,
      messageID: mid,
      type: "text",
      text: "Transcript that must survive retention",
    });

    const rawDb = new DatabaseSync(dbPath);
    try {
      assert.equal(deleteSingleSession(rawDb, String(sid), { force: true }), true);
    } finally {
      rawDb.close();
    }
    assert.equal(await store.getSession(sid), null, "retention removed the session row");

    const recovered = await tryRecoverMissingPersistedSession({
      sessionStore: store,
      sessionId: sid,
      workspacePath: dir,
      // The test store is file-backed at a temp path; name it so the trash
      // scan sees the same directory retention wrote to.
      alternateDbPaths: [dbPath],
    });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.source, "trash");
    assert.equal(recovered.session?.id, sid);
    assert.equal(recovered.messageCount, 1);

    const restored = await store.getSession(sid);
    assert.equal(restored?.id, sid);
    assert.equal(restored?.title, "Retention lost this session");
    const msgs = await store.messages({ sessionID: sid });
    assert.equal(msgs.length, 1);
    assert.equal(
      msgs[0]!.parts[0]?.type === "text" ? msgs[0]!.parts[0].text : "",
      "Transcript that must survive retention",
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
