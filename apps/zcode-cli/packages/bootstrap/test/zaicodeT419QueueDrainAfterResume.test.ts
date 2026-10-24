import assert from "node:assert/strict";
import test from "node:test";
import { decideQueueDrainAfterResume } from "../src/zcode-protocol/queue-drain-after-resume.js";

// T-419: 冷恢复后队列重评。旧实现把「head 不可见」当成结束条件，于是恢复出来的
// 队列永远不会被求值——这正是 packaged acceptance 里 queueDrained=false 的成因。

test("waits for the projection instead of abandoning an invisible head", () => {
  assert.equal(
    decideQueueDrainAfterResume({ recordStillCurrent: true, headVisible: false, remainingChecks: 20 }),
    "wait",
  );
  assert.equal(
    decideQueueDrainAfterResume({ recordStillCurrent: true, headVisible: false, remainingChecks: 1 }),
    "wait",
  );
});

test("evaluates once the recovered head becomes visible", () => {
  assert.equal(
    decideQueueDrainAfterResume({ recordStillCurrent: true, headVisible: true, remainingChecks: 0 }),
    "evaluate",
  );
});

test("gives up only after the bounded wait is exhausted", () => {
  assert.equal(
    decideQueueDrainAfterResume({ recordStillCurrent: true, headVisible: false, remainingChecks: 0 }),
    "giveUp",
  );
});

test("a replaced session record invalidates the old ticket even with a visible head", () => {
  assert.equal(
    decideQueueDrainAfterResume({ recordStillCurrent: false, headVisible: true, remainingChecks: 20 }),
    "giveUp",
  );
});

test("an empty projection keeps waiting rather than treating emptiness as drained", () => {
  // 恢复出零项时 head 永远不可见；此路径只做有界等待，不得据此调用
  // completeExternalQueueDrain 把 guide 放行。
  const decisions = [20, 10, 1].map((remainingChecks) =>
    decideQueueDrainAfterResume({ recordStillCurrent: true, headVisible: false, remainingChecks }),
  );
  assert.deepEqual(decisions, ["wait", "wait", "wait"]);
});
