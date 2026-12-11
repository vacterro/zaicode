import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { SessionsIndexProjection } from "../src/zcode-protocol-v4/sessions-index-projection.js";

/**
 * T-501 / SRC-353 P0-G + P0-H: the finer committed-effect facts have to reach the
 * headless owner through the same pane-free summary T-500 used.
 *
 * T-500 carried the boolean, which proves only that SOMETHING was committed. A hidden
 * session that had committed a TOOL result was therefore indistinguishable from one
 * that had committed text, and the anchor/reconcile branches of `decideReplaySafety`
 * stayed unreachable in production.
 */

const base = (): ConversationSnapshot =>
  ({
    protocolVersion: 1,
    sessionId: "session-hidden",
    logEpoch: "epoch",
    seq: 1,
    revision: 1,
    control: {
      phase: "error",
      sessionEnded: false,
      canStop: false,
      stopState: "idle",
      stopTargetKind: "unknown",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: {},
    inputRouting: { mode: "enqueue" },
    meta: { title: "Hidden", titleSource: "default" },
    config: {},
    modelTransition: null,
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    rows: { window: [], totalCount: 0, firstRowId: null },
  }) as unknown as ConversationSnapshot;

const extra = { lastActivityAt: 100, createdAt: 1 };

const commitError = (over: Record<string, unknown> = {}) =>
  ({
    code: "stream_transport_error",
    message: "Upstream stream failed after output commit",
    recoverable: true,
    at: 77,
    source: "provider",
    attribution: {
      reason: "stream_transport_error",
      errorPhase: "stream",
      transport: "sse",
      retryable: false,
      streamOutputCommitted: true,
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor-1",
      ...over,
    },
  }) as unknown as ConversationSnapshot["control"]["lastError"];

test("P0-G/P0-H: the provenance and the anchor ride the summary to the pane-free owner", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = commitError();
  index.upsertFromConversation(snapshot, extra);
  const failure = index.getSnapshot().sessions[0]!.lastFailure;
  assert.ok(failure, "the failure is part of the summary");
  assert.equal(failure.commitProvenance, "TOOL_RESULT_COMMITTED");
  assert.equal(failure.durableRecoveryAnchorId, "anchor-1");
});

test("P0-G: an unreconciled committed tool result rides the summary too", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = commitError({ awaitingToolResultReconciliation: true });
  index.upsertFromConversation(snapshot, extra);
  assert.equal(
    index.getSnapshot().sessions[0]!.lastFailure?.awaitingToolResultReconciliation,
    true,
  );
});

test("P0-G: the reconciliation fact alone is a real delta, never conflated away", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = commitError();
  index.upsertFromConversation(snapshot, extra);
  assert.equal(
    index.getSnapshot().sessions[0]!.lastFailure?.awaitingToolResultReconciliation,
    undefined,
  );
  snapshot.control.lastError = commitError({ awaitingToolResultReconciliation: true });
  assert.equal(
    index.upsertFromConversation(snapshot, extra).length,
    1,
    "a newly unacknowledged tool result is new evidence, not a duplicate",
  );
  assert.equal(
    index.getSnapshot().sessions[0]!.lastFailure?.awaitingToolResultReconciliation,
    true,
  );
});

test("P0-J: a pre-commit failure carries none of the finer facts and stays honestly absent", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = {
    code: "network_error",
    message: "socket hang up",
    recoverable: true,
    at: 5,
    source: "provider",
    attribution: { reason: "network_error", retryable: true },
  } as unknown as ConversationSnapshot["control"]["lastError"];
  index.upsertFromConversation(snapshot, extra);
  const failure = index.getSnapshot().sessions[0]!.lastFailure;
  assert.equal(failure?.commitProvenance, undefined);
  assert.equal(failure?.durableRecoveryAnchorId, undefined);
  assert.equal(failure?.awaitingToolResultReconciliation, undefined);
});
