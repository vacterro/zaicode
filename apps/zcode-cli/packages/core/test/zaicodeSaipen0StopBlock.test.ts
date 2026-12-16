import assert from "node:assert/strict";
import test from "node:test";
import { HookEventName } from "@zcode/contracts";
import { processHookOutput } from "../src/hooks/output.js";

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
