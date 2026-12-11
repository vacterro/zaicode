import assert from "node:assert/strict";
import test from "node:test";
import { CoreErrorType } from "../../../apps/zcode-cli/packages/contracts/src/errors/index.js";
import {
  zaicodeQueueDiagnosticBudgetLeft,
  zaicodeQueueFailureRule,
} from "@zcode/shared/zaicode-queue-failure";
import {
  classifyQueuePause,
  isQueuePauseRecoverable,
} from "../src/zaicode/zaicodeQueueAutoResume.js";

// T-647 / SAIHANDOFF-33 §9-§10: Core persists `coreError.type` as the durable
// pause cause. The consumer used to know only a handwritten guard whitelist, so
// an ordinary failure became an UNKNOWN permanent hold. These cases pin the one
// shared producer-consumer contract.

test("T647-Q1: every real Core error type is classified, none falls through to unknown", () => {
  for (const code of Object.values(CoreErrorType)) {
    const classification = classifyQueuePause({ pauseReason: "error", pauseOrigin: "system", pauseReasonCode: code });
    assert.notEqual(classification, "unknown", `${code} must have a typed classification`);
    assert.notEqual(zaicodeQueueFailureRule(code).class, "unknown", `${code} must exist in the shared contract`);
  }
});

test("T647-Q2: TurnToolFailed and a generic ordinary turn error recover without an operator", () => {
  for (const code of ["TurnToolFailed", "unknown_error", "tool_execution_failed", "model_error"]) {
    assert.equal(classifyQueuePause({ pauseReason: "error", pauseOrigin: "system", pauseReasonCode: code }), "transient", code);
    assert.equal(
      isQueuePauseRecoverable({ pauseReason: "error", pauseOrigin: "system", pauseReasonCode: code }),
      true,
      code,
    );
  }
});

test("T647-Q3: an operator Stop stays permanent and a manual pause stays operator-owned", () => {
  assert.equal(classifyQueuePause({ pauseReasonCode: "operator_stopped" }), "permanent");
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseReasonCode: "operator_stopped" }), false);
  assert.equal(classifyQueuePause({ pauseReason: "manual", pauseOrigin: "user" }), "operator_required");
  assert.equal(isQueuePauseRecoverable({ pauseReason: "manual", pauseOrigin: "user" }), false);
});

test("T647-Q4: unrecognised identities stay visible diagnostics, never a silent retry", () => {
  assert.equal(classifyQueuePause({ pauseReasonCode: "UnknownError" }), "unknown");
  assert.equal(isQueuePauseRecoverable({ pauseReason: "error", pauseOrigin: "system", pauseReasonCode: "UnknownError" }), false);
  const rule = zaicodeQueueFailureRule("unrecognized_third_party_code");
  assert.equal(rule.class, "unknown");
  assert.equal(rule.reconciliationRequired, true);
  assert.equal(rule.deliveryEligible, true, "the Host may diagnose inside its own bounded budget");
  assert.equal(rule.operationRetryEligible, false);
  assert.equal(zaicodeQueueDiagnosticBudgetLeft(0), 2);
  assert.equal(zaicodeQueueDiagnosticBudgetLeft(2), 0);
});

test("T647-Q5: a missing cause on a system pause keeps its legacy transient meaning", () => {
  assert.equal(classifyQueuePause({ pauseReason: "error", pauseOrigin: "system" }), "transient");
  assert.equal(isQueuePauseRecoverable({ pauseReason: "system_error", pauseOrigin: "system" }), true);
});

test("T647-Q6: a failed tool does not condemn the NEXT queued input, but the same operation is not retried forever", () => {
  const tool = zaicodeQueueFailureRule("tool_execution_failed");
  assert.equal(tool.deliveryEligible, true, "the next unrelated input stays deliverable");
  assert.equal(tool.operatorActionRequired, false);
  const unknownTurn = zaicodeQueueFailureRule("unknown_error");
  assert.equal(unknownTurn.reconciliationRequired, true, "unknown side effects are reconciled before mutation");
  const denied = zaicodeQueueFailureRule("permission_denied");
  assert.equal(denied.deliveryEligible, false, "authority is not bypassed by a retry");
  assert.equal(denied.operatorActionRequired, true);
});
