import assert from "node:assert/strict";
import test from "node:test";
import { projectExecutionErrorPayload } from "../src/errors/error-payload.js";

/**
 * T-500 / SRC-353 P0-C: the adapter's own commit fact must survive into the runtime
 * error payload, or the retry gate cannot tell a post-commit stream failure from a
 * pre-commit one and answers a whole-turn resend.
 *
 * The incident: provider_code=stream_transport_error, message "Upstream stream
 * failed after output commit", attribution.retryable=false. `retryable` is the
 * adapter's PRE-commit classification; `streamOutputCommitted` is the fact that says
 * the turn already produced output, and it used to be dropped at this boundary.
 */

test("P0-C: streamOutputCommitted survives projection into the error attribution", () => {
  const payload = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: {
      providerCode: "stream_transport_error",
      providerId: "new-provider",
      modelId: "SAIFREN",
      reason: "stream_transport_error",
      retryable: false,
      errorPhase: "stream",
      transport: "sse",
      streamOutputCommitted: true,
    },
  });
  assert.ok(payload.attribution);
  assert.equal(payload.attribution.streamOutputCommitted, true);
  assert.equal(payload.attribution.errorPhase, "stream");
  assert.equal(payload.attribution.retryable, false, "the pre-commit verdict is passed through unchanged");
});

test("P0-J: a pre-commit failure carries no commit fact, so it stays honestly absent", () => {
  const payload = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: {
      providerCode: "network_error",
      reason: "network_error",
      retryable: true,
      streamOutputCommitted: false,
    },
  });
  assert.ok(payload.attribution);
  assert.equal(payload.attribution.streamOutputCommitted, false, "false is a fact, not an absence");
});

test("P0-C: an absent commit fact never becomes an invented true", () => {
  const payload = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: { providerCode: "network_error", reason: "network_error", retryable: true },
  });
  assert.equal(payload.attribution?.streamOutputCommitted, undefined);
});
