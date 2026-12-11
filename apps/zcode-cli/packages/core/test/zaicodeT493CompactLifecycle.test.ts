import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Model, ModelRequest, ModelStreamEvent } from "@zcode/contracts";
import { runCompactSummaryModelRequest } from "../src/runtime/methods/compact-summary-model-request.js";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * T-493 (SAIHANDOFF 2026-11-04, APPEND): bounded compaction lifecycle.
 *
 * The observed stall was a 30 m 39 s turn stuck on "Konteksti tihendamine", with
 * queued work behind it and a manual Continue needed to move again. Three
 * separate unbounded waits produced it: a stream with a per-read idle timeout but
 * no operation deadline, a non-streaming fallback (`generateText`) with no timeout
 * at all, and an outer auto-compact retry that could start each attempt over.
 *
 * These tests drive the real `runCompactSummaryModelRequest` with models that
 * never answer. TEST-01/04 are the core requirement: the operation must end by
 * itself and report a bound, not wait for a transport to cooperate.
 */

const usage = { inputTokens: 1, outputTokens: 1 } as const;

/** A model whose transport hangs forever and ignores the abort signal. */
function hangingModel(): Model {
  return {
    providerId: "new-provider",
    modelId: "SAIFREN",
    properties: {} as Model["properties"],
    optionSpecs: {} as Model["optionSpecs"],
    options: {},
    bind() {
      return this;
    },
    generateText: () => new Promise(() => {}),
    streamText: (): AsyncIterable<ModelStreamEvent> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
      }),
    }),
  } as unknown as Model;
}

/** A model whose stream fails immediately, then whose fallback hangs. */
function streamFailsThenHangsModel(): Model {
  return {
    ...hangingModel(),
    streamText: (): AsyncIterable<ModelStreamEvent> => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error("socket closed before any response")),
      }),
    }),
  } as unknown as Model;
}

const request = {
  messages: [{ role: "user", content: "summarize" }] as ModelRequest["messages"],
  traceContext: { traceId: "trace" } as never,
} as never;

test("TEST-01: a provider request that never answers fails bounded, with a truthful terminal state", async () => {
  const started = Date.now();
  await assert.rejects(
    runCompactSummaryModelRequest({ model: hangingModel(), request: { ...(request as object), overallDeadlineMs: 60 } as never }),
    (error: unknown) => {
      const record = error as { retryable?: boolean; context?: Record<string, unknown> };
      assert.equal(record.retryable, false, "the outer auto-compact budget must not start another identical wait");
      assert.equal(record.context?.compactSummaryDeadlineExceeded, true);
      return true;
    },
  );
  assert.ok(Date.now() - started < 5_000, "the test's own bound: the call returned instead of hanging");
});

test("TEST-04: the non-streaming fallback is inside the same budget -- a second hang is still bounded", async () => {
  const started = Date.now();
  await assert.rejects(
    runCompactSummaryModelRequest({
      model: streamFailsThenHangsModel(),
      request: { ...(request as object), overallDeadlineMs: 80 } as never,
    }),
    (error: unknown) => {
      const record = error as { retryable?: boolean; context?: Record<string, unknown> };
      assert.equal(record.retryable, false);
      assert.equal(record.context?.compactSummaryDeadlineExceeded, true);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5_000, `the call returned instead of hanging in generateText (took ${elapsed}ms)`);
});

test("TEST-05: the summary request is offered an EMPTY tool surface, and the caller is the one that guarantees it", async () => {
  const source = readFileSync(join(here, "..", "src", "runtime", "methods", "compact-active.ts"), "utf8");
  // The compaction prompt rejects any tool call as non-retryable, so exposing a
  // tool makes a healthy compaction fail deterministically. The caller must pass
  // an empty list; the empty list is then what the transport receives.
  assert.match(source, /const compactTools: never\[\] = \[\]/, "compaction supplies no tools");
  assert.match(source, /tools: compactTools/, "and passes exactly that list to the request");

  let seenTools: unknown = "unset";
  const model = {
    ...hangingModel(),
    streamText: (given: ModelRequest): AsyncIterable<ModelStreamEvent> => {
      seenTools = (given as { tools?: unknown }).tools;
      return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
    },
  } as unknown as Model;
  await assert.rejects(
    runCompactSummaryModelRequest({
      model,
      request: { ...(request as object), tools: [], overallDeadlineMs: 40 } as never,
    }),
  );
  assert.deepEqual(seenTools, [], "what the caller sent is what goes out");
});

test("an explicit overallDeadlineMs=0 disables the bound (the escape hatch stays honest)", async () => {
  // 0 means "no overall deadline": the call must then behave exactly as before,
  // which for a hanging transport is a hang -- so the test races it and proves
  // only that it did NOT resolve/fail within the window.
  const outcome = await Promise.race([
    runCompactSummaryModelRequest({ model: hangingModel(), request: { ...(request as object), overallDeadlineMs: 0 } as never }).then(
      () => "resolved",
      () => "rejected",
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("still-waiting"), 120)),
  ]);
  assert.equal(outcome, "still-waiting", "0 disables the deadline; the default is what bounds production");
});

test("a stream that finishes cleanly is returned as-is and is never marked as a deadline failure", async () => {
  const model = {
    ...hangingModel(),
    streamText: (): AsyncIterable<ModelStreamEvent> => {
      const events: ModelStreamEvent[] = [
        { type: "text_start", id: "b1" },
        { type: "text_delta", id: "b1", text: "summary text" },
        { type: "text_end", id: "b1" },
        { type: "finish", finishReason: "stop", usage },
      ];
      let index = 0;
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve(index < events.length ? { done: false as const, value: events[index++]! } : { done: true as const, value: undefined }),
        }),
      };
    },
  } as unknown as Model;
  const result = await runCompactSummaryModelRequest({
    model,
    request: { ...(request as object), overallDeadlineMs: 2_000 } as never,
  });
  assert.equal(result.text, "summary text");
  assert.equal(result.finishReason, "stop");
});
