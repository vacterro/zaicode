import assert from "node:assert/strict";
import test from "node:test";
import { HookEventName } from "@zcode/contracts";
import { processHookOutput } from "../src/hooks/output.js";
import { InMemoryHookRunner } from "../src/hooks/runner.js";
import { shouldContinueAfterStopHooks } from "../src/runtime/methods/hooks.js";

/**
 * SAIHANDOFF XXVIII C: the 0.0.1 Stop hook answers {"decision":"block",...}
 * while work remains actionable. That answer must reach stopShouldContinue and
 * carry the reason back to the model — SAIPEN's Stop answer is the whole contract.
 */
test("SAIPEN 0.0.1 Stop block re-enters the model with the reason", () => {
  const result = processHookOutput(HookEventName.Stop, {
    decision: "block",
    reason: "SAIPEN: goal g1 is still open; wire the lexer",
  });
  assert.equal(result.stopShouldContinue, true);
  assert.equal(result.blockRequested, true);
  assert.ok(
    result.additionalContexts.includes("SAIPEN: goal g1 is still open; wire the lexer"),
    "the block reason is handed back to the model",
  );
});

test("a silent Stop answer (nothing actionable) lets the run end", () => {
  const result = processHookOutput(HookEventName.Stop, undefined);
  assert.equal(result.stopShouldContinue, undefined);
  assert.equal(result.blockRequested, undefined);
});

function stopInput() {
  return {
    hookEventName: HookEventName.Stop,
    sessionId: "sess-stop-1",
    traceId: "trace-1",
    turnId: "turn-1",
    cwd: "V:/work",
    mode: "build",
    timestamp: new Date().toISOString(),
    toolCallCount: 1,
    responsePreview: "",
    responseText: "",
  } as never;
}

function stopRunner(saipen: boolean) {
  return new InMemoryHookRunner({
    hooks: [
      {
        event: HookEventName.Stop,
        source: saipen ? "saipen0" : "other",
        ...(saipen ? { saipen: true } : {}),
        callback: async () => ({ decision: "block", reason: "SAIPEN: keep carrying cc" }),
      } as never,
    ],
  });
}

test("SAIHANDOFF XXVIII add-2: a SAIPEN 0.x Stop block is not cut by the fixed continuation cap", async () => {
  const result = await stopRunner(true).run(stopInput());
  assert.equal(result.stopShouldContinue, true);
  assert.equal(result.saipenStopContinue, true);
  assert.equal(shouldContinueAfterStopHooks(result, 3), true, "count 3 (the old cap) still continues");
  assert.equal(shouldContinueAfterStopHooks(result, 10), true, "no fixed cap for SAIPEN 0.x");
});

test("the fixed cap still applies to every other (non-SAIPEN) hook", async () => {
  const result = await stopRunner(false).run(stopInput());
  assert.equal(result.stopShouldContinue, true);
  assert.equal(result.saipenStopContinue, undefined);
  assert.equal(shouldContinueAfterStopHooks(result, 2), true);
  assert.equal(shouldContinueAfterStopHooks(result, 3), false);
});
