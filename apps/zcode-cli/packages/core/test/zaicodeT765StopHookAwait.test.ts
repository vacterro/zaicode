import assert from "node:assert/strict";
import test from "node:test";
import { HookEventName } from "@zcode/contracts";
import { processHookOutput } from "../src/hooks/output.js";
import { shouldContinueAfterStopHooks } from "../src/runtime/methods/hooks.js";

test("XXVII: a gated Stop continuation does not re-enter the model", () => {
  const awaitDisposition = {
    kind: "core-unit",
    ticket: "T-2328",
    pid: 27732,
    since: "2026-12-07T22:19:40Z",
    treeFrozen: true,
    refusalCode: "TREE_UNDER_TEST",
    awaitRule: "await the gate's completion through the host's background-job signal",
  };
  const result = processHookOutput(HookEventName.Stop, {
    continue: true,
    additionalContext: "read saipen/phases/review.md and execute that phase's Work",
    saipenAwait: awaitDisposition,
  });
  assert.equal(result.stopShouldContinue, true, "the hook's directive is recorded");
  assert.deepEqual(result.saipenAwait, awaitDisposition, "the canonical wait disposition is carried");
  assert.equal(
    shouldContinueAfterStopHooks(result, 0),
    false,
    "a gated continuation yields to the background job instead of another model request",
  );
});

test("XXVII: an ordinary continuation still continues", () => {
  const result = processHookOutput(HookEventName.Stop, {
    continue: true,
    additionalContext: "execute the next phase",
  });
  assert.equal(result.saipenAwait, undefined);
  assert.equal(shouldContinueAfterStopHooks(result, 0), true);
});

test("XXVII: the wait disposition is a Stop-event field only", () => {
  const result = processHookOutput(HookEventName.UserPromptSubmit, {
    saipenAwait: { pid: 1 },
  });
  assert.equal(result.saipenAwait, undefined);
});
