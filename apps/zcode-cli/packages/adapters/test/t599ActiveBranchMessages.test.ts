import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  selectActiveConversationBranch,
  type MessageId,
  type SessionId,
} from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

async function seedMessages(
  store: SqliteSessionStore,
  sessionID: SessionId,
  count: number,
  prefix: string,
  baseTime: number,
): Promise<MessageId[]> {
  const ids: MessageId[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = createMessageId(`${prefix}_${String(i).padStart(3, "0")}`);
    ids.push(id);
    await store.saveMessage({
      id,
      sessionID,
      role: i % 2 === 0 ? "user" : "assistant",
      time: { created: baseTime + i * 10 },
      ...(i % 2 === 1
        ? {
            parentID: ids[i - 1]!,
            cost: 0,
            tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          }
        : {}),
    } as never);
    await store.savePart({
      id: createPartId(`prt_${prefix}_${i}`),
      sessionID,
      messageID: id,
      type: "text",
      text: `body:${prefix}:${i}`,
    });
  }
  return ids;
}

test("T-599: activeBranchMessages matches selectActiveConversationBranch across clear, post-clear, rewind+kept, and limits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-t599-branch-"));
  const store = new SqliteSessionStore({ dbPath: join(dir, "db.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionID = createSessionId("sess_t599_branch");
  await store.createSession({
    id: sessionID,
    projectID: createProjectId("proj_t599"),
    slug: "t599-branch",
    directory: dir,
    title: "T-599 branch test",
    version: "1.0.0",
  });

  const deadIds = await seedMessages(store, sessionID, 20, "dead", 1_000);
  const cutId = deadIds.at(-1)!;

  // 1. Fresh CLEAR: keptMessageIDs = [], no post-cut rows -> empty active branch.
  const emptyClear = await store.activeBranchMessages({
    sessionID,
    branchCutAfterMessageID: cutId,
    keptMessageIDs: [],
  });
  assert.deepEqual(emptyClear, []);

  // 2. New messages appended after CLEAR.
  const liveIds = await seedMessages(store, sessionID, 6, "live", 2_000);
  const full = await store.messages({ sessionID });

  const afterClearSql = await store.activeBranchMessages({
    sessionID,
    branchCutAfterMessageID: cutId,
    keptMessageIDs: [],
  });
  const afterClearExpected = selectActiveConversationBranch(full, {
    branchCutAfterMessageId: cutId,
    rewindKeptMessageIds: [],
    rewindTargetMessageId: deadIds[0]!,
  });
  assert.deepEqual(afterClearSql, afterClearExpected);
  assert.deepEqual(afterClearSql.map((m) => m.info.id), liveIds);

  // 3. Partial rewind with non-empty keptMessageIDs + post-cut messages + various limits.
  const kept = [deadIds[0]!, deadIds[1]!, deadIds[4]!];
  const fullRewindExpected = selectActiveConversationBranch(full, {
    branchCutAfterMessageId: cutId,
    rewindKeptMessageIds: kept,
    rewindTargetMessageId: deadIds[5]!,
  });
  const fullRewindSql = await store.activeBranchMessages({
    sessionID,
    branchCutAfterMessageID: cutId,
    keptMessageIDs: kept,
  });
  assert.deepEqual(fullRewindSql, fullRewindExpected);

  for (const limit of [2, 6, 7, 20]) {
    const boundedSql = await store.activeBranchMessages({
      sessionID,
      branchCutAfterMessageID: cutId,
      keptMessageIDs: kept,
      limit,
    });
    assert.deepEqual(boundedSql, fullRewindExpected.slice(-limit), `limit=${limit} must match`);
  }

  // 4. Missing branchCutAfterMessageID falls back to kept-only, matching selectActiveConversationBranch.
  const missingCutId = createMessageId("msg_missing_cut");
  const missingSql = await store.activeBranchMessages({
    sessionID,
    branchCutAfterMessageID: missingCutId,
    keptMessageIDs: kept,
  });
  const missingExpected = selectActiveConversationBranch(full, {
    branchCutAfterMessageId: missingCutId,
    rewindKeptMessageIds: kept,
    rewindTargetMessageId: deadIds[5]!,
  });
  assert.deepEqual(missingSql, missingExpected);
});
