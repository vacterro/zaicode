import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { SessionsIndexProjection } from "../src/zcode-protocol-v4/sessions-index-projection.js";

/**
 * T-493 (SAIHANDOFF 2026-11-04): the sessions-index summary is the pane-free
 * discovery authority the headless recovery owners read.
 *
 * Handoff 1 (TEST-20): a session whose pane was never opened still has to be
 * discoverable when its queue newly pauses on an error. Handoff 2 (TEST-18):
 * the same is true of a non-retryable request failure, which must reach the
 * background triage with enough evidence to decide. Both facts ride the summary
 * -- and a pause transition may never be eaten by conflation, or the recovery
 * owner would see a queue that looks healthy.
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

test("TEST-20: an error-paused queue reaches the summary with no pane anywhere", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 1);

  // Nothing is mounted for this session; the pause arrives only as a snapshot.
  snapshot.queue = {
    items: [{ queueItemId: "item-head" }, { queueItemId: "item-2" }],
    autoDrain: false,
    pauseReason: "error",
    pauseOrigin: "system",
    pauseReasonCode: "provider_error",
  } as unknown as ConversationSnapshot["queue"];
  const deltas = index.upsertFromConversation(snapshot, extra);
  assert.equal(deltas.length, 1, "a pause the operator can act on is never conflated away");
  const summary = index.getSnapshot().sessions[0]!;
  assert.equal(summary.queuePause?.autoDrain, false);
  assert.equal(summary.queuePause?.itemCount, 2);
  assert.equal(summary.queuePause?.headItemId, "item-head", "the head item names the episode");
  assert.equal(summary.queuePause?.pauseReason, "error");
  assert.equal(summary.queuePause?.pauseReasonCode, "provider_error");
});

test("a healthy queue is not reported, so a later pause is always a real transition", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.queue = { items: [{ queueItemId: "item-head" }], autoDrain: true } as unknown as ConversationSnapshot["queue"];
  index.upsertFromConversation(snapshot, extra);
  assert.equal(index.getSnapshot().sessions[0]!.queuePause, undefined, "draining queues are not a recovery fact");
});

test("TEST-18: the last failure rides the summary with its classifiable evidence", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = {
    code: "invalid_model_request",
    message: "Invalid request. Please check your input and try again.",
    recoverable: true,
    at: 55,
    source: "provider",
    attribution: {
      reason: "invalid_request",
      providerErrorCode: "invalid_request",
      providerErrorMessage: "unsupported parameter: temperature",
      providerId: "new-provider",
      modelId: "SAIFREN",
      statusCode: 400,
      errorPhase: "response",
      exceptionKind: "provider_business",
      retryable: false,
    },
  } as unknown as ConversationSnapshot["control"]["lastError"];
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 1);
  const failure = index.getSnapshot().sessions[0]!.lastFailure;
  assert.ok(failure, "the failure is part of the summary");
  assert.equal(failure.providerErrorCode, "invalid_request");
  assert.equal(failure.providerId, "new-provider");
  assert.equal(failure.modelId, "SAIFREN");
  assert.equal(failure.statusCode, 400);
  assert.equal(failure.retryable, false, "retryability is preserved, not reinterpreted");
  assert.equal(failure.at, 55);
});

test("the derived failure never carries request content, only the provider's own error fields", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = {
    code: "invalid_model_request",
    message: "Invalid request.",
    recoverable: true,
    at: 55,
    source: "provider",
    detail: "PROMPT-BODY-MUST-NOT-LEAK",
    underlyingErrorDetail: "PROMPT-BODY-MUST-NOT-LEAK",
    attribution: { reason: "invalid_request", providerErrorMessage: "x".repeat(4000) },
  } as unknown as ConversationSnapshot["control"]["lastError"];
  index.upsertFromConversation(snapshot, extra);
  const serialized = JSON.stringify(index.getSnapshot().sessions[0]!.lastFailure);
  assert.equal(serialized.includes("PROMPT-BODY-MUST-NOT-LEAK"), false, "no prompt content on the wire");
  assert.ok((index.getSnapshot().sessions[0]!.lastFailure?.providerErrorMessage ?? "").length <= 600);
});

test("an unchanged failure is conflated; a new failure is a real delta", () => {
  const index = new SessionsIndexProjection("workspace", "epoch");
  const snapshot = base();
  snapshot.control.lastError = {
    code: "c",
    message: "m",
    recoverable: true,
    at: 10,
    source: "provider",
    attribution: { reason: "invalid_request" },
  } as unknown as ConversationSnapshot["control"]["lastError"];
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 1);
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 0, "the same failure does not re-broadcast");
  snapshot.control.lastError = { ...snapshot.control.lastError, at: 11 } as ConversationSnapshot["control"]["lastError"];
  assert.equal(index.upsertFromConversation(snapshot, extra).length, 1, "a later failure is new evidence");
});

test("TEST-20 (cold seed): a never-loaded session carries its pause fact into the list", () => {
  // Handoff 1: the process restarted, the operator has opened nothing. The only
  // channel carrying the pause is the store-seeded summary, so the seed has to
  // accept the fact and the snapshot has to keep it.
  const index = new SessionsIndexProjection("workspace", "epoch");
  index.seed({
    sessionId: "sess-cold",
    workspaceId: "workspace",
    title: "Cold",
    titleSource: "default",
    phase: "completedSuccess",
    sessionEnded: true,
    hasBackgroundWork: false,
    lastActivityAt: 100,
    createdAt: 1,
    queuePause: {
      autoDrain: false,
      itemCount: 1,
      headItemId: "item-cold",
      pauseReason: "system_error",
      pauseOrigin: "system",
    },
  } as never);

  const seeded = index.getSnapshot().sessions.find((s) => s.sessionId === "sess-cold")!;
  assert.equal(seeded.queuePause?.autoDrain, false);
  assert.equal(seeded.queuePause?.itemCount, 1, "the seed channel keeps the length, not just the flag");
  assert.equal(seeded.queuePause?.headItemId, "item-cold");
  assert.equal(seeded.queuePause?.pauseOrigin, "system", "attribution survives, so recovery can tell who paused");
});

test("T-826: the summary carries the refusal in the provider's words, as an open pane reads it", () => {
  const words = (attribution: Record<string, unknown>, message: string) => {
    const index = new SessionsIndexProjection("workspace", "epoch");
    const snapshot = base();
    snapshot.control.lastError = {
      code: "invalid_request_error",
      message,
      recoverable: false,
      at: 55,
      source: "provider",
      attribution,
    } as unknown as ConversationSnapshot["control"]["lastError"];
    index.upsertFromConversation(snapshot, extra);
    return index.getSnapshot().sessions[0]!.lastFailure?.providerErrorMessage;
  };
  const refusal = "unsupported request parameter: reasoning_effort is not supported by this model";
  assert.equal(words({ reason: "invalid_request" }, refusal), refusal, "the adapter named no words");
  assert.equal(words({ reason: "invalid_request", providerErrorMessage: refusal.slice(0, 20) }, refusal), refusal);
  assert.equal(words({ reason: "invalid_request", providerErrorMessage: refusal }, "Invalid request."), refusal);
  assert.equal(words({ reason: "network_error" }, "socket hang up"), undefined, "only a refusal needs them");
  assert.equal(words({ reason: "invalid_request" }, "x".repeat(900))?.length, 600);
});
