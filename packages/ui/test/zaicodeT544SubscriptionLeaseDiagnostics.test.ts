// T-544 (SRC-392): a subscription fault whose reason code is the local durable
// storage contention refusal (`coordinator_lease_held` and its siblings, defined
// in apps/zcode-cli/packages/adapters/.../storage-coordination.ts) used to fall
// through every FAULT_RULES entry and land in category "unknown" -- the shipped
// error card then showed an internal code with no cause and no actionable action,
// i.e. the "unclassified subscription failure" the report quoted next to
// `sub-mwj35663-1k`. These assertions pin the classification so a retryable local
// lease refusal can never again be reported as an unclassified fault.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifySubscriptionFault,
  SubscriptionDiagnostics,
} from "../src/v4/subscriptionDiagnostics.js";

test("T-544 1: storage-coordination refusals classify as runtime, never unknown", () => {
  for (const code of [
    "coordinator_lease_held",
    "coordinator_lease_unknown",
    "session_activity_unknown",
  ]) {
    const classification = classifySubscriptionFault(code);
    assert.equal(
      classification.category,
      "runtime",
      `${code} must not be reported as an unclassified subscription fault`,
    );
    assert.ok(
      classification.cause.trim().length > 0 && !classification.cause.includes("未分类"),
      `${code} must carry its own cause instead of the unclassified fallback`,
    );
  }
});

test("T-544 2: the classification rule stays narrow", () => {
  assert.equal(classifySubscriptionFault("something.new").category, "unknown");
  assert.equal(
    classifySubscriptionFault("fault.subscription.notOwned").category,
    "publisher",
  );
});

test("T-544 3: the recorded first failure carries the runtime category", () => {
  const diagnostics = new SubscriptionDiagnostics("conversation/sess-t544");
  diagnostics.noteFault("coordinator_lease_held", {
    deliveryKind: "initial",
    generation: 1,
    subscriptionId: "sub-mwj35663-1k",
  });
  const snapshot = diagnostics.snapshot();
  assert.equal(snapshot.reasonCode, "coordinator_lease_held");
  assert.equal(snapshot.faultCategory, "runtime");
  assert.equal(snapshot.firstFailure?.category, "runtime");
});
