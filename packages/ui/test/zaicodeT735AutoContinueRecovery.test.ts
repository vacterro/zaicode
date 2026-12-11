import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyZaicodeContinueFailure,
  zaicodeContinueStepKey,
} from "../src/zaicode/zaicodeContinueFailure.js";
import {
  runZaicodeContinuePlan,
  type ZaicodeContinuePlan,
  type ZaicodeProjectContinueHandle,
} from "../src/zaicode/zaicodeContinue.js";

function planWith(steps: ZaicodeContinuePlan["steps"]): ZaicodeContinuePlan {
  return { steps, skipped: [] };
}

function sessionStep(projectKey: string, sessionId: string): ZaicodeContinuePlan["steps"][number] {
  return {
    kind: "session",
    projectKey,
    projectName: projectKey,
    sessionId,
    title: sessionId,
    command: { kind: "text", text: "cc" },
    why: "test",
    autoEligible: true,
  };
}

function handle(send: ZaicodeProjectContinueHandle["send"]): ZaicodeProjectContinueHandle {
  return {
    send,
    start: async () => "sess_started",
    stop: async () => {},
    clear: async () => {},
    markUnread: async () => {},
  };
}

test("T-735: a missing session is structural, not a transport retry", () => {
  const verdict = classifyZaicodeContinueFailure(
    new Error(
      "Session is not active and not persisted: sess_c98e10d2 (fault.subscribe.sessionNotFound)",
    ),
  );
  assert.equal(verdict.classification, "session-not-found");
  assert.equal(verdict.retryable, false);
  assert.match(verdict.operatorAction, /error panel/i);
});

test("T-735: transport and provider failures stay retryable; unknown failures do not", () => {
  assert.equal(classifyZaicodeContinueFailure(new Error("socket hang up")).retryable, true);
  assert.equal(classifyZaicodeContinueFailure(new Error("provider overloaded (429)")).retryable, true);
  assert.equal(classifyZaicodeContinueFailure(new Error("goal budget exhausted")).retryable, false);
  assert.equal(classifyZaicodeContinueFailure(new Error("kaboom")).retryable, false);
});

test("T-735: one missing session does not block a healthy sibling project", async () => {
  const missing = sessionStep("project-a", "sess_missing");
  const healthy = sessionStep("project-b", "sess_healthy");
  const sends: string[] = [];

  const outcome = await runZaicodeContinuePlan(planWith([missing, healthy]), (projectKey) =>
    projectKey === "project-a"
      ? handle(async (sessionId) => {
          assert.equal(sessionId, "sess_missing");
          throw new Error(
            "Session is not active and not persisted: sess_missing (fault.subscribe.sessionNotFound)",
          );
        })
      : handle(async (sessionId) => {
          sends.push(sessionId);
        }),
  );

  assert.deepEqual(sends, ["sess_healthy"]);
  assert.equal(outcome.failed.length, 1);
  assert.equal(outcome.failedDetails.length, 1);
  assert.equal(outcome.failedDetails[0]!.classification, "session-not-found");
  assert.equal(outcome.failedDetails[0]!.retryable, false);
  assert.equal(outcome.failedSteps.length, 1);
  assert.equal(outcome.sent.length, 1);
});

test("T-735: a disconnected host is reported as retryable and carries the step", async () => {
  const step = sessionStep("project-c", "sess_c");
  const outcome = await runZaicodeContinuePlan(planWith([step]), () => null);
  assert.equal(outcome.failedDetails[0]!.classification, "not-connected");
  assert.equal(outcome.failedDetails[0]!.retryable, true);
  assert.equal(zaicodeContinueStepKey(outcome.failedDetails[0]!.step), zaicodeContinueStepKey(step));
});
