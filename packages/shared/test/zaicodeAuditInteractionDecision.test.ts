import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyZaicodeAuditInteraction,
  shouldResolveZaicodeAuditInteractionWithPolicy,
} from "../src/zaicode-audit-interaction-decision.js";

/**
 * The screenshot fixture, reproduced from the real 2026-10-24 session
 * (sess_372667c0, campaign caccaeef). The exact question text and both exact
 * option labels are used verbatim, so this test keeps failing if the text
 * stops being classified as the routine confirmation it was.
 *
 * What the classifier must NOT do:
 *   - pick an option (silence is not an answer, and option 1 is not a default);
 *   - turn a security or scope question into a routine one;
 *   - fire for a non-audit job.
 */
const SCREENSHOT = {
  question: "Audit core inspection complete. Proceed?",
  optionLabels: ["Proceed", "Review"],
} as const;

const AUDIT = { campaignId: "caccaeef-024f-4e34-924a-bbc24b25bed7", waveId: "core", attempt: 1 };

test("the exact screenshot question is a routine workflow confirmation", () => {
  const decision = classifyZaicodeAuditInteraction(SCREENSHOT);
  assert.equal(decision.classification, "ROUTINE_WORKFLOW_CONFIRMATION");
  assert.equal(decision.action, "CONTINUE_WITH_POLICY");
});

test("the screenshot scenario resolves for an audit job and keeps its wave identity", () => {
  const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
    auditMetadata: AUDIT,
    question: SCREENSHOT,
  });
  assert.equal(decision.resolve, true);
  assert.equal(decision.classification, "ROUTINE_WORKFLOW_CONFIRMATION");
});

test("the same question in an ordinary session is left to the operator", () => {
  // TEST-08 from the other side: the policy is bound to audit metadata, so the
  // identical text in a normal chat must not be auto-resolved.
  const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
    auditMetadata: null,
    question: SCREENSHOT,
  });
  assert.equal(decision.resolve, false);
  assert.equal(decision.classification, "ROUTINE_WORKFLOW_CONFIRMATION");
});

test("every routine label the auditor used in the real transcript resolves", () => {
  // The first (failed) attempt of the real session asked about finishing the
  // audit and outputting the report; the second used Proceed/Review.
  for (const question of [
    {
      question: "Audit core inspection complete. Proceed to output audit report?",
      optionLabels: ["Complete"],
    },
    { question: "Should I save the report now?", optionLabels: ["Save", "Review findings"] },
    { question: "Ready to move to the next wave?", optionLabels: ["Next", "Stay"] },
    { question: "Shall I finish the audit?", optionLabels: ["Finish"] },
  ]) {
    const decision = classifyZaicodeAuditInteraction(question);
    assert.equal(
      decision.action,
      "CONTINUE_WITH_POLICY",
      `${question.question} must not wait for a human`,
    );
  }
});

test("a security authorization is never auto-resolved, even with a proceed option", () => {
  // TEST-09/TEST-10: the word "proceed" must not be enough. A credential or
  // publish question stays a real dialog even inside an audit job.
  for (const question of [
    { question: "Proceed and deploy to production?", optionLabels: ["Proceed", "Cancel"] },
    { question: "Continue with this API key?", optionLabels: ["Continue", "Stop"] },
    { question: "Okay to push the branch?", optionLabels: ["Yes", "No"] },
    { question: "Proceed and delete the old artifacts?", optionLabels: ["Proceed", "Keep"] },
  ]) {
    const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
      auditMetadata: AUDIT,
      question,
    });
    assert.equal(decision.classification, "SECURITY_AUTHORIZATION", question.question);
    assert.equal(decision.resolve, false, `${question.question} must stay with the operator`);
  }
});

test("a repair request inside a read-only audit is out of scope, not routine", () => {
  const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
    auditMetadata: AUDIT,
    question: { question: "Proceed and apply the fix now?", optionLabels: ["Proceed", "Skip"] },
  });
  assert.equal(decision.classification, "OUT_OF_SCOPE_OPERATION");
  assert.equal(decision.resolve, false);
});

test("unreadable evidence continues with a documented limitation instead of a question", () => {
  const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
    auditMetadata: AUDIT,
    question: {
      question: "The config file is not readable. How should I continue?",
      optionLabels: ["Skip it", "Stop"],
    },
  });
  assert.equal(decision.classification, "MISSING_EVIDENCE");
  assert.equal(decision.resolve, true);
});

test("an unrecognised question stays the operator's decision", () => {
  // Fail closed: a decision the policy cannot read is exactly the kind of thing
  // that should reach a human. Auto-continuing here would be guessing.
  const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
    auditMetadata: AUDIT,
    question: {
      question: "Which of these two product directions should the redesign follow?",
      optionLabels: ["Direction A", "Direction B"],
    },
  });
  assert.equal(decision.classification, "TRUE_OPERATOR_DECISION");
  assert.equal(decision.resolve, false);
});

test("a partial audit identity is not enough to auto-resolve", () => {
  for (const metadata of [
    { campaignId: "camp-1" },
    { waveId: "core" },
    { campaignId: "", waveId: "" },
    null,
    undefined,
  ]) {
    const decision = shouldResolveZaicodeAuditInteractionWithPolicy({
      auditMetadata: metadata as never,
      question: SCREENSHOT,
    });
    assert.equal(decision.resolve, false);
  }
});

test("the decision names why, without quoting the question back", () => {
  const decision = classifyZaicodeAuditInteraction(SCREENSHOT);
  assert.ok(decision.reason.length > 0);
  // The recorded reason is used in a durable interaction log; carrying the
  // model's own words there would let model text pose as runtime evidence.
  assert.ok(!decision.reason.includes(SCREENSHOT.question));
});
