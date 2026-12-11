import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

function event(type: SessionEventType, seq: number, payload: Record<string, unknown>): SessionEvent {
  return {
    id: `evt-${seq}`,
    sessionId: "s1",
    type,
    timestamp: new Date(1_000 + seq),
    sequenceNumber: seq,
    payload,
  } as SessionEvent;
}

function installUsage(projection: ProductProjection, usedTokens: number): void {
  projection.applyEvent(
    event(SessionEventType.ModelComplete, 1, {
      mainTurn: true,
      usage: {
        inputTokens: usedTokens - 10,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      contextWindow: 200_000,
    }),
  );
}

function rewind(projection: ProductProjection): void {
  projection.applyEvent(
    event(SessionEventType.TurnStarted, 1, {
      turnNumber: 1,
      input: "before rewind",
      messageId: "m1",
    }),
  );
  projection.applyEvent(
    event(SessionEventType.RewindTriggered, 2, {
      rewindId: "rw-1",
      scope: "conversation",
      strategy: "active_chain",
      targetMessageId: "m1",
      createdMessageId: "m2",
      branchGeneration: 1,
      branchCutAfterMessageId: "m1",
    }),
  );
}

test("T-566: confirmed conversation rewind resets context usage but keeps cumulative spend", () => {
  const projection = new ProductProjection("s1", "epoch-1");
  installUsage(projection, 186_000);
  const before = projection.getSnapshot().usage;
  assert.equal(before.contextWindow?.usedTokens, 186_000);
  const cumulativeBefore = structuredClone(before.cumulative);

  rewind(projection);
  const after = projection.getSnapshot().usage;
  assert.equal(after.contextWindow?.usedTokens, 0, "confirmed rewind resynchronises context usage");
  assert.deepEqual(after.cumulative, cumulativeBefore, "historical cumulative spend is preserved");
});

test("T-566: a fresh post-rewind usage seed replaces the stale high-water mark", () => {
  const projection = new ProductProjection("s1", "epoch-1");
  installUsage(projection, 186_000);
  rewind(projection);
  projection.seedUsage({
    contextWindow: {
      usedTokens: 12_000,
      maxTokens: 200_000,
      autoCompactThresholdTokens: null,
    },
  });
  assert.equal(
    projection.getSnapshot().usage.contextWindow?.usedTokens,
    12_000,
    "the new branch's true usage wins after the rewind reset",
  );
});
