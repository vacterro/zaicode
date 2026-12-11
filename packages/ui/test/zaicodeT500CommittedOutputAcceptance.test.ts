import assert from "node:assert/strict";
import test from "node:test";
import {
  isZaicodeAutoRetryableError,
  zaicodeAutoRetryBlockFor,
} from "../src/zaicode/zaicodeAutoRetry.js";
import { decideReplaySafety } from "@zcode/shared";
import {
  zaicodeReplaySafetyOfError,
  zaicodeReplaySafetyOfBrief,
  zaicodeReplaySafetyAllowsQueuePromotion,
} from "../src/zaicode/zaicodeReplaySafety.js";
import type { ZaicodeSessionBrief, ZaicodeSessionFailureBrief } from "../src/zaicode/zaicodeSessionBrief.js";
import { pickZaicodeBackgroundQueueRetrySessions } from "../src/zaicode/zaicodeQueueRetryWatch.js";
import { pickZaicodeBackgroundRetrySessions, zaicodeBackgroundRetryMayReplay } from "../src/zaicode/zaicodeTurnRetryWatch.js";

/**
 * T-500 (SRC-353:R005/R006/R008): acceptance tests for the exact incident
 * `stream_transport_error` / "Upstream stream failed after output commit" with
 * `attribution.retryable=false`. The pane counted "Auto-retry attempt 4/50"
 * because `zaicodeRetryClassOf` never looked at what the turn already did.
 */

const postCommitStreamError = {
  code: "stream_transport_error",
  message: "Upstream stream failed after output commit",
  attribution: { retryable: false, streamOutputCommitted: true, errorPhase: "stream", transport: "sse" },
};

const postCommitToolError = {
  code: "stream_transport_error",
  message: "Upstream stream failed after output commit",
  attribution: { retryable: false, streamOutputCommitted: true, errorPhase: "stream" },
};

test("T-500: P0-A the pane's arming gate refuses a whole-turn resend of a post-commit stream failure", () => {
  assert.equal(isZaicodeAutoRetryableError(postCommitStreamError), false);
});

test("T-500: P0-B/P0-D the block the pane's countdown obeys names committed-output", () => {
  assert.equal(zaicodeAutoRetryBlockFor(postCommitToolError, { effectiveBlock: null, quotaWall: false }), "committed-output");
});

test("T-500: P0-C/P0-J a pre-commit failure keeps its existing retry, and a stream failure with no commit fact fails closed", () => {
  assert.equal(isZaicodeAutoRetryableError({ code: "NETWORK_ERROR", message: "socket hang up" }), true);
  assert.equal(isZaicodeAutoRetryableError({
    code: "stream_transport_error",
    message: "stream ended",
    attribution: { retryable: true, errorPhase: "stream" },
  }), false);
});

