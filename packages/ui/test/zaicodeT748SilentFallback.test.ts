import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Window } from "happy-dom";

const happy = new Window({ url: "http://localhost/" });
Object.defineProperty(globalThis, "window", { value: happy, configurable: true });
Object.defineProperty(globalThis, "document", { value: happy.document, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: happy.localStorage, configurable: true });

const { claimZaicodeSessionFreshChat, clearAllZaicodeSessionFreshChatClaims, readZaicodeSessionFreshChatClaims } =
  await import("../src/zaicode/zaicodeSessionFreshChatFallback.js");
const {
  isSessionNotFoundSubscriptionFault,
  isSessionStorageUnavailableSubscriptionFault,
  classifySubscriptionFault,
} = await import("../src/v4/subscriptionDiagnostics.js");
const { sessionExistenceProofFromFault, mayRetireSession } = await import(
  "../src/zaicode/zaicodeSessionExistenceProof.js"
);

test("T-748 S02/S06: one confirmed-missing incident opens at most one replacement chat", () => {
  clearAllZaicodeSessionFreshChatClaims();
  const first = claimZaicodeSessionFreshChat({
    sessionId: "sess_t748_missing",
    workspacePath: "V:/Houdini",
    observedUpdatedAt: 1_700_000_000_000,
    now: 1_700_000_100_000,
  });
  assert.equal(first.claimed, true, "the first incident opens one fresh chat");

  // Remount / reconnect / restart: the durable claim answers again.
  const second = claimZaicodeSessionFreshChat({
    sessionId: "sess_t748_missing",
    workspacePath: "V:/Houdini",
    observedUpdatedAt: 1_700_000_000_000,
    now: 1_700_000_200_000,
  });
  assert.equal(second.claimed, false, "a remount must not open a second chat");
  assert.equal(second.prior?.replacedAt, 1_700_000_100_000);
  assert.equal(second.prior?.workspacePath, "V:/Houdini", "the original->replacement fact is persisted");
  assert.equal(second.prior?.reason, "confirmed_missing");
});

test("T-748 S07: a verified recovery watermark makes a later loss a new incident", () => {
  clearAllZaicodeSessionFreshChatClaims();
  const sid = "sess_t748_recovered";
  assert.equal(
    claimZaicodeSessionFreshChat({ sessionId: sid, workspacePath: "V:/A", observedUpdatedAt: 10, now: 1 })
      .claimed,
    true,
  );
  assert.equal(
    claimZaicodeSessionFreshChat({ sessionId: sid, workspacePath: "V:/A", observedUpdatedAt: 10, now: 2 })
      .claimed,
    false,
    "same incident version stays claimed",
  );
  assert.equal(
    claimZaicodeSessionFreshChat({ sessionId: sid, workspacePath: "V:/A", observedUpdatedAt: 20, now: 3 })
      .claimed,
    true,
    "a recovered, then lost again session is a new incident",
  );
  assert.equal(Object.keys(readZaicodeSessionFreshChatClaims()).length, 2);
});

test("T-748: only the Host's proven-absence code may drive the silent fallback", () => {
  const absent = "Session is not active and not persisted: sess_x (fault.subscribe.sessionNotFound)";
  const temporary = "Session storage could not be inspected (STORAGE_UNAVAILABLE): sess_x "
    + "(fault.subscribe.sessionStorageUnavailable)";

  assert.equal(isSessionNotFoundSubscriptionFault(absent), true);
  assert.equal(isSessionNotFoundSubscriptionFault(temporary), false);
  assert.equal(isSessionStorageUnavailableSubscriptionFault(temporary), true);
  assert.equal(isSessionStorageUnavailableSubscriptionFault(absent), false);

  // T-564 still holds: the Host's answer never authorises retiring the record.
  assert.equal(sessionExistenceProofFromFault(absent), "UNKNOWN");
  assert.equal(mayRetireSession(sessionExistenceProofFromFault(absent)), false);
  assert.equal(
    sessionExistenceProofFromFault(temporary),
    "RECOVERABLE",
    "a temporary storage condition keeps the identity retryable",
  );
});

test("T-748 §4: temporary storage faults classify as recovery, not as a dead session", () => {
  const classification = classifySubscriptionFault("fault.subscribe.sessionStorageUnavailable");
  assert.equal(classification.category, "recovery");
  const notFound = classifySubscriptionFault("fault.subscribe.sessionNotFound");
  assert.equal(notFound.category, "runtime");
});

test("T-748 §3/§5: SessionPane opens the fresh chat itself and never renders a dead-end for it", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");
  assert.ok(source.includes("v4-session-auto-fresh-chat"), "a compact status replaces the dead-end panel");
  assert.ok(
    source.includes("if (!claim.claimed)"),
    "the handler stops when this incident already produced a replacement",
  );
  assert.ok(
    source.includes("subscriptionBodySurface"),
    "temporary storage faults keep the nonblocking banner surface",
  );
});

test("T-748 §9/§12: the core accepts deferred guide intent and the UI coalesces identical refusals", () => {
  const pane = readFileSync(join(import.meta.dirname, "../src/v4/SessionPane.tsx"), "utf8");
  assert.ok(pane.includes("duplicate Suuna refusal coalesced"), "identical refusals are coalesced");
  assert.ok(pane.includes("lastGuideRefusalRef"), "the coalescing window is per pane");

  const delivery = readFileSync(
    join(
      import.meta.dirname,
      "../../../apps/zcode-cli/packages/core/src/runtime/methods/queue-delivery.ts",
    ),
    "utf8",
  );
  assert.ok(delivery.includes("guide.turnNotSteerable"), "a non-steerable turn defers instead of refusing");
  assert.ok(delivery.includes("guide.permissionPending"), "a pending access decision defers instead of refusing");
  assert.ok(
    delivery.includes("queued for the next turn") || delivery.includes("stays queued"),
    "a finished turn keeps the message queued instead of erroring",
  );
});
