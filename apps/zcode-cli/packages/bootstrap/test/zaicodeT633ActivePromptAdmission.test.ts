import assert from "node:assert/strict";
import { test } from "node:test";
import {
  V4PromptRejectedError,
  v4PromptRejectReasonCode,
} from "../src/zcode-protocol-v4/commands/prompt-turn.js";

// T-633 / SRC-471 §12: the queue could not tell a settled-foreground race from
// a semantic refusal because every Core rejection became the bare "activePrompt"
// code. The typed cause now travels with the rejection.

test("busy-session Core reasons keep a typed, retryable code", () => {
  for (const reason of ["turn_not_steerable", "no_active_turn"]) {
    const result = v4PromptRejectReasonCode(reason);
    assert.equal(result.temporary, true, `${reason} must be a settlement race`);
    assert.equal(result.code, `activePrompt.${reason}`);
  }
});

test("every other Core rejection stays the bare non-retryable activePrompt", () => {
  for (const reason of ["empty_input", "input_too_large", "expected_turn_mismatch", "unknown"]) {
    const result = v4PromptRejectReasonCode(reason);
    assert.equal(result.temporary, false, `${reason} must not be retryable`);
    assert.equal(result.code, "activePrompt");
  }
});

test("the rejection error carries both the wire code and the Core reason", () => {
  const error = new V4PromptRejectedError(
    "activePrompt.turn_not_steerable",
    "Core prompt admission rejected: turn_not_steerable",
    "turn_not_steerable",
  );
  assert.equal(error.reasonCode, "activePrompt.turn_not_steerable");
  assert.equal(error.admissionReason, "turn_not_steerable");
  assert.equal(error.turnStartUncertain, false);
});
