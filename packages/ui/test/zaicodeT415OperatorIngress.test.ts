// T-415: the operator reads the TRUST boundary, not a generic refusal.
//
// One `cc` can fail in four different places (no authorization, no ingress,
// no broker, stale runtime) and the operator's next step differs for each.
// These tests hold the UI to that: every trust refusal gets its own state and
// its own sentence, and the host's own words are never lost.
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

test("T-415: each trust refusal names its own boundary", () => {
  const broker = describeCommandRefusal(
    refusal("guard.recognizedContinueBrokerUnhealthy", "the broker did not answer"),
  );
  assert.match(broker, /authority broker is unhealthy/);
  assert.match(broker, /the broker did not answer/);

  const ingress = describeCommandRefusal(
    refusal("guard.recognizedContinueTrustedIngressUnavailable", "no hook installed"),
  );
  assert.match(ingress, /Trusted operator ingress is unavailable/);
  assert.match(ingress, /no hook installed/);

  const stale = describeCommandRefusal(
    refusal("guard.recognizedContinueRuntimeStale", "the runtime is another generation"),
  );
  assert.match(stale, /runtime is stale/);

  const unauthorized = describeCommandRefusal(
    refusal("guard.recognizedContinueOperatorAuthorizationRequired", "only you can clear this"),
  );
  assert.match(unauthorized, /Operator authorization is required/);
});

test("T-415: a refusal without a trust state keeps the host's own sentence", () => {
  const plain = describeCommandRefusal(refusal("guard.recognizedContinueSaipenValve", "valve reached"));
  assert.equal(plain, "valve reached");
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
