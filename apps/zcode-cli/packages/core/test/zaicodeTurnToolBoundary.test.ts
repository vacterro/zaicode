import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEvent } from "@zcode/contracts";
import { executeToolCall } from "../src/tool/executor/call-runner.js";
import type { BackgroundTaskTracker } from "../src/tool/executor/background-tasks.js";
import type { ToolExecutorDeps } from "../src/tool/executor/types.js";
import type { ToolEntry } from "../src/tool/types.js";
import { ToolRegistryImpl } from "../src/tool/registry.js";

/**
 * A tool hidden from the provider is not the same as a tool that cannot run.
 *
 * The audit wave's AskUserQuestion is removed from the provider's tool table, but
 * that only changes what the model SEES. A model can still emit the name from
 * context or from a truncated transcript, and before this guard that call walked
 * straight into the permission flow -- a real dialog waiting for a real answer,
 * in a job that was supposed to need neither. These tests prove the call is now
 * refused at the execution boundary.
 *
 * The registry deliberately still CONTAINS the tool: absence from the provider
 * table is modelled by the denylist, which is exactly the runtime case where
 * registration and visibility disagree.
 */

const SESSION_ID = "sess_boundary";

function makeEntry(name: string, calls: string[]): ToolEntry {
  return {
    capability: `${name} stub`,
    metadata: {
      name,
      description: `${name} stub`,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 30_000,
      maxOutputBytes: 10_000,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: async () => {
      calls.push(name);
      return { content: "ran" };
    },
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: {} },
    permission: {
      permission: `${name.toLowerCase()}.stub`,
      reason: `${name} is a stub`,
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 10_000, maxModelBytes: 10_000 },
    timeout: { defaultMs: 30_000 },
    cancellation: { supportsCancellation: true },
    trace: { recordInput: false, recordOutput: false },
  } as unknown as ToolEntry;
}

function makeDeps(calls: string[], events: SessionEvent[]) {
  const registry = new ToolRegistryImpl();
  registry.register(makeEntry("AskUserQuestion", calls));
  registry.register(makeEntry("Read", calls));
  return {
    registry,
    sessionId: SESSION_ID,
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    getMode: () => "yolo",
    getWorkingDirectory: () => process.cwd(),
    getWorkspaceRoot: () => process.cwd(),
    permissionService: {
      checkPermission: () => ({ allowed: true, decision: "allow", reason: "test", riskLevel: "low" }),
    },
    model: undefined,
    logger: {
      info: () => {},
      warn: () => {},
      debug: () => {},
      error: () => {},
    },
  } as unknown as ToolExecutorDeps;
}

const background = { trackBackgroundTask: async () => {} } as unknown as BackgroundTaskTracker;

test("a tool the turn forbids never reaches its handler", async () => {
  const calls: string[] = [];
  const events: SessionEvent[] = [];
  const deps = makeDeps(calls, events);

  const result = await executeToolCall(
    deps,
    background,
    { id: "call_1", name: "AskUserQuestion", input: {} },
    { disallowedTools: ["AskUserQuestion"] },
  );

  assert.equal(result.success, false, "the call is refused");
  assert.deepEqual(calls, [], "the handler did not run");
  assert.equal(
    events.some((event) => event.type === "tool_call_error"),
    true,
    "the refusal is reported so the runtime does not wait for a result",
  );
});

test("the same call runs when the turn does not forbid it", async () => {
  // The control: without this the test above could pass because the tool is
  // never callable in the harness, which would prove nothing about the guard.
  const calls: string[] = [];
  const events: SessionEvent[] = [];
  const deps = makeDeps(calls, events);

  const result = await executeToolCall(
    deps,
    background,
    { id: "call_1", name: "AskUserQuestion", input: {} },
    undefined,
  );

  assert.equal(result.success, true);
  assert.deepEqual(calls, ["AskUserQuestion"], "the handler ran because nothing denied it");
});

test("the guard is name-scoped: other tools on the same strip still run", async () => {
  const calls: string[] = [];
  const events: SessionEvent[] = [];
  const deps = makeDeps(calls, events);

  const result = await executeToolCall(
    deps,
    background,
    { id: "call_2", name: "Read", input: {} },
    { disallowedTools: ["AskUserQuestion"] },
  );

  assert.equal(result.success, true);
  assert.deepEqual(calls, ["Read"]);
});

test("an empty denylist changes nothing", async () => {
  const calls: string[] = [];
  const events: SessionEvent[] = [];
  const deps = makeDeps(calls, events);

  const result = await executeToolCall(
    deps,
    background,
    { id: "call_1", name: "AskUserQuestion", input: {} },
    { disallowedTools: [] },
  );

  assert.equal(result.success, true);
  assert.deepEqual(calls, ["AskUserQuestion"]);
});