test("T-500: the shared decision is one answer, and a committed turn with an anchor resumes instead of resending", () => {
  assert.equal(decideReplaySafety({ streamOutputCommitted: true, streamPhase: true }).decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.equal(decideReplaySafety({ commitProvenance: "TOOL_RESULT_COMMITTED", durableAnchorAvailable: true }).decision, "RESUME_FROM_DURABLE_ANCHOR");
  assert.equal(decideReplaySafety({ commitProvenance: "TOOL_EXECUTION_COMMITTED", durableAnchorAvailable: false }).decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.equal(decideReplaySafety({ commitProvenance: "UNKNOWN_SIDE_EFFECT" }).decision, "BLOCK_UNKNOWN_OUTCOME");
  assert.equal(decideReplaySafety({ commitProvenance: "NO_OUTPUT" }).decision, "RETRY_PRECOMMIT_REQUEST");
  assert.equal(decideReplaySafety({ running: true, streamOutputCommitted: true }).decision, "WAIT_FOR_RUNNING_EXECUTION");
  assert.equal(decideReplaySafety({ manuallyStopped: true }).decision, "BLOCK_OPERATOR_STOP");
  assert.equal(decideReplaySafety({ authorizationRefused: true }).decision, "BLOCK_AUTHORIZATION");
});

test("T-500: P0-E/P0-F the headless owner's reading of a brief says the same as the pane's reading of the error", () => {
  const brief: ZaicodeSessionBrief = {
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
    failure: {
      code: "stream_transport_error",
      reason: "stream_transport_error",
      errorPhase: "stream",
      retryable: false,
      streamOutputCommitted: true,
      at: 1,
    } as ZaicodeSessionFailureBrief,
  };
  assert.equal(zaicodeReplaySafetyOfBrief(brief).wholeTurnResendSafe, false);
  assert.equal(zaicodeReplaySafetyOfError(postCommitStreamError).wholeTurnResendSafe, false);
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion(brief.failure), false);
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion(undefined), true);
  assert.equal(zaicodeReplaySafetyAllowsQueuePromotion({ code: "promotion_failed", at: 1 } as ZaicodeSessionFailureBrief), true);
  // REVIEW self-audit: a stream-SHAPED reason with no commit fact is not proof of a
  // commit. The queue leg must keep promoting it, or a transient provider error would
  // stop that queue for good. Only the pane/turn owners fail closed on a missing fact.
  assert.equal(
    zaicodeReplaySafetyAllowsQueuePromotion({ code: "stream_transport_error", reason: "stream_transport_error", errorPhase: "stream", retryable: false, at: 1 } as ZaicodeSessionFailureBrief),
    true,
    "a missing commit fact must not read as a committed one on the queue leg",
  );
});

test("T-500: P0-E/P0-F the real headless pickers refuse the committed failure and hold the queue head", () => {
  const committed: ZaicodeSessionFailureBrief = {
    code: "stream_transport_error",
    reason: "stream_transport_error",
    errorPhase: "stream",
    retryable: false,
    streamOutputCommitted: true,
    at: 9,
  };
  const hidden = {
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
    updatedAt: 9,
    model: null,
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    queue: { autoDrain: false, itemCount: 1, headItemId: "q-head", pauseReason: "error", pauseOrigin: "system" },
    failure: committed,
  } as unknown as ZaicodeSessionBrief;

  // P0-E: the plain continuation this owner sends would replay committed effects.
  assert.equal(zaicodeBackgroundRetryMayReplay(hidden), false);
  assert.deepEqual(
    pickZaicodeBackgroundRetrySessions([hidden], {
      isLocal: () => false,
      isProjectDisabled: () => false,
      attemptsOf: () => 0,
      maxAttempts: 5,
      mayAutoSend: () => true,
      mayReplayFailure: (brief) => zaicodeBackgroundRetryMayReplay(brief),
    }),
    [],
    "the production wiring passes mayReplayFailure, so the episode is not re-sent",
  );

  // P0-F: the paused queue's next item would run on top of work already done.
  const promotions = pickZaicodeBackgroundQueueRetrySessions({}, [hidden], {
    isLocal: () => false,
    isStopped: () => false,
    isProjectDisabled: () => false,
    isQuotaWall: () => false,
    maxAttempts: 3,
    mayAutoSend: () => true,
  });
  assert.equal(promotions.length, 0, "no next-item promotion until the committed turn is reconciled");

  // P0-J: the same session with a pre-commit failure keeps both recoveries.
  const transient = { ...hidden, failure: { code: "promotion_failed", retryable: true, at: 9 } } as ZaicodeSessionBrief;
  assert.equal(zaicodeBackgroundRetryMayReplay(transient), true);
  assert.equal(
    pickZaicodeBackgroundQueueRetrySessions({}, [transient], {
      isLocal: () => false,
      isStopped: () => false,
      isProjectDisabled: () => false,
      isQuotaWall: () => false,
      maxAttempts: 3,
      mayAutoSend: () => true,
    }).length,
    1,
    "an ordinary pre-commit pause still promotes its head item",
  );
});