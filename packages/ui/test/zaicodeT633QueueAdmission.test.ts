import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyQueuePause,
  isQueuePauseRecoverable,
  zaicodeQueueMayAutoResume,
  type ZaicodeQueueResumeFacts,
} from "../src/zaicode/zaicodeQueueAutoResume.js";

// T-633 / SRC-471 §12: "Järjekord peatati, sest vastus ebaõnnestus (activePrompt)".
// The typed busy-session codes are recoverable only after the foreground owner
// settles; the untyped legacy code must keep blocking automatic resume.

test("typed activePrompt codes classify as transient and recoverable", () => {
  for (const code of ["activePrompt.turn_not_steerable", "activePrompt.no_active_turn"]) {
    assert.equal(classifyQueuePause({ pauseReasonCode: code }), "transient");
    assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: code }), true);
  }
});

test("the untyped activePrompt code stays unknown and non-recoverable", () => {
  assert.equal(classifyQueuePause({ pauseReasonCode: "activePrompt" }), "unknown");
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "activePrompt" }), false);
});

function facts(patch: Partial<ZaicodeQueueResumeFacts> = {}): ZaicodeQueueResumeFacts {
  return {
    hasSession: true,
    queueItems: 2,
    autoDrain: false,
    pauseReason: "error",
    pauseOrigin: "system",
    pauseReasonCode: "activePrompt.turn_not_steerable",
    phase: "idle",
    quotaWall: false,
    mayAutoSend: true,
    attempts: 0,
    maxAttempts: 3,
    ...patch,
  };
}

test("an idle queue resumes automatically after a typed busy rejection", () => {
  assert.equal(zaicodeQueueMayAutoResume(facts()), true);
});

test("the queue waits while the foreground still runs or the operator stopped it", () => {
  assert.equal(zaicodeQueueMayAutoResume(facts({ phase: "running" })), false);
  assert.equal(zaicodeQueueMayAutoResume(facts({ phase: "prewarming" })), false);
  assert.equal(
    zaicodeQueueMayAutoResume(facts({ pauseReason: "stopped", pauseOrigin: "user" })),
    false,
  );
  assert.equal(zaicodeQueueMayAutoResume(facts({ mayAutoSend: false })), false);
  assert.equal(zaicodeQueueMayAutoResume(facts({ attempts: 3 })), false);
});
