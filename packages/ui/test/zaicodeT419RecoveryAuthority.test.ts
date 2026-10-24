// T-419 / Workstream E：队列恢复不得产生新的 operator authority。
//
// 缺陷场景：重启后把 durable admitted 输入重放回队列，如果恢复路径自己把
// paused/operator_required 的项翻成可自动执行，或用存储里的命令文本（`cc`、
// `goal cc all`）冒充新的 operator 指令，那么「恢复队列」就变成了「恢复权限」。
//
// 这里只固定纯判定：恢复项经 auto-drain 闸门时，operator authority 类别必须是
// 不可自动恢复的；只有真正的 transient 失败才允许自动重试。
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyQueuePause,
  isQueuePauseRecoverable,
} from "../src/zaicode/zaicodeQueueAutoResume.js";

test("a recovered queue paused by SAIPEN operator authority never auto-resumes", () => {
  const operatorGate = {
    pauseReason: "error",
    pauseOrigin: "system" as const,
    pauseReasonCode: "guard.recognizedContinueSaipenOperator",
  };
  assert.equal(classifyQueuePause(operatorGate), "operator_required");
  assert.equal(isQueuePauseRecoverable(operatorGate), false);
});

test("a queue the operator paused by hand stays paused across recovery", () => {
  const manual = { pauseReason: "manual", pauseOrigin: "user" as const };
  assert.equal(classifyQueuePause(manual), "operator_required");
  assert.equal(isQueuePauseRecoverable(manual), false);

  const stopped = { pauseReason: "stopped", pauseOrigin: "user" as const, pauseReasonCode: "operator_stopped" };
  assert.equal(classifyQueuePause(stopped), "permanent");
  assert.equal(isQueuePauseRecoverable(stopped), false);
});

test("recovery does not launder a SAIPEN refusal into an auto-retry", () => {
  for (const pauseReasonCode of [
    "guard.recognizedContinueSaipenRefused",
    "guard.recognizedContinueSaipenValve",
    "guard.recognizedContinueAuthorizationExpired",
    "guard.recognizedContinueOperatorAuthorizationRequired",
  ]) {
    const facts = { pauseReason: "error", pauseOrigin: "system" as const, pauseReasonCode };
    assert.equal(
      isQueuePauseRecoverable(facts),
      false,
      `${pauseReasonCode} must never be auto-retried after recovery`,
    );
  }
});

test("only a genuine transient failure is auto-retryable after recovery", () => {
  for (const pauseReasonCode of ["promotion_failed", "transport_disconnect", "network_error"]) {
    assert.equal(
      isQueuePauseRecoverable({ pauseReason: "error", pauseOrigin: "system", pauseReasonCode }),
      true,
      pauseReasonCode,
    );
  }
});

test("an unknown refusal code is never treated as recoverable", () => {
  assert.equal(
    isQueuePauseRecoverable({
      pauseReason: "error",
      pauseOrigin: "system",
      pauseReasonCode: "some.future.refusal",
    }),
    false,
  );
});
