import assert from "node:assert/strict";
import test from "node:test";
import {
  isZaicodeAutoRetryableError,
  isZaicodeManualRetryableError,
  zaicodeAutoRetryBlockFor,
} from "../src/zaicode/zaicodeAutoRetry.js";
import {
  zaicodeInvalidRequestVerdictOfError,
} from "../src/zaicode/zaicodeInvalidRequestRecovery.js";

/**
 * T-494 (T-493 REVIEW finding, P2): the operator-present pane armed its own
 * auto-retry from the error's SHAPE alone, so an OPENED session whose turn ended
 * on a non-retryable invalid_request was re-sent unchanged every interval up to
 * the hard cap. The autonomous/headless owner already consults the T-493 verdict
 * (zaicodeBackgroundRetryMayReplay); the pane did not.
 *
 * What the pane must ask is the same verdict the background owner asks: only
 * RETRY_IDENTICAL_TRANSIENT may be re-sent as-is. Everything else -- a policy
 * refusal, a rejected credential, an unnameable rejection, and a repairable
 * request defect -- needs a rebuild or another route, so a blind resend is
 * forbidden.
 */

/** The exact repro from the finding: a request-shaped rejection the pane called transient. */
const unsupportedParameter = {
  code: "invalid_model_request",
  message: "unsupported parameter: temperature is not supported for this model",
  attribution: { retryable: false, providerId: "opencode-go", modelId: "go-1" },
};

test("T-494: a request-shaped non-retryable failure does not arm the pane auto-retry (no identical resend)", () => {
  assert.equal(isZaicodeAutoRetryableError(unsupportedParameter), false);
});

test("T-494: a genuinely transient failure still arms the pane auto-retry", () => {
  const droppedConnection = { code: "NETWORK_ERROR", message: "socket hang up" };
  assert.equal(isZaicodeAutoRetryableError(droppedConnection), true, "a transport drop is still a hiccup");
  assert.equal(
    isZaicodeAutoRetryableError({ code: "no_capacity", message: "model is at capacity" }),
    true,
    "an overloaded provider is still retried",
  );
});

test("T-494: the pane consults the same verdict the background owner uses, and reports it", () => {
  const verdict = zaicodeInvalidRequestVerdictOfError(unsupportedParameter);
  assert.ok(verdict, "a request-shaped failure must reach the shared classifier");
  assert.equal(verdict.classification.decision, "REPAIR_DETERMINISTIC_REQUEST");
  assert.equal(verdict.mayResendIdentical, false, "a repairable request is not a blind resend");
  assert.match(verdict.status, /Unsupported request parameter/);
  assert.equal(zaicodeInvalidRequestVerdictOfError({ code: "NETWORK_ERROR", message: "socket hang up" }), undefined);
});

test("T-494: a policy refusal and a rejected credential are never resent", () => {
  const refused = {
    code: "invalid_request",
    message: "the provider refused this request on policy grounds",
    attribution: { retryable: false },
  };
  assert.equal(zaicodeInvalidRequestVerdictOfError(refused)?.classification.decision, "BLOCK_POLICY_REFUSAL");
  assert.equal(isZaicodeAutoRetryableError(refused), false);

  const unauthorized = {
    code: "invalid_request",
    message: "invalid request",
    attribution: { retryable: false, statusCode: 403 },
  };
  assert.equal(zaicodeInvalidRequestVerdictOfError(unauthorized)?.classification.decision, "BLOCK_AUTHORIZATION");
  assert.equal(isZaicodeAutoRetryableError(unauthorized), false);
});

test("T-494: a request-shaped failure that is genuinely transient may still be resent", () => {
  const transientRequest = {
    code: "invalid_model_request",
    message: "the request failed validation",
    attribution: { retryable: true, providerErrorCode: "1312", providerId: "zai" },
  };
  assert.equal(zaicodeInvalidRequestVerdictOfError(transientRequest)?.classification.decision, "RETRY_IDENTICAL_TRANSIENT");
  assert.equal(isZaicodeAutoRetryableError(transientRequest), true, "the classifier names this one transient");
});

test("T-494: the arming rule the pane countdown obeys is blocked for a forbidden resend", () => {
  // `armed` requires blockedBy === null. The block must be the verdict, not only the
  // effective preference, or the countdown would still run behind a refusal.
  assert.equal(
    zaicodeAutoRetryBlockFor(unsupportedParameter, { effectiveBlock: null, quotaWall: false }),
    "invalid-request",
  );
  assert.equal(
    zaicodeAutoRetryBlockFor({ code: "NETWORK_ERROR", message: "socket hang up" }, { effectiveBlock: null, quotaWall: false }),
    null,
    "a transport drop still arms the countdown",
  );
  assert.equal(
    zaicodeAutoRetryBlockFor(unsupportedParameter, { effectiveBlock: "session-off", quotaWall: false }),
    "invalid-request",
    "the verdict outranks a preference block: the reason shown is the request one",
  );
});

test("T-494: a plain failure keeps its old answer, and Retry now stays available by hand", () => {
  const quota = { code: "1308", message: "Usage limit reached" };
  assert.equal(isZaicodeAutoRetryableError(quota), false, "a usage-limit wall is unchanged");
  assert.equal(isZaicodeAutoRetryableError(quota, true), true, "a selected alternate route may still go out");
  // The gate is about the AUTOMATIC resend only: the operator may still rebuild by hand.
  assert.equal(isZaicodeManualRetryableError(unsupportedParameter), true);
});
