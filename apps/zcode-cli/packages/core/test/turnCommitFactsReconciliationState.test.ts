import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "../src/runtime/deps.js";
import type { SessionEvent } from "../src/runtime/deps.js";
import { turnCommitFacts } from "../src/runtime/helpers/turn-commit-facts.js";
import { mergeCommitFacts } from "../src/errors/error-payload.js";

function makeEvent(type: (typeof SessionEventType)[keyof typeof SessionEventType], payload: unknown): SessionEvent {
  return {
    id: "evt-1" as any,
    sessionId: "sess-1" as any,
    type,
    timestamp: new Date(),
    traceId: "trace-1" as any,
    sequenceNumber: 1,
    payload,
  };
}

// -------------------------------------------------------------
// P0 SECTION 2 & 3: RECONCILIATION & SETTLEMENT CONTRACT TESTS
// -------------------------------------------------------------

test("R01: Anchor selected followed by retry failure/crash does NOT produce completed settlement", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_1" }),
    // Anchor selected event emitted as checkpoint provenance
    makeEvent(SessionEventType.StreamRecoveryAnchorSelected, {
      attemptId: "att_1",
      anchorId: "anchor_1",
      reason: "latest_committed_tool_result",
      committedToolCallIds: ["call_1"],
    }),
    // Crash / stream blocked immediately after anchor selection without downstream completion
    makeEvent(SessionEventType.StreamRecoveryBlocked, {
      reason: "non_retryable_failure",
      message: "Crash during stream recovery retry",
    }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.durableRecoveryAnchorId, "anchor_1");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "failed", "Crash after anchor selected must be failed, NOT completed");
});

test("R02: Anchor selected with retry not yet started remains pending settlement", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_1" }),
    makeEvent(SessionEventType.StreamRecoveryAnchorSelected, {
      attemptId: "att_1",
      anchorId: "anchor_1",
      reason: "latest_committed_tool_result",
      committedToolCallIds: ["call_1"],
    }),
    makeEvent(SessionEventType.StreamRecoveryRetryStarted, {
      attemptId: "att_1",
      anchorId: "anchor_1",
      retryNumber: 1,
      maxRetries: 3,
      streamMode: "sse",
    }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.durableRecoveryAnchorId, "anchor_1");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "pending", "Anchor selection before completion must remain pending");
});

test("R03: ModelRequest persisted followed by network failure/crash does NOT complete reconciliation", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_1" }),
    // ModelRequest is appended before network execution
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_prepared",
      messages: [
        { role: "assistant", content: "calling tool", toolCalls: [{ id: "call_1", name: "test_tool", input: {} }] },
        { role: "tool", toolCallId: "call_1", content: '{"success":true}' },
      ],
    }),
    // Process crashes or network fails before ModelComplete / TurnComplete
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.durableRecoveryAnchorId, "anchor_1");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "pending", "Prepared ModelRequest without completion must remain pending");
});

test("R04 & R05: Exact tool ID matching prevents prefix collision (call_1 does NOT settle call_10)", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_10" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_10", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_10" }),
    // ModelRequest only consumes call_1, NOT call_10
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_prefix",
      messages: [
        { role: "assistant", content: "calling tool", toolCalls: [{ id: "call_1", name: "test_tool", input: {} }] },
        { role: "tool", toolCallId: "call_1", content: '{"success":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "Done call 1" }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "pending", "call_1 in ModelRequest must not settle call_10");
});

test("R06: ModelRequest missing messages does NOT speculatively settle previous tool results", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_1" }),
    // Missing messages array
    makeEvent(SessionEventType.ModelRequest, { requestId: "req_empty" }),
    makeEvent(SessionEventType.ModelComplete, { content: "Unrelated response" }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "pending", "ModelRequest without messages must not settle previous tools");
});

