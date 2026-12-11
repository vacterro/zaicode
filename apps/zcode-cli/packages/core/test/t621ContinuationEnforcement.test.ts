import assert from "node:assert/strict";
import test from "node:test";
import {
  type SaipenAutomation,
  type SaipenGoalProjection,
  saipenContinuationAuthority,
} from "../src/runtime/methods/saipen-goal-authority.js";
import { TASK_LIST_TOOL_NAME } from "@zcode/contracts";
import { taskListToolEntry } from "../src/tool/handlers/task-list.js";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.js";

const projection = (automation: SaipenAutomation): SaipenGoalProjection => ({
  phase: "BUILD",
  claimedTicket: "T-621",
  topWorkableTicket: "T-621",
  closureComplete: false,
  blocker: null,
  automation,
});

test("T621-R2 admissible work yields an explicit continue action", () => {
  const decision = saipenContinuationAuthority(
    projection({ disposition: "CONTINUE", nextCommand: "cc", operatorActionDue: false, reasonCode: "workable" }),
    "next_action_from_verifier",
  );
  assert.equal(decision.kind, "continue");
});

test("T621-R3 hard-wait and operator authority are never overridden", () => {
  for (const automation of [
    { disposition: "WAIT_USER", operatorActionDue: true, reasonCode: "hard_wait" },
    { disposition: "WAIT_EXTERNAL", operatorActionDue: false, reasonCode: "external" },
    { disposition: "BLOCKED", operatorActionDue: true, reasonCode: "safety_valve" },
  ] as SaipenAutomation[]) {
    const decision = saipenContinuationAuthority(projection(automation), "cc");
    assert.equal(decision.kind, "suspend", automation.disposition);
    assert.match(decision.reason, /automatic continuation is suspended/);
  }
});

test("T621-R2 TaskList exposes owned work for self-reconciliation", async () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  registry.register({
    taskId: "bash-1",
    agentId: "a",
    agentType: "local_bash",
    description: "isolated regression",
    status: "running",
    startedAt: new Date(Date.now() - 1000),
    lastConfirmedAt: Date.now(),
    type: "local_bash",
  });
  const result = await taskListToolEntry.handler({} as never, {
    toolCallId: "c",
    traceId: "t",
    abortSignal: new AbortController().signal,
    runtimeTaskRegistry: registry,
  } as never) as { tasks: unknown[] };
  assert.equal(TASK_LIST_TOOL_NAME, "TaskList");
  assert.equal(result.tasks.length, 1);
});
