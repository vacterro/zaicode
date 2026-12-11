import test from "node:test";
import assert from "node:assert/strict";

// T-693 沙箱回归 oracle：与 packages/ui/test/zaicodeComposerEnterIntent.test.ts
// 同一断言，但只依赖被测源码文件本身，可在无 node_modules 的隔离沙箱中
// 由 Node 内建类型擦除直接运行。排队模式下 Ctrl+Enter 必须映射到不抢占
// 当前执行轮的非中断 guide 投递，而不是 startNow。
import {
  resolveFollowupModifierTooltip,
  resolveOppositeFollowupDelivery,
} from "../../../packages/ui/src/v4/composer/followupModeSettings.ts";

test("the busy composer modifier toggles between non-interrupting guide and queue delivery", () => {
  assert.equal(resolveOppositeFollowupDelivery("queue"), "guide");
  assert.equal(resolveOppositeFollowupDelivery("guide"), "queue");
  assert.deepEqual(
    resolveFollowupModifierTooltip({
      enabled: true,
      canSend: true,
      modifierPressed: true,
      followupMode: "queue",
      isApplePlatform: false,
    }),
    {
      delivery: "guide",
      shortcut: "Ctrl + Enter",
      titleId: "chat.followup.guideCurrent",
    },
  );
});