test("R07: Two committed tools with only one settled leaves reconciliation pending", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_2" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_2", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_2" }),
    // Model request consumes only call_1
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_partial",
      messages: [
        { role: "tool", toolCallId: "call_1", content: '{"success":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "Finished partial" }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "pending", "Turn with unsettled tool results must remain pending");
});

test("R08: Committed tool result preserved on cold restart without duplicate execution", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_durable" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_durable", result: { createdFile: "foo.txt" } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_durable" }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.durableRecoveryAnchorId, "anchor_durable");
  assert.equal(facts.awaitingToolResultReconciliation, true);
  assert.equal(facts.reconciliationState, "pending");
});

test("R09: Relevant model request with exact toolCallId AND downstream ModelComplete authoritatively completes reconciliation", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_1" }),
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_consumer",
      messages: [
        { role: "assistant", content: "calling tool", toolCalls: [{ id: "call_1", name: "test_tool", input: {} }] },
        { role: "tool", toolCallId: "call_1", content: '{"success":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "Tool consumption verified and step completed." }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.durableRecoveryAnchorId, "anchor_1");
  assert.equal(facts.awaitingToolResultReconciliation, undefined);
  assert.equal(facts.reconciliationState, "completed", "Exact tool consumption with ModelComplete settles result");
});

test("R10: Historical StreamRecoveryBlocked followed by genuine recovery with ModelComplete completes reconciliation", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryBlocked, { reason: "running_side_effect", message: "Transient lock" }),
    // Subsequent genuine recovery executes model request and completes
    makeEvent(SessionEventType.ModelRequest, {
      attemptId: "att_recovery",
      requestId: "req_recovery",
      messages: [
        { role: "tool", toolCallId: "call_1", content: '{"success":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "Recovery model request completed." }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.reconciliationState, "completed", "Subsequent completed recovery supersedes historical blocked error");
  assert.equal(facts.awaitingToolResultReconciliation, undefined);
});

test("R10-B: Episode mismatch rejects stale receipt from previous attempt", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_1", attemptId: "episode_2", result: { success: true } }),
    makeEvent(SessionEventType.StreamRecoveryAnchorCreated, { kind: "tool_result", anchorId: "anchor_1" }),
    // Stale model request from episode_1
    makeEvent(SessionEventType.ModelRequest, {
      attemptId: "episode_1",
      requestId: "req_stale",
      messages: [
        { role: "tool", toolCallId: "call_1", content: '{"success":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "Old episode complete" }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.reconciliationState, "pending", "Stale receipt from older episode must be rejected");
  assert.equal(facts.awaitingToolResultReconciliation, true);
});

test("mergeCommitFacts carries reconciliationState faithfully into attribution", () => {
  const baseAttribution = {
    providerId: "anthropic",
    modelId: "claude-3-7-sonnet",
  };
  const facts = {
    commitProvenance: "TOOL_RESULT_COMMITTED" as const,
    durableRecoveryAnchorId: "anchor_xyz",
    awaitingToolResultReconciliation: false,
    reconciliationState: "completed" as const,
  };

  const merged = mergeCommitFacts(baseAttribution, facts);
  assert.equal(merged.reconciliationState, "completed");
  assert.equal(merged.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(merged.durableRecoveryAnchorId, "anchor_xyz");
});

test("No output or partial text produces reconciliationState: none", () => {
  const textEvents: SessionEvent[] = [
    makeEvent(SessionEventType.ModelStreaming, { kind: "text_delta", text: "Hello" }),
  ];
  const facts = turnCommitFacts(textEvents);
  assert.equal(facts.commitProvenance, "PARTIAL_TEXT");
  assert.equal(facts.reconciliationState, "none");
});

// -------------------------------------------------------------
// SECTION 2 P0 RED/GREEN CONTROLS: A, B, C, D, E
// -------------------------------------------------------------

test("Control A: Tool result committed, ModelRequest consumes result, first ModelStreaming delta emitted, transport breaks -> NOT completed", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_a" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_a", result: { ok: true } }),
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_a",
      messages: [
        { role: "tool", toolCallId: "call_a", content: '{"ok":true}' },
      ],
    }),
    // First streaming delta arrives
    makeEvent(SessionEventType.ModelStreaming, { kind: "text_delta", text: "Processing tool..." }),
    // Transport breaks before ModelComplete or TurnComplete
  ];

  const facts = turnCommitFacts(events);
  assert.notEqual(facts.reconciliationState, "completed", "Streaming delta must NOT report completed settlement");
  assert.equal(facts.reconciliationState, "pending");
  assert.equal(facts.awaitingToolResultReconciliation, true);
});

test("Control B: Request A consumes tool result then fails; unrelated Request B emits ModelComplete -> must NOT settle A", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_b" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_b", result: { ok: true } }),
    // Request A consumes tool result, but transport fails without ModelComplete
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_A",
      messages: [
        { role: "tool", toolCallId: "call_b", content: '{"ok":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelStreaming, { kind: "text_delta", text: "thinking..." }),
    // New unrelated Request B started (e.g. fresh query that does NOT consume call_b)
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_B",
      messages: [
        { role: "user", content: "new unrelated message" },
      ],
    }),
    // Request B completes
    makeEvent(SessionEventType.ModelComplete, { content: "Unrelated response done", requestId: "req_B" }),
  ];

  const facts = turnCommitFacts(events);
  assert.notEqual(facts.reconciliationState, "completed", "Request B completion must NOT settle Request A tool result");
  assert.equal(facts.reconciliationState, "pending");
  assert.equal(facts.awaitingToolResultReconciliation, true);
});

