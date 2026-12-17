import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskTerminalOutcome } from "../src/session/zcodeTaskService.js";
import { createZCodeTaskServiceAdapter } from "../src/zcode-agent/zcodeTaskServiceAdapter.js";
import type { ZCodeTaskIndexTerminalEvent } from "../src/zcode-agent/zcodeTaskIndexSyncer.js";
import { terminalFailureReason } from "../src/zcode-agent/zcodeTerminalFailureReason.js";

// A task the model refused ended "failed" with no reason: the terminal event the queue
// writes from carried the outcome only, and the summary's own failure was dropped.

test("a failed turn's reason is the provider's message, its status and the recorded code", () => {
  assert.equal(
    terminalFailureReason({
      lastFailure: { code: "model_request_failed", statusCode: 400, providerErrorMessage: "  The request was refused.  " },
    }),
    "model_request_failed (HTTP 400): The request was refused.",
  );
  assert.equal(
    terminalFailureReason({ lastFailure: { code: "provider_error", reason: "invalid_request" } }),
    "provider_error: invalid_request",
  );
  assert.equal(terminalFailureReason({ lastFailure: { code: "rate_limited", reason: "rate_limited" } }), "rate_limited");
});

test("a failed turn with no recorded failure still says so, and a long message is cut to a line", () => {
  assert.equal(terminalFailureReason({}), "The turn failed; no reason was recorded.");
  // Blank words are no reason: they never hide the next one, and an empty code still names a failure.
  assert.equal(
    terminalFailureReason({ lastFailure: { code: "provider_error", reason: "   ", providerErrorCode: "E123" } }),
    "provider_error: E123",
  );
  assert.equal(terminalFailureReason({ lastFailure: { code: "" } }), "The turn failed");
  assert.equal(terminalFailureReason({ lastFailure: { code: " ", statusCode: 503 } }), "The turn failed (HTTP 503)");
  const long = terminalFailureReason({ lastFailure: { code: "x", providerErrorMessage: "y".repeat(2_000) } });
  assert.equal(long.length, 600);
  assert.ok(long.endsWith("…"));
});

test("the task service hands a failed turn's reason to the queue, and none for a success", () => {
  let fire: ((event: ZCodeTaskIndexTerminalEvent) => void) | undefined;
  type Options = Parameters<typeof createZCodeTaskServiceAdapter>[0];
  const service = createZCodeTaskServiceAdapter({
    zcodeAgentService: { disposeAll() {} } as unknown as Options["zcodeAgentService"],
    taskIndexRepo: { close() {} } as unknown as Options["taskIndexRepo"],
    taskIndexSyncer: {
      onSessionTerminalEvent: (listener: (event: ZCodeTaskIndexTerminalEvent) => void) => {
        fire = listener;
        return { dispose() {} };
      },
      onSessionReadyEvent: () => ({ dispose() {} }),
      ensureSessionSubscription() {},
      disposeAll() {},
    } as unknown as Options["taskIndexSyncer"],
  });
  try {
    const seen: ZCodeTaskTerminalOutcome[] = [];
    service.onDynamicTaskTerminalOutcome("task-1")((outcome) => seen.push(outcome));
    const target = { workspacePath: "V:/fixture", sessionId: "task-1" };
    fire?.({ target, kind: "turn.failed", error: "model_request_failed (HTTP 400): The request was refused." });
    fire?.({ target, kind: "turn.completed" });
    fire?.({ target: { ...target, sessionId: "task-2" }, kind: "turn.failed", error: "another task" });
    assert.deepEqual(seen, [
      { taskId: "task-1", outcome: "failed", error: "model_request_failed (HTTP 400): The request was refused." },
      { taskId: "task-1", outcome: "succeeded" },
    ]);
  } finally {
    service.disposeAll();
  }
});
