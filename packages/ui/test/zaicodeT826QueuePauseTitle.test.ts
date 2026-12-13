import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { MESSAGES } from "../src/i18n/messages.js";
import { zaicodeQueuePauseTitleId } from "../src/v4/queuePauseTitle.js";

// T-826: a held queue says what holds it. "The response failed" stood over a SAIPEN
// question to the operator, and over a provider that was missing from the list.

const title = (
  pauseReasonCode: string | undefined,
  pauseOrigin = "system",
  pauseReason = "error",
) => zaicodeQueuePauseTitleId({ pauseReasonCode, pauseOrigin, pauseReason });

test("a refused continuation is never called a failed response", () => {
  for (const [code, id] of [
    ["guard.recognizedContinueSaipenOperator", "chat.queue.paused.saipenOperator"],
    ["guard.recognizedContinueOperatorAuthorizationRequired", "chat.queue.paused.saipenOperator"],
    ["guard.recognizedContinueSaipenValve", "chat.queue.paused.saipenValve"],
    ["guard.recognizedContinueSaipenNoAdmissibleWork", "chat.queue.paused.saipenNoWork"],
    ["guard.recognizedContinueSaipenTimeout", "chat.queue.paused.saipenUnreachable"],
    ["guard.recognizedContinuePlanMode", "chat.queue.paused.planMode"],
  ] as const) {
    assert.deepEqual(title(code), { titleId: id, specific: true }, code);
  }
  // A code this build does not know still is a refused continuation, and shows itself.
  assert.deepEqual(title("guard.recognizedContinueSomethingNew"), {
    titleId: "chat.queue.paused.continueRefused",
    specific: false,
  });
});

test("a turn without its provider or model says so", () => {
  for (const code of [
    "provider_not_found",
    "provider_not_configured",
    "model_not_found",
    "model_request_auth_missing",
  ])
    assert.deepEqual(
      title(code),
      { titleId: "chat.queue.paused.modelUnavailable", specific: true },
      code,
    );
});

test("everything else keeps its title, and an unknown cause keeps its code on screen", () => {
  assert.deepEqual(title("unknown_error"), { titleId: "chat.queue.paused.error", specific: false });
  assert.deepEqual(title(undefined, "user", "stopped"), {
    titleId: "chat.queue.paused.stopped",
    specific: true,
  });
  assert.deepEqual(title(undefined, "user", "manual"), {
    titleId: "chat.queue.paused.generic",
    specific: true,
  });
  // T-559: a system pause never speaks as if the operator had stopped it.
  assert.deepEqual(title(undefined, "system", "stopped"), {
    titleId: "chat.queue.paused.error",
    specific: false,
  });
});

test("every title exists in the catalog, and the banner is one box with the reason and both ways out", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/v4/queuePauseTitle.ts"), "utf8");
  for (const [, id] of source.matchAll(/"(chat\.queue\.paused\.[A-Za-z]+)"/g))
    assert.ok(MESSAGES["en-US"][id!], id);
  const banner = readFileSync(
    join(import.meta.dirname, "../src/v4/ConversationQueuePauseBanner.tsx"),
    "utf8",
  );
  assert.equal(banner.match(/rounded-xl border/g)?.length, 1, "one box, not one per note");
  assert.match(
    banner,
    /!detail && !specific && queue\.pauseReasonCode/,
    "the raw code only when nothing better is known",
  );
  assert.match(banner, /data-zaicode-queue-pause-detail/);
  assert.match(banner, /onClick=\{onClear\}/);
  assert.match(banner, /onClick=\{onResume\}/);
});
