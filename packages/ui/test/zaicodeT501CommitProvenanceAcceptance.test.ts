import assert from "node:assert/strict";
import test from "node:test";
import {
  zaicodeReplaySafetyOfBrief,
  zaicodeReplaySafetyOfError,
  zaicodeReplaySafetyAllowsQueuePromotion,
} from "../src/zaicode/zaicodeReplaySafety.js";
import type { ZaicodeSessionBrief } from "../src/zaicode/zaicodeSessionBrief.js";

/**
 * T-501 (SRC-353:R008 remainder, P0-G/P0-H): acceptance for the live-shaped failures
 * that must reach the two branches T-500 left test-only.
 *
 * The ticket's verify: a failure carrying a committed tool-call provenance reaches
 * `decideReplaySafety` and yields RESUME_FROM_DURABLE_ANCHOR when an anchor exists, or
 * RECONCILE_COMMITTED_TOOL_RESULT when an unacknowledged committed tool result exists,
 * with a red control on the boolean-only carrier.
 */

const briefOf = (failure: Record<string, unknown>): ZaicodeSessionBrief =>
  ({
    sessionId: "s-hidden",
    title: "hidden",
    projectKey: "p",
    workspacePath: "/p",
    running: false,
    waiting: false,
    failed: true,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1,
    model: null,
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    failure: { code: "stream_transport_error", at: 1, ...failure },
  }) as unknown as ZaicodeSessionBrief;

/** The pane's own view of the same failure. */
const errorOf = (attribution: Record<string, unknown>) => ({
  code: "stream_transport_error",
  message: "Upstream stream failed after output commit",
  attribution: { retryable: false, errorPhase: "stream", transport: "sse", ...attribution },
});

test("P0-G: a live-shaped committed tool result with an anchor resumes instead of resending", () => {
  const error = zaicodeReplaySafetyOfError(
    errorOf({
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor-1",
    }),
  );
  assert.equal(error.decision, "RESUME_FROM_DURABLE_ANCHOR");
  assert.equal(error.wholeTurnResendSafe, false);
  assert.equal(error.commitDriven, true);

  const brief = zaicodeReplaySafetyOfBrief(
    briefOf({
      retryable: false,
      errorPhase: "stream",
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor-1",
    }),
  );
  assert.equal(brief?.decision, "RESUME_FROM_DURABLE_ANCHOR", "the headless owner agrees with the pane");
});

test("P0-G: an unacknowledged committed tool result reconciles by operation id instead of resending", () => {
  const error = zaicodeReplaySafetyOfError(
    errorOf({
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      awaitingToolResultReconciliation: true,
    }),
  );
  assert.equal(error.decision, "RECONCILE_COMMITTED_TOOL_RESULT");
  assert.equal(error.wholeTurnResendSafe, false);

  const brief = zaicodeReplaySafetyOfBrief(
    briefOf({
      retryable: false,
      errorPhase: "stream",
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      awaitingToolResultReconciliation: true,
    }),
  );
  assert.equal(brief?.decision, "RECONCILE_COMMITTED_TOOL_RESULT");
});

test("P0-H: a committed tool EXECUTION with no anchor is refused, and the reason names the commit", () => {
  const verdict = zaicodeReplaySafetyOfError(
    errorOf({ streamOutputCommitted: true, commitProvenance: "TOOL_EXECUTION_COMMITTED" }),
  );
  assert.equal(verdict.decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.equal(
    verdict.decision === "BLOCK_UNKNOWN_OUTCOME",
    false,
    "the side effect IS bounded here, so it is not the unknown-outcome refusal",
  );
});

test("P0-H: the queue leg now reads the finer fact, and still fails open on a missing one", () => {
  assert.equal(
    zaicodeReplaySafetyAllowsQueuePromotion({
      code: "stream_transport_error",
      commitProvenance: "TOOL_EXECUTION_COMMITTED",
      at: 1,
    } as never),
    false,
    "a proven commit stops the promotion even when the coarse boolean was never sent",
  );
  assert.equal(
    zaicodeReplaySafetyAllowsQueuePromotion({
      code: "stream_transport_error",
      commitProvenance: "NO_OUTPUT",
      at: 1,
    } as never),
    true,
    "a proven absence of output keeps the existing promotion",
  );
  assert.equal(
    zaicodeReplaySafetyAllowsQueuePromotion({
      code: "stream_transport_error",
      reason: "stream_transport_error",
      errorPhase: "stream",
      retryable: false,
      at: 1,
    } as never),
    true,
    "a stream-shaped failure with no commit fact is still not proof of a commit",
  );
});

test("P0-G RED CONTROL: the boolean-only carrier can reach neither branch", () => {
  const verdict = zaicodeReplaySafetyOfError(errorOf({ streamOutputCommitted: true }));
  assert.equal(
    verdict.decision,
    "BLOCK_UNKNOWN_OUTCOME",
    "the boolean proves something was committed and nothing more, so the reader reports an unbounded outcome",
  );
  assert.notEqual(verdict.decision, "RESUME_FROM_DURABLE_ANCHOR");
  assert.notEqual(verdict.decision, "RECONCILE_COMMITTED_TOOL_RESULT");
  assert.equal(verdict.wholeTurnResendSafe, false, "the pre-fix carrier still failed closed");
});
