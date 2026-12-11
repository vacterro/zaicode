import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@zcode/contracts";
import { createProjectId } from "@zcode/contracts";
import {
  createSqliteSessionStore,
  deleteSingleSession,
  sessionTrashPath,
} from "@zcode/adapters/storage";
import { DatabaseSync } from "node:sqlite";
import { tryRecoverMissingPersistedSession } from "../src/zcode-protocol/session-recovery.js";
import { ColdSessionResumeCoordinator } from "../src/zcode-protocol-v4/cold-session-resume.js";

/**
 * T-748 / MODE2-37 §4: recovery must distinguish proven absence from every
 * condition that merely prevented the inspection. Only CONFIRMED_MISSING may
 * drive a silent fresh-chat fallback; the others keep the identity and retry.
 */

async function withStore(
  fn: (ctx: {
    store: Awaited<ReturnType<typeof createSqliteSessionStore>>;
    dir: string;
    dbPath: string;
  }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zcode-t748-recovery-"));
  const dbPath = join(dir, "db.sqlite");
  const store = await createSqliteSessionStore({ dbPath });
  try {
    await fn({ store, dir, dbPath });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function seedSession(
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>,
  dir: string,
  id: string,
  time?: number,
): Promise<void> {
  await store.createSession({
    id: id as SessionId,
    projectID: createProjectId(dir),
    slug: id,
    directory: dir,
    path: dir,
    title: `T-748 ${id}`,
    version: "1",
    ...(time !== undefined ? { time: { created: time, updated: time } } : {}),
  });
}

test("T-748 S02/S05: a fully inspected absence is CONFIRMED_MISSING", async () => {
  await withStore(async ({ store, dir }) => {
    const result = await tryRecoverMissingPersistedSession({
      sessionStore: store,
      sessionId: "sess_t748_absent" as SessionId,
      workspacePath: dir,
      alternateDbPaths: [],
    });
    assert.equal(result.recovered, false);
    assert.equal(result.outcome, "CONFIRMED_MISSING");
  });
});

test("T-748 S05: a store read failure is STORAGE_UNAVAILABLE, never data loss", async () => {
  await withStore(async ({ store, dir }) => {
    const wrapper = Object.create(store) as typeof store;
    wrapper.messages = async () => {
      throw new Error("SQLITE_BUSY: database is locked");
    };
    const result = await tryRecoverMissingPersistedSession({
      sessionStore: wrapper,
      sessionId: "sess_t748_locked" as SessionId,
      workspacePath: dir,
      alternateDbPaths: [],
    });
    assert.equal(result.recovered, false);
    assert.equal(result.outcome, "STORAGE_UNAVAILABLE");
  });
});

test("T-748: an unreadable trash snapshot is RECOVERY_FAILED, not absence", async () => {
  await withStore(async ({ store, dir, dbPath }) => {
    const sid = "sess_t748_corrupt_trash";
    await seedSession(store, dir, sid, Date.now() - 60 * 60 * 1000);
    const rawDb = new DatabaseSync(dbPath);
    try {
      assert.equal(deleteSingleSession(rawDb, sid, { force: true }), true);
    } finally {
      rawDb.close();
    }
    await writeFile(sessionTrashPath(dbPath, sid), Buffer.from("not a gzip payload"));

    const result = await tryRecoverMissingPersistedSession({
      sessionStore: store,
      sessionId: sid as SessionId,
      workspacePath: dir,
      alternateDbPaths: [],
    });
    assert.equal(result.recovered, false);
    assert.equal(result.outcome, "RECOVERY_FAILED");
    assert.equal(await store.getSession(sid as SessionId), null);
  });
});

test("T-748 S08: an explicit operator delete is INTENTIONALLY_DELETED and never resurrected", async () => {
  await withStore(async ({ store, dir }) => {
    const sid = "sess_t748_operator_delete";
    await seedSession(store, dir, sid, Date.now() - 60 * 60 * 1000);
    assert.equal(
      await store.deleteSession(sid as SessionId, { resolvePendingWork: true }),
      true,
    );
    assert.equal(await store.getSession(sid as SessionId), null);

    const result = await tryRecoverMissingPersistedSession({
      sessionStore: store,
      sessionId: sid as SessionId,
      workspacePath: dir,
      alternateDbPaths: [],
    });
    assert.equal(result.recovered, false);
    assert.equal(result.outcome, "INTENTIONALLY_DELETED");
    assert.equal(
      await store.getSession(sid as SessionId),
      null,
      "history the operator deleted must not reappear through recovery",
    );
  });
});

test("T-748 §4: subscribe faults carry the disposition (only proven absence is sessionNotFound)", async () => {
  async function faultFor(outcome: "CONFIRMED_MISSING" | "STORAGE_UNAVAILABLE" | "RECOVERY_FAILED"): Promise<string> {
    const coordinator = new ColdSessionResumeCoordinator({
      resumePersistedSession: async () => ({ status: "notFound", recoveryOutcome: outcome }),
    });
    try {
      await coordinator.ensureResumed("sess_t748_fault");
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error("expected ensureResumed to reject");
  }

  assert.match(await faultFor("CONFIRMED_MISSING"), /fault\.subscribe\.sessionNotFound/);
  assert.doesNotMatch(await faultFor("CONFIRMED_MISSING"), /sessionStorageUnavailable/);
  for (const temporary of ["STORAGE_UNAVAILABLE", "RECOVERY_FAILED"] as const) {
    const message = await faultFor(temporary);
    assert.match(message, /fault\.subscribe\.sessionStorageUnavailable/);
    assert.doesNotMatch(message, /fault\.subscribe\.sessionNotFound/);
  }
});
