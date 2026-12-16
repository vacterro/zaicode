import assert from "node:assert/strict";
import test from "node:test";
import {
  ZaicodeTokenRateTracker,
  feedZaicodeTokenRate,
  formatZaicodeTokenRate,
  zaicodeTokenRate,
} from "../src/zaicode/zaicodeTokenRate.js";

test("the provider's count over the stream window is the exact rate (prompt processing excluded)", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  // 3 s of prompt processing before the first token: not generation speed.
  t.chunk("s", "text", 40, 3_000);
  t.chunk("s", "text", 400, 4_500);
  const reading = t.usage("s", { requestId: "r1", outputTokens: 100 }, 5_000);
  assert.ok(reading);
  assert.equal(reading.estimated, false);
  assert.equal(reading.durationMs, 2_000);
  assert.equal(reading.tokensPerSecond, 50);
  assert.deepEqual(t.read("s", 9_000), reading, "kept after the request");
  assert.equal(formatZaicodeTokenRate(reading), "50 tok/s");
});

test("while streaming the rate is an estimate, calibrated by the last counted request", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  t.chunk("s", "text", 10, 0);
  assert.equal(t.read("s", 500), null, "under a second: nothing to show yet");
  t.chunk("s", "text", 390, 2_000);
  const live = t.read("s", 2_000);
  assert.ok(live);
  assert.equal(live.estimated, true);
  assert.equal(live.tokensPerSecond, 50, "400 chars / 4 chars per token / 2 s");
  assert.ok(formatZaicodeTokenRate(live).startsWith("~"));
  // The provider counts 200 tokens for those 400 chars: 2 chars per token from now on.
  t.usage("s", { requestId: "r1", outputTokens: 200 }, 2_000);
  t.requestStarted("s", "r2");
  t.chunk("s", "text", 100, 10_000);
  t.chunk("s", "text", 100, 11_000);
  const next = t.read("s", 11_000);
  assert.ok(next?.estimated);
  assert.equal(next.tokensPerSecond, 100, "200 chars / 2 chars per token / 1 s");
});

test("hidden reasoning is not counted as tokens of the visible window", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  t.chunk("s", "text", 100, 10_000);
  const reading = t.usage("s", { requestId: "r1", outputTokens: 1_100, reasoningTokens: 1_000 }, 12_000);
  assert.equal(reading?.tokensPerSecond, 50, "100 answer tokens in 2 s, not 1100");
});

test("streamed reasoning counts: its tokens were generated inside the window", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  t.chunk("s", "thought", 200, 0);
  t.chunk("s", "text", 200, 3_000);
  const reading = t.usage("s", { requestId: "r1", outputTokens: 400, reasoningTokens: 300 }, 4_000);
  assert.equal(reading?.tokensPerSecond, 100);
});

test("nothing streamed, a report of another request, or a too-short window gives no reading", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  assert.equal(t.usage("s", { requestId: "r1", outputTokens: 50 }, 1_000), null, "tool call only: no window");
  t.chunk("s", "text", 10, 2_000);
  assert.equal(t.usage("s", { requestId: "other", outputTokens: 50 }, 3_000), null);
  assert.equal(t.usage("s", { requestId: "r1", outputTokens: 50 }, 2_100), null, "100 ms is noise");
  assert.equal(t.read("unknown", 0), null);
});

test("a new request keeps the last exact reading until its own estimate exists", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  t.chunk("s", "text", 40, 0);
  const first = t.usage("s", { requestId: "r1", outputTokens: 30 }, 1_000);
  t.requestStarted("s", "r2");
  assert.deepEqual(t.read("s", 5_000), first);
  t.requestStarted("s", "r2");
  t.chunk("s", "text", 40, 6_000);
  assert.deepEqual(t.read("s", 6_500), first, "half a second of r2: still r1's reading");
});

test("a turn the provider never counted leaves its estimate over the stream itself", () => {
  const t = new ZaicodeTokenRateTracker();
  t.requestStarted("s", "r1");
  t.chunk("s", "text", 200, 0);
  t.chunk("s", "text", 200, 2_000);
  t.turnEnded("s");
  const reading = t.read("s", 60_000);
  assert.ok(reading?.estimated);
  assert.equal(reading.durationMs, 2_000, "idle time after the stream is not counted");
  assert.equal(reading.tokensPerSecond, 50);
});

test("sessions are measured apart; tool and subagent output is not the model's", () => {
  const sid = `feed-${Date.now()}`;
  const base = { sessionId: sid, turnId: "t", at: "2026-12-16T00:00:00.000Z" };
  const fact = (f: Record<string, unknown>) => ({ ...base, eventId: `e${Math.random()}`, ...f }) as never;
  feedZaicodeTokenRate(
    fact({
      kind: "model.request.status",
      requestId: "r1",
      status: "model_request_started",
      providerId: "p",
      modelId: "m",
      transport: "http",
      attempt: 1,
      maxAttempts: 1,
    }),
    0,
  );
  feedZaicodeTokenRate(fact({ kind: "stream.chunk", channel: "text", chunkLength: 400, firstChunk: true }), 1_000);
  feedZaicodeTokenRate(
    fact({ kind: "stream.chunk", channel: "text", chunkLength: 9_999, firstChunk: false, parentToolCallId: "tool" }),
    2_000,
  );
  feedZaicodeTokenRate(
    fact({
      kind: "usage.delta",
      requestId: "r1",
      inputTokens: 10,
      outputTokens: 100,
      totalTokens: 110,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }),
    3_000,
  );
  const reading = zaicodeTokenRate.tracker.read(sid, 4_000);
  assert.equal(reading?.tokensPerSecond, 50, "100 tokens over 2 s");
  assert.equal(zaicodeTokenRate.tracker.read(`${sid}-other`, 4_000), null);
  zaicodeTokenRate.tracker.forget(sid);
});

test("format: one decimal under 10, whole numbers above", () => {
  const r = (v: number, estimated = false) => ({ tokensPerSecond: v, estimated, tokens: 1, durationMs: 1 });
  assert.equal(formatZaicodeTokenRate(r(7.46)), "7.5 tok/s");
  assert.equal(formatZaicodeTokenRate(r(42.4)), "42 tok/s");
  assert.equal(formatZaicodeTokenRate(r(120.6, true)), "~121 tok/s");
});
