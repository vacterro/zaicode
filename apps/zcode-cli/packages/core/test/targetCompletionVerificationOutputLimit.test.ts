import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import {
  TARGET_VERIFIER_MAX_OUTPUT_TOKENS,
  targetVerifierMaxOutputTokens,
} from "../src/runtime/methods/target-completion-verification-telemetry.js";
import {
  TARGET_VERIFIER_TIMEOUT_MS,
  targetVerifierDeadline,
} from "../src/runtime/methods/target-verifier-deadline.js";

test("T-781: goal verifier output cap respects the non-streaming provider limit", () => {
  assert.equal(TARGET_VERIFIER_MAX_OUTPUT_TOKENS, 65_536);
  assert.equal(targetVerifierMaxOutputTokens(131_000), 65_536);
  assert.equal(targetVerifierMaxOutputTokens(32_000), 32_000);
  assert.equal(targetVerifierMaxOutputTokens(undefined), 65_536);
});

// T-41 (live 2026-12-17): 6 of 14 checks of a slow model were ended at exactly 120 s, its real answers took up to
// 116 s, and the goal read "Model request was cancelled" although nobody had cancelled anything.
test("T-41: a slow model has ten minutes to answer a completion check", () => {
  assert.equal(TARGET_VERIFIER_TIMEOUT_MS, 600_000);
});

test("T-41: a check that ran out of time says so; a cancelled one keeps its own error", async () => {
  const cancelled = new Error("Model request was cancelled.");
  const late = targetVerifierDeadline(undefined, 5);
  await once(late.signal, "abort");
  assert.match(String(late.explain(cancelled)), /did not answer within 0 s/);

  const stop = new AbortController();
  const stopped = targetVerifierDeadline(stop.signal, 60_000);
  assert.equal(stopped.explain(cancelled), cancelled);
  stop.abort();
  assert.equal(stopped.signal.aborted, true);
  assert.equal(stopped.explain(cancelled), cancelled);
});
