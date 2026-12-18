import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProjectId, SessionId } from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

test("foreground storage preserves the current attempt across restart and accepts its first matching terminal only", async () => {
  const root = mkdtempSync(join(tmpdir(), "zcode-foreground-turn-"));
  const dbPath = join(root, "store.sqlite");
  const sessionID = "sess_foreground" as SessionId;
  let store = new SqliteSessionStore({ dbPath });
  try {
    await store.createSession({
      id: sessionID, projectID: "proj_foreground" as ProjectId, slug: "foreground",
      directory: root, title: "Foreground", version: "test",
    });
    await store.saveForegroundTurn({ sessionID, turnId: "old", inputId: "attempt-1", at: 1 });
    await store.saveForegroundTurn({ sessionID, turnId: "old", outcome: "stopped", at: 2 });
    assert.equal((await store.listForegroundTurns([sessionID]))[0]?.outcome, "stopped");
    const next = { sessionID, turnId: "current", inputId: "attempt-2", executionId: "owner", at: 3 };
    await store.saveForegroundTurn(next);
    store.close();
    store = new SqliteSessionStore({ dbPath });
    await store.saveForegroundTurn({ sessionID, turnId: "old", outcome: "completed", at: 4 });
    await store.recordAppliedForegroundStop(sessionID, "stale-owner");
    assert.deepEqual(await store.listForegroundTurns([sessionID]), [next]);
    await store.recordAppliedForegroundStop(sessionID, "owner");
    store.close();
    store = new SqliteSessionStore({ dbPath });
    assert.deepEqual(await store.listForegroundTurns([sessionID]), [{ ...next, operatorStopApplied: true }]);
    await store.saveForegroundTurn({ sessionID, turnId: "current", outcome: "completed", at: 5 });
    await store.saveForegroundTurn({ sessionID, turnId: "current", outcome: "interrupted", at: 6 });
    await store.saveForegroundTurn({ sessionID, turnId: "current", at: 7 });
    assert.deepEqual(await store.listForegroundTurns([sessionID]), [
      { ...next, at: 5, operatorStopApplied: true, outcome: "completed" },
    ]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
