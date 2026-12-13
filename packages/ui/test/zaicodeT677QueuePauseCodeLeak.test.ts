import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { classifyQueuePause } from "../src/zaicode/zaicodeQueueAutoResume.js";

test("T-677: the paused-queue sentence no longer leaks the raw reason code", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/v4/ConversationQueuePauseBanner.tsx"), "utf8");

  // The operator sentence is one localized message; the code used to be appended as
  // " (operator_stopped)" / " (guard.queueItemReserved)" and read like leftover debug.
  assert.ok(!source.includes("` (${queue.pauseReasonCode})`"), "raw code is not rendered in the sentence");
  // Support keeps the identity: data attribute for tests/telemetry and a tooltip for humans.
  assert.ok(source.includes('"data-pause-reason-code": queue.pauseReasonCode'), "data attribute kept");
  assert.ok(source.includes("title: queue.pauseReasonCode ?? undefined"), "tooltip carries the raw code");
});

test("T-677: pause classes still drive the resume policy after the copy fix", () => {
  // A stop is permanent: the operator decides when to continue.
  assert.equal(classifyQueuePause({ pauseReason: "stopped", pauseReasonCode: "operator_stopped" }), "permanent");
  // A reservation race is transient: auto-resume may settle it once the ACK lands.
  assert.equal(classifyQueuePause({ pauseReasonCode: "guard.queueItemReserved" }), "transient");
  // A failed response stays retryable without inventing operator intent.
  assert.equal(classifyQueuePause({ pauseReason: "error" }), "transient");
  assert.equal(classifyQueuePause({ pauseReason: "error", pauseOrigin: "system" }), "transient");
});
