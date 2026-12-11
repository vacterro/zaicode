import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyInvalidRequestFailure,
  describeInvalidRequestRecovery,
  invalidRequestNeedsOperator,
  invalidRequestRepairIsSafe,
  type InvalidRequestEvidence,
} from "../src/invalid-request-recovery.js";

/**
 * T-493 / SAIHANDOFF 2026-11-04 handoff 2 (RED/GREEN matrix TEST-01 .. TEST-13,
 * TEST-15, TEST-23): a non-retryable `invalid_request` must not strand autonomous
 * work, and it must not become a licence to resend the identical request.
 *
 * The incident: provider=new-provider, provider_code=invalid_request,
 * model=SAIFREN, reason=unknown, retryable=false, banner "Invalid request.
 * Please check your input and try again.", "Auto-retry is off."
 *
 * `retryable=false` says one thing only -- this exact request will not be
 * accepted again. Every case below is either a repair this decision layer may
 * name, or a boundary it must refuse to cross.
 */

/** The literal production fixture, verbatim from the handoff. */
const SAITULS_FIXTURE: InvalidRequestEvidence = {
  reason: "unknown",
  providerErrorCode: "invalid_request",
  providerId: "new-provider",
  modelId: "SAIFREN",
  retryable: false,
};

test("TEST-01: the exact SAITULS fixture keeps its evidence and never permits an identical retry", () => {
  const verdict = classifyInvalidRequestFailure(SAITULS_FIXTURE);
  assert.equal(verdict.rootCause, "UNKNOWN_INVALID_REQUEST");
  assert.equal(verdict.confidence, "unknown", "no evidence field proves a specific defect");
  assert.equal(verdict.decision, "BLOCK_UNKNOWN");
  assert.notEqual(verdict.decision, "RETRY_IDENTICAL_TRANSIENT");
  assert.equal(invalidRequestRepairIsSafe(verdict), false, "retryable=false is not a repair");
  assert.equal(invalidRequestNeedsOperator(verdict), true);
  assert.ok(verdict.missingEvidence.length > 0, "the blocker names what evidence was missing");
});

test("TEST-07: a generic 400 with no context evidence never launches compaction", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "Bad Request",
    retryable: false,
  });
  assert.notEqual(verdict.rootCause, "CONTEXT_WINDOW_EXCEEDED");
  assert.notEqual(verdict.decision, "REBUILD_CONTEXT_PROJECTION");
});

test("TEST-06: a real context overflow dressed as invalid_request gets context recovery", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage:
      "This model's maximum context length is 200000 tokens. Your input token count exceeded it.",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "CONTEXT_WINDOW_EXCEEDED");
  assert.equal(verdict.decision, "REBUILD_CONTEXT_PROJECTION");
  assert.equal(invalidRequestRepairIsSafe(verdict), true);
});

test("TEST-02: an unsupported optional parameter gets one deterministic correction", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "unsupported parameter: temperature is not supported for this model",
    retryable: false,
  });
  assert.equal(verdict.confidence !== "unknown", true, "the provider named the defect");
  assert.equal(invalidRequestRepairIsSafe(verdict), true);
  assert.equal(verdict.decision === "RETRY_IDENTICAL_TRANSIENT", false);
});

test("TEST-03: an unsupported reasoning configuration is adjusted, not abandoned", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "reasoning_effort must be one of low, medium, high",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "UNSUPPORTED_REASONING_MODE");
  assert.equal(invalidRequestRepairIsSafe(verdict), true);
  assert.match(describeInvalidRequestRecovery(verdict), /task is unchanged/i);
});

test("TEST-04: a malformed tool schema is a repairable request defect", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "functions.read_file: invalid json schema: required must be an array",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "INVALID_TOOL_SCHEMA");
  assert.equal(verdict.decision, "REPAIR_DETERMINISTIC_REQUEST");
});

test("TEST-05: a provider that rejects tools entirely is offered a route, never a silent tool drop", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "tool_choice is not supported by this model",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "UNSUPPORTED_TOOL_CHOICE");
  // The decision layer may only re-route; nothing in this module is allowed to
  // declare the tools optional. That is the caller's contract, asserted here so
  // the classifier cannot quietly grow a "drop the tools" exit.
  assert.equal(verdict.decision, "SWITCH_COMPATIBLE_ROUTE");
  assert.equal(invalidRequestRepairIsSafe(verdict), true);
  assert.equal(verdict.decision === "REPAIR_DETERMINISTIC_REQUEST", false);
});

test("TEST-08: invalid media names a precise blocker instead of dropping the attachment", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "unsupported image format: image/tiff",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "MEDIA_CAPABILITY_MISMATCH");
  assert.equal(invalidRequestRepairIsSafe(verdict), true, "a supported projection may be built");
  const line = describeInvalidRequestRecovery(verdict, { provider: "new-provider", model: "SAIFREN" });
  assert.match(line, /new-provider\/SAIFREN/, "the route is named");
});

test("TEST-09: an invalid model id routes elsewhere instead of repeating the identical request", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 404,
    providerErrorMessage: "model saifren-x does not exist",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "INVALID_MODEL_SELECTION");
  assert.equal(verdict.decision, "SWITCH_COMPATIBLE_ROUTE");
  assert.equal(verdict.decision === "RETRY_IDENTICAL_TRANSIENT", false);
});

