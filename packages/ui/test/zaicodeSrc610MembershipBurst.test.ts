import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bumpTaskListMembershipVersion,
  bumpTaskListMembershipVersionForWorkspaceEvent,
  getTaskListMembershipVersion,
  subscribeTaskListMembershipVersion,
} from "../src/v4/taskListMembershipVersion.js";

// SRC-610:R013 (audit H7): a burst of task-list change events costs one membership refresh.

const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 150));

test("SRC-610:R013 a burst of bumps inside one frame publishes one new version", async () => {
  let notified = 0;
  const off = subscribeTaskListMembershipVersion(() => { notified += 1; });
  const before = getTaskListMembershipVersion();
  for (let i = 0; i < 40; i += 1) bumpTaskListMembershipVersion();
  for (let i = 0; i < 10; i += 1) {
    bumpTaskListMembershipVersionForWorkspaceEvent({ workspacePath: "C:\\p", taskId: `t${i}`, reason: "pinned" });
  }
  assert.equal(getTaskListMembershipVersion(), before, "readers are told after the frame, not per bump");
  assert.equal(notified, 0);
  await nextFrame();
  assert.equal(notified, 1, "one refresh for the whole burst");
  assert.notEqual(getTaskListMembershipVersion(), before);
  const afterBurst = getTaskListMembershipVersion();
  bumpTaskListMembershipVersion();
  await nextFrame();
  assert.equal(notified, 2, "a later bump publishes again");
  assert.ok(getTaskListMembershipVersion() > afterBurst);
  await nextFrame();
  assert.equal(notified, 2, "nothing more without a bump");
  off();
});
