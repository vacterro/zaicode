import assert from "node:assert/strict";
import test from "node:test";
import { WORKFLOW_RUNS_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import {
  resolveWorkflowConcurrencyCeiling,
  WORKFLOW_CONCURRENCY_CEILING_MAX,
} from "../src/app/workflow-concurrency-ceiling.js";

// Operator 2026-12-17: ZAICODE uses as many subagents as the work needs by default.
// The old CPU formula min(16, availableParallelism() - 2) capped a 16-core machine
// at 14; the ceiling is now the protocol's payload bound and does not depend on CPU.
test("the default workflow subagent ceiling is the protocol bound, not the CPU count", () => {
  assert.equal(WORKFLOW_CONCURRENCY_CEILING_MAX, WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling);
  assert.equal(resolveWorkflowConcurrencyCeiling(), WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling);
  assert.equal(resolveWorkflowConcurrencyCeiling(() => 2), WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling);
  assert.equal(resolveWorkflowConcurrencyCeiling(() => 16), WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling);
  assert.equal(resolveWorkflowConcurrencyCeiling(() => 128), WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling);
});
