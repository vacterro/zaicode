import assert from "node:assert/strict";
import test from "node:test";
import {
  deferredOutcome,
  settledOutcome,
  zaicodeDirectorTickDefersProject,
} from "../src/zaicode/zaicodeDirectorTickDeferral.js";

/**
 * T-671 (D01/D02): a stalled `audit.settle()` used to end the whole tick, so a
 * permanently hung audit in one project starved completed executor work in
 * every other project. Only the lanes whose decision depends on the settled
 * audit may be deferred.
 */

test("T-671: an answered settlement defers nothing", () => {
  assert.equal(
    zaicodeDirectorTickDefersProject({ outcome: settledOutcome(null), project: { state: "RUNNING" } }),
    false,
  );
  assert.equal(
    zaicodeDirectorTickDefersProject({
      outcome: settledOutcome(null),
      project: { state: "WAITING_EXECUTOR" },
    }),
    false,
  );
});

test("T-671: a stalled settle defers the audit lane that would judge stale state", () => {
  assert.equal(
    zaicodeDirectorTickDefersProject({ outcome: deferredOutcome("settle timed out"), project: { state: "RUNNING" } }),
    true,
  );
});

test("T-671: a stalled settle never defers executor observation", () => {
  // The handback is judged from the project's own durable record, not from the
  // audit settlement: starving it is exactly the reported starvation.
  assert.equal(
    zaicodeDirectorTickDefersProject({
      outcome: deferredOutcome("settle timed out"),
      project: { state: "WAITING_EXECUTOR" },
    }),
    false,
  );
});


test("T-685 §5 S02: a cooldown skip is NOT a successful settlement", () => {
  const skipped = settledOutcome("audit settle was not started (cooldown)");
  assert.equal(
    zaicodeDirectorTickDefersProject({ outcome: skipped, project: { state: "RUNNING" } }),
    true,
    "a RUNNING lane must not judge stale audit state after a skipped settle",
  );
  assert.equal(
    zaicodeDirectorTickDefersProject({ outcome: skipped, project: { state: "WAITING_EXECUTOR" } }),
    false,
    "an independently judgeable executor lane remains eligible",
  );
});
