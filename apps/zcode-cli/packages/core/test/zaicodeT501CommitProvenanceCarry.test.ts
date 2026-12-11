import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@zcode/contracts";
import { decideReplaySafety } from "@zcode/shared";
import {
  mergeCommitFacts,
  projectExecutionErrorPayload,
} from "../src/errors/error-payload.js";
import { turnCommitFacts } from "../src/runtime/helpers/turn-commit-facts.js";

/**
 * T-501 (SRC-353:R008 remainder, P0-G/P0-H): a turn that committed a tool result was
 * reported to the retry gate as `UNKNOWN_SIDE_EFFECT`, so
 * `decideReplaySafety`'s RECONCILE_COMMITTED_TOOL_RESULT and RESUME_FROM_DURABLE_ANCHOR
 * branches were reachable only from tests. These cases walk the real chain: the turn's
 * own events -> the committed-effect facts -> the attribution a live failure carries ->
 * the decision. The red control at the bottom is the boolean-only carrier the defect
 * shipped, which must NOT reach either branch.
 */

/** Minimal event shape: only the fields the fold reads are meaningful. */
function event(type: string, payload: unknown): any {
  return { type, payload, seq: 0, timestamp: new Date(0), traceId: "t" };
}

const streaming = (kind: string) =>
  event(SessionEventType.ModelStreaming, { delta: "x", done: false, kind });

const modelRequest = (messages?: any[]) =>
  event(SessionEventType.ModelRequest, {
    modelId: "m",
    prompt: [],
    ...(messages ? { messages } : {}),
  });

const toolResult = (toolCallId: string) =>
  event(SessionEventType.ToolCallResult, {
    toolCallId,
    duration: 1,
    result: { content: [{ type: "text", text: "ok" }] },
  });

const ledgerCommitted = (toolCallId: string, recoveryAnchorId?: string) =>
  event(SessionEventType.StreamingToolLedgerUpdated, {
    attemptId: "attempt",
    assistantMessageId: "assistant",
    toolCallId,
    toolName: "Edit",
    status: "tool_result_committed",
    executionTiming: "during_stream",
    ...(recoveryAnchorId ? { recoveryAnchorId } : {}),
  });

const ledgerStarted = (toolCallId: string) =>
  event(SessionEventType.StreamingToolLedgerUpdated, {
    attemptId: "attempt",
    assistantMessageId: "assistant",
    toolCallId,
    toolName: "Edit",
    status: "tool_started",
    executionTiming: "during_stream",
  });

const anchorCreated = (anchorId: string, toolCallId: string, kind = "tool_result") =>
  event(SessionEventType.StreamRecoveryAnchorCreated, {
    anchorId,
    attemptId: "attempt",
    kind,
    toolCallId,
    committedToolCallIds: [toolCallId],
    committedAt: 0,
  });

test("P0-G: a committed tool result whose consumer never arrived is derived as TOOL_RESULT_COMMITTED + unreconciled", () => {
  const facts = turnCommitFacts([
    modelRequest(),
    streaming("tool_call"),
    ledgerCommitted("call-1", "anchor-1"),
    toolResult("call-1"),
    // The failing request never got a ModelRequest event of its own: nothing consumed
    // the committed result, so it is unreconciled rather than merely committed.
  ]);
  assert.deepEqual(facts, {
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor-1",
    awaitingToolResultReconciliation: true,
    reconciliationState: "pending",
  });
});

