import assert from "node:assert/strict";
import test from "node:test";
import {
  effectiveCompletionStage,
  isVerifiedDone,
  stageEvidenceSufficient,
  type StageEvidence,
} from "../src/zaicode/zaicodeDirectorCompletion.js";

const NONE: StageEvidence = {
  codeDelta: false,
  testsPassed: false,
  buildMatches: false,
  ticketTerminal: false,
  auditAccepted: false,
};

test("turn completion needs no objective evidence", () => {
  assert.equal(stageEvidenceSufficient({ stage: "TURN_COMPLETED", evidence: NONE }), true);
});

test("a claimed DONE with only a code delta is demoted to TASK_COMPLETED", () => {
  const evidence = { ...NONE, codeDelta: true };
  assert.equal(
    effectiveCompletionStage({ stage: "GOAL_CLAIMED_COMPLETE", evidence }),
    "TASK_COMPLETED",
  );
  assert.equal(isVerifiedDone({ stage: "GOAL_CLAIMED_COMPLETE", evidence }), false);
});

test("a ticket checkbox alone never proves a verified goal", () => {
  const evidence = { ...NONE, codeDelta: true, ticketTerminal: true };
  assert.equal(
    effectiveCompletionStage({ stage: "TICKET_COMPLETED", evidence }),
    "TASK_COMPLETED",
  );
  assert.equal(isVerifiedDone({ stage: "GOAL_VERIFIED_COMPLETE", evidence }), false);
});

test("verified goal needs code delta, tests, build and terminal ticket", () => {
  const evidence = {
    ...NONE,
    codeDelta: true,
    testsPassed: true,
    buildMatches: true,
    ticketTerminal: true,
  };
  assert.equal(
    effectiveCompletionStage({ stage: "GOAL_VERIFIED_COMPLETE", evidence }),
    "GOAL_VERIFIED_COMPLETE",
  );
  assert.equal(isVerifiedDone({ stage: "GOAL_VERIFIED_COMPLETE", evidence }), true);
});

test("audit acceptance additionally needs an independent audit verdict", () => {
  const evidence = {
    ...NONE,
    codeDelta: true,
    testsPassed: true,
    buildMatches: true,
    ticketTerminal: true,
  };
  assert.equal(
    effectiveCompletionStage({ stage: "AUDIT_ACCEPTED", evidence }),
    "GOAL_VERIFIED_COMPLETE",
  );
  assert.equal(
    effectiveCompletionStage({ stage: "AUDIT_ACCEPTED", evidence: { ...evidence, auditAccepted: true } }),
    "AUDIT_ACCEPTED",
  );
});

test("no stage is ever promoted above what was claimed", () => {
  const full = {
    codeDelta: true,
    testsPassed: true,
    buildMatches: true,
    ticketTerminal: true,
    auditAccepted: true,
  };
  assert.equal(effectiveCompletionStage({ stage: "TASK_COMPLETED", evidence: full }), "TASK_COMPLETED");
});
