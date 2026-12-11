// T-529 red-control oracle: the command-center goal handler is the manual door
// into the same store the automatic fence protects. Before this change it wrote
// with no generation expectation and resumed a terminal goal, so the operator
// could resurrect a complete generation from a stale read.
//
// The oracle drives the real handler with a recording app. The subject under
// test is the handler; the app is the harness, identical in both stages.

import assert from "node:assert/strict";
import test from "node:test";
import { handleTargetCommand } from "../src/command-center/handlers/goal.js";

function goal(status, targetID = "gen-A") {
  return {
    sessionID: "sess_goal",
    targetID,
    objective: "automatic goal",
    summaryTitle: null,
    status,
    pauseOrigin: null,
    tokenBudget: null,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    time: { created: 1, updated: 2 },
  };
}

function app(recording, current) {
  return {
    readTarget: async () => recording.current,
    setTarget: async (input) => {
      recording.set = input;
      recording.current = current ?? { ...goal("active", input.expectedTargetID ?? "gen-B") };
      return recording.current;
    },
    updateTargetStatus: async (status, _pause, expectation) => {
      recording.update = { status, expectation };
      recording.current = { ...recording.current, status };
      return recording.current;
    },
    clearTarget: async () => true,
    continueActiveTarget: async () => {
      recording.continued = true;
      return { response: "continued" };
    },
  };
}

function depsFor(current) {
  const recording = { current, continued: false };
  return {
    recording,
    deps: { getApp: async () => app(recording, undefined), getMode: () => "build" },
    options: {},
  };
}

test("resume refuses a terminal generation and writes nothing", async () => {
  const { recording, deps, options } = depsFor(goal("complete"));
  const result = await handleTargetCommand("resume", deps, options);
  assert.match(result.response, /complete/);
  assert.equal(recording.update, undefined, "a terminal resume performs no durable write");
  assert.equal(recording.continued, false, "a refused resume continues nothing");
});

test("a set over a live goal supplies the generation it decided against", async () => {
  const { recording, deps, options } = depsFor(goal("active", "gen-A"));
  await handleTargetCommand("replace next objective", deps, options);
  assert.deepEqual(
    {
      expectedTargetID: recording.set?.expectedTargetID,
      expectedTargetStatus: recording.set?.expectedTargetStatus,
      expectedTargetUpdatedAt: recording.set?.expectedTargetUpdatedAt,
    },
    { expectedTargetID: "gen-A", expectedTargetStatus: "active", expectedTargetUpdatedAt: 2 },
  );
});

test("a refused write keeps its identity and continues nothing", async () => {
  const { recording, deps, options } = depsFor(goal("active", "gen-A"));
  const result = await handleTargetCommand("replace next objective", deps, options);
  assert.match(result.response, /changed before replacement/);
  assert.equal(recording.continued, false, "a refused replacement continues no turn");
});

test("a resume over a live goal still passes its generation and resumes", async () => {
  const { recording, deps, options } = depsFor(goal("paused", "gen-A"));
  const result = await handleTargetCommand("resume", deps, options);
  assert.equal(recording.update.expectation.targetID, "gen-A");
  assert.equal(recording.update.expectation.status, "paused");
  assert.equal(recording.continued, true);
  assert.equal(result.response, "continued");
});