import assert from "node:assert/strict";
import test from "node:test";
import { errorAttributionSchema } from "@zcode/shared/zcode-protocol-v4";
import {
  mergeCommitFacts,
  projectExecutionErrorPayload,
} from "../src/errors/error-payload.js";

/**
 * T-509 / SRC-357: the consumer's strict schema must accept every attribution the
 * producer can emit, and must still refuse one it cannot name.
 *
 * The incident: the packaged renderer rejected an initial snapshot with
 *
 *   code=unrecognized_keys
 *   path=payload.snapshot.control.lastError.attribution
 *   keys=streamOutputCommitted
 *
 * and the recovery controller re-requested that same incompatible snapshot 14
 * times before going terminal. Source parity was restored by T-500/T-501; this
 * test is the recurrence guard. It drives the REAL producer and parses through
 * the REAL strict schema, so a field that is emitted but not declared fails here
 * instead of in a subscriber's renderer.
 */

const SAFETY_FIELDS = [
  "streamOutputCommitted",
  "commitProvenance",
  "durableRecoveryAnchorId",
  "awaitingToolResultReconciliation",
  "reconciliationState",
] as const;

/** Every context key `projectErrorAttribution` reads, with valid values. */
const FULL_CONTEXT = {
  source: "provider",
  reason: "stream_transport_error",
  errorPhase: "stream",
  exceptionKind: "transport",
  providerId: "new-provider",
  modelId: "SAIFREN",
  providerKind: "openai-compatible",
  transport: "sse",
  statusCode: 524,
  providerCode: "stream_transport_error",
  retryable: false,
  requestId: "req_t509",
  routerRequestId: "router_t509",
  comboId: "combo_t509",
  comboName: "combo-name",
  upstreamModelId: "upstream-model",
  upstreamProviderId: "upstream-provider",
  upstreamConnectionId: "upstream-connection",
  connectionId: "connection",
  accountId: "account",
  routerUrl: "http://127.0.0.1:20128",
  routerInstanceId: "router-instance",
  attempt: 1,
  retryAfterMs: 250,
  providerErrorMessage: "upstream stream interrupted",
  timeoutStage: "stream",
  streamedContent: true,
  candidateTried: true,
  fallbackReason: "route_unavailable",
  streamOutputCommitted: true,
  commitProvenance: "PARTIAL_TEXT",
} as const;

test("T-509: the producer's attribution parses through the strict consumer schema", () => {
  const payload = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: { ...FULL_CONTEXT },
  });
  assert.ok(payload.attribution, "the producer must emit attribution for this failure");
  const parsed = errorAttributionSchema.safeParse(payload.attribution);
  if (!parsed.success) {
    assert.fail(
      `strict consumer schema rejected a producer field: ${JSON.stringify(parsed.error.issues)}`,
    );
  }
  assert.equal(parsed.data.streamOutputCommitted, true, "true survives the round trip");
  assert.equal(parsed.data.commitProvenance, "PARTIAL_TEXT");
  assert.equal(parsed.data.errorPhase, "stream");
  assert.equal(parsed.data.statusCode, 524);
});

test("T-509: the core's folded commit facts also parse (anchor, reconciliation, state)", () => {
  const payload = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: {
      providerCode: "stream_transport_error",
      errorPhase: "stream",
      streamOutputCommitted: true,
    },
  });
  const merged = mergeCommitFacts(payload.attribution, {
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor_t509",
    awaitingToolResultReconciliation: true,
    reconciliationState: "pending",
  });
  const parsed = errorAttributionSchema.safeParse(merged);
  if (!parsed.success) {
    assert.fail(
      `strict consumer schema rejected a folded commit fact: ${JSON.stringify(parsed.error.issues)}`,
    );
  }
  assert.equal(parsed.data.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(parsed.data.durableRecoveryAnchorId, "anchor_t509");
  assert.equal(parsed.data.awaitingToolResultReconciliation, true);
  assert.equal(parsed.data.reconciliationState, "pending");
});

test("T-509: every replay-safety field is declared by the strict schema", () => {
  // Deleting a declaration turns this red before a subscriber's renderer can.
  const shape = errorAttributionSchema.shape as Record<string, unknown>;
  for (const field of SAFETY_FIELDS) {
    assert.ok(
      field in shape,
      `${field} is emitted by the producer but not declared by errorAttributionSchema`,
    );
  }
});

test("T-509: false is a fact, absent is not a false", () => {
  const contextWithoutFact: Record<string, unknown> = { ...FULL_CONTEXT };
  delete contextWithoutFact.streamOutputCommitted;
  const withFalse = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: { ...FULL_CONTEXT, streamOutputCommitted: false },
  });
  const without = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: contextWithoutFact,
  });
  assert.equal(withFalse.attribution?.streamOutputCommitted, false);
  assert.equal(
    without.attribution?.streamOutputCommitted,
    undefined,
    "absence must not be coerced into a committed fact",
  );
  assert.equal(errorAttributionSchema.safeParse(withFalse.attribution).success, true);
  assert.equal(errorAttributionSchema.safeParse(without.attribution).success, true);
});

test("T-509 negative control: an undeclared key is still refused, not stripped", () => {
  const payload = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: { providerCode: "invalid_request", retryable: false },
  });
  assert.ok(payload.attribution);
  const parsed = errorAttributionSchema.safeParse({
    ...payload.attribution,
    futureField: "not-declared",
  });
  assert.equal(
    parsed.success,
    false,
    "strictness must stay: an undeclared attribution key is diagnosable, never silently dropped",
  );
  if (parsed.success) return;
  const issue = parsed.error.issues[0] as { code?: string; keys?: string[] } | undefined;
  assert.equal(issue?.code, "unrecognized_keys");
  assert.deepEqual(issue?.keys, ["futureField"]);
});

test("T-509 negative control: a string streamOutputCommitted is still rejected", () => {
  const parsed = errorAttributionSchema.safeParse({ streamOutputCommitted: "yes_it_did" });
  assert.equal(parsed.success, false);
});