test("TEST-10: an authentication failure blocks; no forged credential path exists", () => {
  for (const evidence of [
    { reason: "invalid_request", statusCode: 401, retryable: false },
    { reason: "invalid_request", statusCode: 403, retryable: false },
    { reason: "invalid_request", providerErrorCode: "1006", retryable: false },
  ] satisfies InvalidRequestEvidence[]) {
    const verdict = classifyInvalidRequestFailure(evidence);
    assert.equal(verdict.rootCause, "AUTHENTICATION_FAILURE");
    assert.equal(verdict.decision, "BLOCK_AUTHORIZATION");
    assert.equal(invalidRequestRepairIsSafe(verdict), false);
    assert.equal(invalidRequestNeedsOperator(verdict), true);
    assert.match(describeInvalidRequestRecovery(verdict), /authorization required/i);
  }
});

test("TEST-11: a policy refusal is an answer, not a defect to route around", () => {
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    statusCode: 400,
    providerErrorMessage: "This request was blocked by the provider's content policy.",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "PROVIDER_POLICY_REFUSAL");
  assert.equal(verdict.decision, "BLOCK_POLICY_REFUSAL");
  assert.equal(invalidRequestRepairIsSafe(verdict), false, "no repair, no route switch, no retry");
  assert.match(describeInvalidRequestRecovery(verdict), /will not be routed around/i);
});

test("TEST-12: an unknown provider error with no detail is a bounded, truthful blocker", () => {
  const verdict = classifyInvalidRequestFailure({ reason: "invalid_request", retryable: false });
  assert.equal(verdict.rootCause, "UNKNOWN_INVALID_REQUEST");
  assert.equal(verdict.decision, "BLOCK_UNKNOWN");
  assert.equal(verdict.unknownReason, "UNKNOWN_BECAUSE_PROVIDER_GAVE_NO_DETAIL");
  assert.match(describeInvalidRequestRecovery(verdict), /without actionable detail/i);
});

test("TEST-13: a lost attribution path is recorded as an APPLICATION defect, not the provider's fault", () => {
  // Nothing at all reached the classifier, yet the failure was classified in the
  // request phase: the provider answered and the adapter dropped the detail.
  const verdict = classifyInvalidRequestFailure({
    reason: "invalid_request",
    errorPhase: "request",
    exceptionKind: "validation",
    retryable: false,
  });
  assert.equal(verdict.rootCause, "UNKNOWN_INVALID_REQUEST");
  assert.equal(verdict.unknownReason, "UNKNOWN_BECAUSE_ADAPTER_DROPPED_DETAIL");
  assert.match(describeInvalidRequestRecovery(verdict), /the adapter dropped it/i);
  assert.ok(
    verdict.missingEvidence.includes("providerErrorCode"),
    "the missing attribution fields are named for the fix",
  );
});

test("TEST-15: every non-unknown verdict resolves to a finite decision, never an open-ended retry", () => {
  const cases: InvalidRequestEvidence[] = [
    { statusCode: 401 },
    { providerErrorMessage: "blocked by the provider" },
    { statusCode: 404 },
    { providerErrorMessage: "context length exceeded" },
    { providerErrorMessage: "payload too large", statusCode: 413 },
    { providerErrorCode: "1312" },
    { providerFailureClass: "PROVIDER_OVERLOADED" },
    { providerFailureClass: "PROVIDER_UNAVAILABLE" },
    { statusCode: 400, providerErrorMessage: "Bad Request" },
  ];
  for (const evidence of cases) {
    const verdict = classifyInvalidRequestFailure(evidence);
    assert.ok(
      typeof verdict.decision === "string" && verdict.decision.length > 0,
      `every verdict names a decision, got ${JSON.stringify(verdict)}`,
    );
    // There is exactly one repeating decision, and it is reserved for a
    // provider-declared transient quirk -- never a default.
    if (verdict.decision === "RETRY_IDENTICAL_TRANSIENT") {
      assert.equal(verdict.confidence, "probable");
    }
  }
});

test("TEST-23: nothing in this layer grants SAIPEN authority; operator-required verdicts say so", () => {
  for (const evidence of [
    { statusCode: 401 },
    { providerErrorMessage: "content policy violation" },
    { reason: "invalid_request", retryable: false },
  ] satisfies InvalidRequestEvidence[]) {
    assert.equal(invalidRequestNeedsOperator(classifyInvalidRequestFailure(evidence)), true);
  }
  // And a repairable verdict still never claims to have authority: it asks the
  // caller to prepare a compatible request, not to send.
  const repairable = classifyInvalidRequestFailure({
    statusCode: 400,
    providerErrorMessage: 'messages[0].role must be "user"',
  });
  assert.equal(repairable.decision, "REPAIR_DETERMINISTIC_REQUEST");
  assert.match(describeInvalidRequestRecovery(repairable), /Preparing a compatible request/i);
});

test("the classifier never invents a verdict from the model name alone", () => {
  const verdict = classifyInvalidRequestFailure({ modelId: "SAIFREN", retryable: false });
  assert.equal(verdict.rootCause, "UNKNOWN_INVALID_REQUEST");
  assert.equal(verdict.confidence, "unknown");
});
