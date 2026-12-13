import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { useZCodeSessionStore } from "../src/store/zcodeSessionStore.js";
import {
  resetZaicodeCleanupFenceForTest,
  retireSessions,
} from "../src/zaicode/zaicodeCleanupFence.js";
import {
  registerZaicodeGoalIntent,
  resetZaicodeGoalIntentsForTest,
  stopZaicodeGoalsOfRetiredSessions,
  zaicodeGoalIntentById,
} from "../src/zaicode/zaicodeGoalSupervisor.js";

/**
 * T-726: deleting the OPEN session from its row said "Deleted" and left an empty "…" row: the row
 * dropped only the session's projection, so the pane still had the deleted session selected.
 */
const source = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("T-726: the row's delete retires the session after the Host confirmed it", () => {
  const row = source("TaskListItem.tsx");
  const deleted = row.indexOf("await taskService.deleteTask(");
  const retired = row.indexOf("retireSessions([task.taskId]);");
  const told = row.indexOf('id: "taskList.deleteDone"');
  assert.ok(deleted > 0 && retired > deleted && told > retired);
});

test("T-726: retiring a session leaves it when it is open, and only it", () => {
  const before = useZCodeSessionStore.getState().workspaces;
  try {
    const workspace = (activeTaskId: string) =>
      ({ activeTaskId, draftRuntime: { status: "idle", error: null } }) as never;
    useZCodeSessionStore.setState({ workspaces: { a: workspace("gone"), b: workspace("kept") } });
    retireSessions(["gone"]);
    const { workspaces } = useZCodeSessionStore.getState();
    assert.equal(workspaces.a?.activeTaskId, null);
    assert.equal(workspaces.b?.activeTaskId, "kept");
  } finally {
    useZCodeSessionStore.setState({ workspaces: before });
    resetZaicodeCleanupFenceForTest();
  }
});

test("T-726: Clear idle no longer closes an open session it did not delete", () => {
  assert.ok(!source("zaicode/ZaicodeClearAllSessionsButton.tsx").includes("activeTaskId"));
  assert.ok(!source("zaicode/zaicodeClearAllSessions.ts").includes("onDeselectActiveSession"));
});

test("T-726: a deleted session takes its own goal with it and no other", () => {
  resetZaicodeGoalIntentsForTest();
  const own = registerZaicodeGoalIntent({
    projectKey: "p",
    sessionId: "gone",
    objective: "cc all",
  });
  const other = registerZaicodeGoalIntent({
    projectKey: "p",
    sessionId: "kept",
    objective: "fix it",
  });
  const unbound = registerZaicodeGoalIntent({
    projectKey: "p",
    sessionId: null,
    objective: "new prompt",
  });
  assert.equal(stopZaicodeGoalsOfRetiredSessions(["gone"]), 1);
  assert.equal(zaicodeGoalIntentById(own.intent.intentId)?.outcome, "stopped");
  assert.equal(zaicodeGoalIntentById(other.intent.intentId)?.outcome, "active");
  assert.equal(zaicodeGoalIntentById(unbound.intent.intentId)?.outcome, "active");
  assert.match(
    source("zaicode/zaicodeGoalSupervisor.ts"),
    /subscribeSessionRetirement\(stopZaicodeGoalsOfRetiredSessions\);/,
  );
  resetZaicodeGoalIntentsForTest();
});
