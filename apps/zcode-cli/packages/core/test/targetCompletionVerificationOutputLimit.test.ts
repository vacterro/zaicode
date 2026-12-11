import assert from "node:assert/strict";
import test from "node:test";
import {
  TARGET_VERIFIER_MAX_OUTPUT_TOKENS,
  targetVerifierMaxOutputTokens,
} from "../src/runtime/methods/target-completion-verification-telemetry.js";

test("T-781: goal verifier output cap respects the non-streaming provider limit", () => {
  assert.equal(TARGET_VERIFIER_MAX_OUTPUT_TOKENS, 65_536);
  assert.equal(targetVerifierMaxOutputTokens(131_000), 65_536);
  assert.equal(targetVerifierMaxOutputTokens(32_000), 32_000);
  assert.equal(targetVerifierMaxOutputTokens(undefined), 65_536);
});