test("P0-G: a committed result a LATER model request consumed is committed but acknowledged", () => {
  const facts = turnCommitFacts([
    modelRequest(),
    toolResult("call-1"),
    ledgerCommitted("call-1"),
    event(SessionEventType.ModelRequest, {
      attemptId: "attempt",
      messages: [{ role: "tool", toolCallId: "call-1", content: "ok" }],
    }),
    streaming("text_delta"),
    event(SessionEventType.ModelComplete, { content: "ok" }),
  ]);
  assert.equal(facts.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(facts.reconciliationState, "completed");
  assert.notEqual(
    facts.awaitingToolResultReconciliation,
    true,
    "the result was fed back to the model, so no reconciliation is owed",
  );
});

test("P0-G: a tool that only started proves execution, never a result, and offers no anchor", () => {
  const facts = turnCommitFacts([modelRequest(), streaming("tool_call"), ledgerStarted("call-1")]);
  assert.equal(facts.commitProvenance, "TOOL_EXECUTION_COMMITTED");
  assert.equal(facts.durableRecoveryAnchorId, undefined);
  assert.notEqual(facts.awaitingToolResultReconciliation, true);
});

test("P0-G: an error/cancelled anchor is discarded-tail evidence, not recovery material", () => {
  const facts = turnCommitFacts([
    modelRequest(),
    anchorCreated("anchor-err", "call-1", "tool_error"),
    streaming("tool_call"),
  ]);
  assert.equal(facts.commitProvenance, "COMPLETE_TOOL_CALL_NOT_EXECUTED");
  assert.equal(facts.durableRecoveryAnchorId, undefined);
});

test("P0-H: a flight of streamed text then a committed tool keeps the more consequential fact, not the last one", () => {
  const facts = turnCommitFacts([
    modelRequest([{ role: "tool", toolCallId: "call-1", content: "ok" }]),
    streaming("reasoning_delta"),
    streaming("text_delta"),
    streaming("tool_input_delta"),
    streaming("text_delta"),
  ]);
  assert.equal(
    facts.commitProvenance,
    "PARTIAL_TOOL_CALL",
    "the trailing text delta must not downgrade the turn to PARTIAL_TEXT",
  );
});

test("P0-H: a turn that committed nothing yields no facts at all, so the caller's existing answer stands", () => {
  assert.deepEqual(turnCommitFacts([modelRequest(), streaming("text_start")]), {});
  assert.deepEqual(turnCommitFacts([]), {});
});

test("P0-G: the derived facts survive projection into the error attribution a live failure carries", () => {
  const facts = turnCommitFacts([modelRequest(), toolResult("call-1"), ledgerCommitted("call-1", "anchor-1")]);
  const projected = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: { reason: "stream_transport_error", retryable: false, errorPhase: "stream" },
  });
  const attribution = mergeCommitFacts(projected.attribution, facts);

  assert.equal(attribution.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(attribution.durableRecoveryAnchorId, "anchor-1");

  // The anchor is what turns the refusal into a resume: the branch must be reachable
  // from a live-shaped failure, which is exactly what was missing.
  assert.equal(
    decideReplaySafety({
      retryable: attribution.retryable,
      streamPhase: true,
      commitProvenance: attribution.commitProvenance,
      ...(attribution.durableRecoveryAnchorId ? { durableAnchorAvailable: true } : {}),
    }).decision,
    "RESUME_FROM_DURABLE_ANCHOR",
  );
});

test("P0-G: an unreconciled committed tool result reaches RECONCILE_COMMITTED_TOOL_RESULT from a live-shaped failure", () => {
  const facts = turnCommitFacts([modelRequest(), toolResult("call-1"), ledgerCommitted("call-1")]);
  assert.equal(facts.awaitingToolResultReconciliation, true);

  const projected = projectExecutionErrorPayload({
    message: "Turn execution failed",
    context: { reason: "stream_transport_error", retryable: false, errorPhase: "stream" },
  });
  const attribution = mergeCommitFacts(projected.attribution, facts);

  assert.equal(
    decideReplaySafety({
      streamPhase: true,
      commitProvenance: attribution.commitProvenance,
      awaitingToolResultReconciliation: attribution.awaitingToolResultReconciliation,
    }).decision,
    "RECONCILE_COMMITTED_TOOL_RESULT",
  );
});

test("P0-G: the core's finer fact is folded in, never allowed to downgrade the adapter's own", () => {
  const merged = mergeCommitFacts(
    { commitProvenance: "TOOL_RESULT_COMMITTED", retryable: false },
    { commitProvenance: "PARTIAL_TEXT" },
  );
  assert.equal(
    merged.commitProvenance,
    "TOOL_RESULT_COMMITTED",
    "the whole-turn fold may raise the fact, never lower it",
  );
  assert.equal(merged.retryable, false, "existing attribution fields are preserved");
});

test("P0-G RED CONTROL: the boolean-only carrier still cannot reach either branch", () => {
  // This is the defect's own shape: nothing finer than the boolean ever arrived, so
  // the pane had to invent UNKNOWN_SIDE_EFFECT and could only ever refuse.
  const booleanOnly = decideReplaySafety({ streamOutputCommitted: true, streamPhase: true });
  assert.equal(booleanOnly.decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.notEqual(booleanOnly.decision, "RESUME_FROM_DURABLE_ANCHOR");
  assert.notEqual(booleanOnly.decision, "RECONCILE_COMMITTED_TOOL_RESULT");
  assert.equal(
    booleanOnly.decision === "BLOCK_UNKNOWN_OUTCOME",
    false,
    "with no finer fact the safe answer is the plain refusal, not an unbounded-outcome claim",
  );
});
