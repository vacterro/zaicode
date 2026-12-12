import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { zaicodeTaskRowDeleteTarget } from "../src/zaicode/zaicodeTaskRowMiddleClick.js";

/**
 * T-813: middle-click delete failed with "列表 mutation 无法解析唯一 source ...
 * matches=0". The Host (windowHostControllerService resolveMutationAddress)
 * matches a list row on task id, path and workspace identity; the row delete
 * left the identity out.
 */

// The Host's row match, as windowHostControllerService.ts writes it.
const hostMatches = (
  rows: { taskId: string; workspacePath: string; workspaceIdentity?: string }[],
  params: { taskId: string; workspacePath: string; workspaceIdentity?: string },
) =>
  rows.filter(
    (row) =>
      row.taskId === params.taskId &&
      row.workspacePath === params.workspacePath &&
      row.workspaceIdentity === params.workspaceIdentity,
  );

test("T-813: an identity-bound row is found by the delete target", () => {
  const row = { taskId: "sess_b9b7", workspacePath: "V:/p", workspaceIdentity: "repo:abc" };
  const target = zaicodeTaskRowDeleteTarget(row);
  assert.deepEqual(target, row);
  assert.equal(hostMatches([row], target).length, 1);
});

test("T-813: a row without identity stays without one; blank identity is dropped", () => {
  const plain = { taskId: "t1", workspacePath: "V:/p" };
  assert.deepEqual(zaicodeTaskRowDeleteTarget(plain), plain);
  assert.equal(hostMatches([plain], zaicodeTaskRowDeleteTarget(plain)).length, 1);
  assert.equal("workspaceIdentity" in zaicodeTaskRowDeleteTarget({ ...plain, workspaceIdentity: "  " }), false);
  assert.equal("workspaceIdentity" in zaicodeTaskRowDeleteTarget({ ...plain, workspaceIdentity: null }), false);
});

test("T-813: the task row's middle-click delete sends the row identity", () => {
  const source = readFileSync(new URL("../src/TaskListItem.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("zaicodeTaskRowDeleteTarget({"));
  assert.ok(source.includes("workspaceIdentity: task.workspaceIdentity,"));
  assert.ok(!source.includes("deleteTask({ workspacePath, taskId: task.taskId })"));
});
