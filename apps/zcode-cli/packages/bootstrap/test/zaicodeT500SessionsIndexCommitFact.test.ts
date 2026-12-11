import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { SessionsIndexProjection } from "../src/zcode-protocol-v4/sessions-index-projection.js";

/**
 * T-500 / SRC-353 P0-C + P0-E: the adapter's commit fact has to reach the headless
 * owner through the summary the pane-free recovery reads.
 *
 * The incident's session was hidden (no pane mounted) when the stream failed after
 * committing output, so the only channel that could carry the fact was
 * `lastFailure`. Without it the headless retry owner saw a plain transient error and
 * replayed the whole turn.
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
    usage: { contextWindow: null, cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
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
      ...over,
    },
  }) as unknown as ConversationSnapshot["control"]["lastError"];

test("P0-C/P0-E: the commit fact rides the summary to the pane-free owner", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = commitError();
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 1);
  const failure = index.getSnapshot().sessions[0]!.lastFailure;
  assert.ok(failure, "the failure is part of the summary");
  assert.equal(failure.streamOutputCommitted, true, "without this the headless owner replays the whole turn");
  assert.equal(failure.retryable, false);
  assert.equal(failure.errorPhase, "stream");
});

test("P0-E: the commit fact alone is a real delta, never conflated away", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = commitError({ streamOutputCommitted: false });
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 1);
  assert.equal(index.getSnapshot().sessions[0]!.lastFailure?.streamOutputCommitted, false);
  // Same error, same `at`, only the commit fact flips: the recovery owner must see it.
  snapshot.control.lastError = commitError({ streamOutputCommitted: true });
  assert.equal(
    index.upsertFromConversation(snapshot, extra).length,
    1,
    "a commit fact that changed is new evidence, not a duplicate",
  );
  assert.equal(index.getSnapshot().sessions[0]!.lastFailure?.streamOutputCommitted, true);
});

test("P0-J: a pre-commit failure carries no commit fact and stays honestly absent", () => {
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
  assert.equal(index.getSnapshot().sessions[0]!.lastFailure?.streamOutputCommitted, undefined);
});
