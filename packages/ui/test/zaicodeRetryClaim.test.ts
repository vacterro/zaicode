import assert from "node:assert/strict";
import test from "node:test";
import { zaicodeAutoRetryPaneClaims } from "../src/zaicode/zaicodeAutoRetry.js";

// SRC-058: a failed turn retried only after the operator walked into the
// project. A mounted pane claimed the session even when it could not act, so the
// background host stood down and nobody retried.

const base = {
  hasSession: true,
  enabled: true,
  hasError: true,
  retryable: true,
  armed: false,
  stoppedThisError: false,
};

test("a mounted pane that is not counting down leaves the session to the background host", () => {
  assert.equal(zaicodeAutoRetryPaneClaims(base), false, "no retryable row / cold snapshot");
  assert.equal(zaicodeAutoRetryPaneClaims({ ...base, hasError: false }), false, "error not projected (hidden tab)");
  assert.equal(zaicodeAutoRetryPaneClaims({ ...base, enabled: false, armed: true }), false, "read-only surface");
  assert.equal(zaicodeAutoRetryPaneClaims({ ...base, hasSession: false, armed: true }), false);
});

test("a pane that is counting down owns the retry", () => {
  assert.equal(zaicodeAutoRetryPaneClaims({ ...base, armed: true }), true);
});

test("an operator Stop keeps everyone from retrying; a non-retryable error no longer claims ownership", () => {
  assert.equal(zaicodeAutoRetryPaneClaims({ ...base, stoppedThisError: true }), true);
  // R5: an error classified non-retryable locally but safely repairable through a
  // different recovery action (route switch / request repair) must not block the
  // compatible safe background repair. The background owner's own mayAct/mayReplay
  // gates still enforce authorization and policy refusals.
  assert.equal(zaicodeAutoRetryPaneClaims({ ...base, retryable: false }), false);
});
