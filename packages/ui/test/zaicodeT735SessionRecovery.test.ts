import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isSessionNotFoundSubscriptionFault } from "../src/v4/subscriptionDiagnostics.js";
import { resolveConversationSubscriptionSurface } from "../src/v4/SessionSubscriptionErrorPanel.js";
import {
  mayRetireSession,
  sessionExistenceProofFromFault,
} from "../src/zaicode/zaicodeSessionExistenceProof.js";

const SCREENSHOT_FAULT =
  "Session is not active and not persisted: sess_41a8e19d-4d24-4aba-bfc2-5f4c30b532a3 (fault.subscribe.sessionNotFound)";

test("T-735: the missing-session fault is recognised from the code and the operator-facing text", () => {
  assert.equal(isSessionNotFoundSubscriptionFault(SCREENSHOT_FAULT), true);
  assert.equal(isSessionNotFoundSubscriptionFault("fault.subscribe.sessionNotFound"), true);
  assert.equal(isSessionNotFoundSubscriptionFault("fault.subscribe.resumeFailed"), false);
  assert.equal(isSessionNotFoundSubscriptionFault("transport closed"), false);
  assert.equal(isSessionNotFoundSubscriptionFault(null), false);
  assert.equal(isSessionNotFoundSubscriptionFault(undefined), false);
});

test("T-735: a subscription fault still never retires the session record", () => {
  assert.equal(sessionExistenceProofFromFault(SCREENSHOT_FAULT), "UNKNOWN");
  assert.equal(mayRetireSession(sessionExistenceProofFromFault(SCREENSHOT_FAULT)), false);
});

test("T-735: last-good history still stays on screen behind the fault banner", () => {
  assert.equal(
    resolveConversationSubscriptionSurface({ status: "error", snapshot: null }),
    "fault-panel",
  );
  assert.equal(
    resolveConversationSubscriptionSurface({
      status: "error",
      snapshot: { rows: { window: [] } },
      projectionVerified: true,
    }),
    "fault-banner",
  );
});

test("T-748 supersedes T-735: confirmed absence opens ONE fresh chat and never retires the record", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");

  // The operator policy changed in MODE2-37 §3: a confirmed-missing ordinary
  // session must not leave a dead-end panel. It opens one fresh chat in the same
  // project, guarded by a durable claim, while the original record survives.
  assert.ok(
    source.includes("resolveZaicodeSessionFallbackNavigation"),
    "the automatic fresh-chat fallback claims the incident durably (T-752 entry point)",
  );
  assert.ok(
    source.includes("autoFreshChatEligible"),
    "confirmed absence is the only fault that drives navigation",
  );
  assert.ok(
    !source.includes("markSessionRetired") && !source.includes("retireSessions("),
    "the fallback never retires or deletes the original session record",
  );
  assert.ok(
    source.includes("isSessionRetired(effectiveSessionId)"),
    "genuine retirement stays separate",
  );
  assert.ok(
    source.includes("onStartFreshSession={onSessionDeleted}"),
    "the non-missing panel keeps its explicit fresh-session action",
  );
});

test("T-735: the sessionNotFound panel exposes diagnostics, not a dead end", () => {
  const source = readFileSync(
    join(import.meta.dirname, "../src/v4/SessionSubscriptionErrorPanel.tsx"),
    "utf8",
  );

  assert.ok(
    !source.includes('if (variant === "panel" && isSessionNotFoundSubscriptionFault(error))'),
    "the dead-end branch that hid report actions is removed",
  );
  assert.ok(
    source.includes("v4-session-not-found-hint"),
    "the panel names the missing record truthfully",
  );
  assert.ok(
    source.includes('id: "chat.error.copyDiagnostics"'),
    "copy diagnostics stays available",
  );
  assert.ok(
    source.includes('id: "chat.error.feedbackWithLogs"'),
    "report with logs stays available",
  );
  assert.ok(source.includes("TID_V4_RETRY_SUBSCRIBE"), "Reconnect stays available");
  assert.ok(
    source.includes("v4-session-not-found-start-fresh"),
    "a fresh session is offered explicitly and last",
  );
});
