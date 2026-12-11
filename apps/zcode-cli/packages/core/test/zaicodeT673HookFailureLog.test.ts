import assert from "node:assert/strict";
import { test } from "node:test";
import { HookEventName } from "@zcode/contracts";
import { InMemoryHookRunner } from "../src/hooks/runner.js";

/**
 * T-673 / ingress diagnosis: `hook.run.failed` used to log only which hook
 * failed. The session event already carried the error message, so the file the
 * operator is told to read had 83 consecutive failures with no reason and the
 * trusted-ingress break was undiagnosable. The log now carries the same
 * sanitized text as the event.
 */

function capturedLogger() {
  const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
  return {
    warnings,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: (message: string, context?: Record<string, unknown>) => {
        warnings.push({ message, context });
      },
      error: () => undefined,
    },
  };
}

test("T-673: a failed hook logs the reason, not only its identity", async () => {
  const { warnings, logger } = capturedLogger();
  const runner = new InMemoryHookRunner({
    logger: logger as never,
    hooks: [
      {
        event: HookEventName.UserPromptSubmit,
        source: "test",
        callback: async () => {
          throw new Error("PROJECT_UNBOUND: no SAIPEN project for this event");
        },
      },
    ],
  });

  const result = await runner.run({
    hookEventName: HookEventName.UserPromptSubmit,
    sessionId: "sess_test",
    traceId: "trace_test",
    turnId: "turn_test",
    cwd: "V:/work",
    mode: "build",
    timestamp: new Date().toISOString(),
    prompt: "cc",
  } as never);

  assert.ok(result, "the run completes without throwing");
  const failure = warnings.find((entry) => entry.context?.event === "hook.run.failed");
  assert.ok(failure, "hook.run.failed is logged");
  assert.equal(
    failure.context?.errorMessage,
    "PROJECT_UNBOUND: no SAIPEN project for this event",
    "the boundary's own words reach the log",
  );
});
