import assert from "node:assert/strict";
import test from "node:test";
import {
  isVerifiedDone,
  type StageClaim,
} from "../src/zaicode/zaicodeDirectorCompletion.js";

/**
 * T-597 / SRC-440 D2: a valid audit-only task may complete with no code delta.
 * Rejecting it solely for the missing commit is a false negative; accepting an
 * implementation claim without tests is a false positive. Both directions are
 * anchored here with the SAME oracle.
 */
const verifiedEvidence = {
  codeDelta: false,
  testsPassed: true,
  buildMatches: true,
  ticketTerminal: true,
  auditAccepted: true,
};

test("audit-only completion is valid without a code delta", () => {
  const claim: StageClaim = {
    stage: "GOAL_VERIFIED_COMPLETE",
    evidence: { ...verifiedEvidence, workType: "AUDIT_ONLY" } as StageClaim["evidence"],
  };
  assert.equal(isVerifiedDone(claim), true);
});

test("implementation completion without tests stays unverified", () => {
  const claim: StageClaim = {
    stage: "GOAL_VERIFIED_COMPLETE",
    evidence: {
      ...verifiedEvidence,
      codeDelta: true,
      testsPassed: false,
      workType: "IMPLEMENTATION_WORK",
    } as StageClaim["evidence"],
  };
  assert.equal(isVerifiedDone(claim), false);
});