test("Control C: Tool result has attemptId, later request has missing attempt identity -> do NOT silently infer equivalence", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_c" }),
    makeEvent(SessionEventType.ToolCallResult, {
      toolCallId: "call_c",
      attemptId: "episode_attempt_99",
      result: { ok: true },
    }),
    // Model request is missing attemptId
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_no_attempt",
      messages: [
        { role: "tool", toolCallId: "call_c", content: '{"ok":true}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "done" }),
  ];

  const facts = turnCommitFacts(events);
  assert.notEqual(facts.reconciliationState, "completed", "Missing attemptId must NOT infer equivalence to tool with attemptId");
  assert.equal(facts.reconciliationState, "pending");
});

test("Control D: Two committed tools, only one settled -> queue remains blocked (reconciliationState: pending)", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_d1" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_d1", result: { data: 1 } }),
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_d2" }),
    makeEvent(SessionEventType.ToolCallResult, { toolCallId: "call_d2", result: { data: 2 } }),
    // Request consumes only d1
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_d",
      messages: [
        { role: "tool", toolCallId: "call_d1", content: '{"data":1}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, { content: "consumed d1 only" }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.reconciliationState, "pending", "Partial settlement must keep reconciliation pending");
  assert.equal(facts.awaitingToolResultReconciliation, true, "Unsettled tool must keep awaiting reconciliation true");
});

test("Control E: Genuine matching durable settlement receipt arrives -> reconciliation completed", () => {
  const events: SessionEvent[] = [
    makeEvent(SessionEventType.ToolCallStarted, { toolCallId: "call_e" }),
    makeEvent(SessionEventType.ToolCallResult, {
      toolCallId: "call_e",
      attemptId: "attempt_e_1",
      result: { file: "artifact.txt" },
    }),
    makeEvent(SessionEventType.ModelRequest, {
      requestId: "req_e_settle",
      attemptId: "attempt_e_1",
      settledToolCallIds: ["call_e"],
      messages: [
        { role: "tool", toolCallId: "call_e", content: '{"file":"artifact.txt"}' },
      ],
    }),
    makeEvent(SessionEventType.ModelComplete, {
      requestId: "req_e_settle",
      attemptId: "attempt_e_1",
      content: "Settlement acknowledged",
      settlementReceipt: {
        toolCallIds: ["call_e"],
        requestId: "req_e_settle",
        attemptId: "attempt_e_1",
        completedAt: 1700000000000,
      },
    }),
  ];

  const facts = turnCommitFacts(events);
  assert.equal(facts.reconciliationState, "completed", "Matching durable settlement receipt must complete reconciliation");
  assert.equal(facts.awaitingToolResultReconciliation, undefined);
});

