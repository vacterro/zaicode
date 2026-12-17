// T-415: the operator reads the host's own refusal, and a queued `cc` that a
// persisted trust-boundary code paused still names that boundary.
import assert from "node:assert/strict";
import test from "node:test";
import { describeCommandRefusal } from "../src/v4/composer/composerCommandAdmission.js";
import {
  saipenContinueOutcome,
  saipenContinueOutcomeLabel,
} from "../src/v4/queueActionOutcome.js";

function refusal(reasonCode: string, message: string): Error & { reasonCode: string } {
  return Object.assign(new Error(message), { reasonCode });
}

test("T-415: a refusal keeps the host's own sentence", () => {
  const plain = describeCommandRefusal(refusal("guard.recognizedContinueSaipenValve", "valve reached"));
  assert.equal(plain, "valve reached");
  const retired = describeCommandRefusal(refusal("guard.recognizedContinueBrokerUnhealthy", "the broker did not answer"));
  assert.equal(retired, "the broker did not answer", "the retired 8.x trust states add no label");
});

test("T-415: the queue outcome tells the trust boundaries apart", () => {
  assert.equal(
    saipenContinueOutcome("guard.recognizedContinueTrustedIngressUnavailable"),
    "trusted-ingress-unavailable",
  );
  assert.equal(saipenContinueOutcome("guard.recognizedContinueBrokerUnhealthy"), "broker-unhealthy");
  assert.equal(saipenContinueOutcome("guard.recognizedContinueRuntimeStale"), "runtime-stale");
  assert.equal(
    saipenContinueOutcome("guard.recognizedContinueOperatorAuthorizationRequired"),
    "operator-authorization-required",
  );
  assert.equal(
    saipenContinueOutcomeLabel("trusted-ingress-unavailable"),
    "trusted operator ingress unavailable",
  );
  assert.equal(saipenContinueOutcomeLabel("broker-unhealthy"), "SAIPEN authority broker unhealthy");
  assert.equal(saipenContinueOutcomeLabel("runtime-stale"), "SAIPEN runtime stale");
});
