// T-563 (SRC-402): a subscription answered "this session does not exist" used to end as an
// unclassified fault panel whose only action is a reconnect that can never succeed.
//
// T-563 P0-A (operator handoff): the first fix retired the session on that answer. That was
// over-reach. `fault.subscribe.sessionNotFound` is only this Host's answer, under the identity
// it was asked about: a replaced runtime, a wrong Host, another profile's store, a remote
// workspace mismatch or a not-yet-persisted draft all produce the same code. Retirement is
// persisted in localStorage and refuses later acquisition, so one ambiguous subscribe would
// become a durable loss of access to real history.
//
// Contract kept here:
//   - the code is classified (no more 未分类的订阅故障);
//   - it never retires a session, foreground or prefetch;
//   - the failure stays visible on the store, so the pane keeps its truthful error surface;
//   - a later successful subscribe for the same session is still allowed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionDataLayer, isSessionGoneSubscriptionError } from "../src/v4/sessionDataLayer.js";
import { classifySubscriptionFault } from "../src/v4/subscriptionDiagnostics.js";
import { isSessionRetired } from "../src/zaicode/zaicodeCleanupFence.js";
import type { ConversationTransport } from "@zcode/shared";

const SESSION_NOT_FOUND =
  "Session is not active and not persisted: sess_dca0a253-abb8-483e-9953-f14560189fda " +
  "(fault.subscribe.sessionNotFound)";

function createFailingTransport(error: Error): ConversationTransport {
  return {
    subscribe: async () => {
      throw error;
    },
    activate: () => {},
    resync: async () => ({}) as never,
    unsubscribe: async () => {},
    sendCommand: async () => ({ commandId: "cmd-1", status: "accepted" }) as never,
    onFrame: () => () => {},
  } as unknown as ConversationTransport;
}

function createWorkingTransport(): ConversationTransport {
  return {
    subscribe: async ({ topic }) =>
      ({ ack: { subscriptionId: `sub-${topic}`, openTiming: {} } }) as never,
    activate: () => {},
    resync: async () => ({}) as never,
    unsubscribe: async () => {},
    sendCommand: async () => ({ commandId: "cmd-1", status: "accepted" }) as never,
    onFrame: () => () => {},
  } as unknown as ConversationTransport;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test("T-563: sessionNotFound is classified instead of falling into 未分类的订阅故障", () => {
  const gone = classifySubscriptionFault(SESSION_NOT_FOUND);
  assert.notEqual(gone.category, "unknown", "an existence answer is not an unclassified fault");
  assert.equal(gone.category, "runtime");
  // T-748: the code now means "bounded recovery exhausted and every applicable
  // source was inspected"; the record and its diagnostics are still preserved.
  assert.match(gone.cause, /恢复/);
  assert.match(gone.cause, /记录与诊断保留/);

  const resumeFailed = classifySubscriptionFault(
    "Failed to resume persisted session sess_x: boom (fault.subscribe.resumeFailed)",
  );
  assert.equal(resumeFailed.category, "recovery");

  // 已有分类不能被新规则吞掉。
  assert.equal(classifySubscriptionFault("fault.subscription.recoveryFailed").category, "recovery");
  assert.equal(classifySubscriptionFault("proto.frame.decode").category, "decoder");
});

test("T-563: only the existence answer is treated as a gone-session answer", () => {
  assert.equal(isSessionGoneSubscriptionError(SESSION_NOT_FOUND), true);
  assert.equal(isSessionGoneSubscriptionError("transport closed"), false);
  assert.equal(isSessionGoneSubscriptionError(null), false);
});

test("T-563 P0-A: a foreground gone-session answer never retires the session", async () => {
  const sessionId = `sess_t563_gone_${Date.now()}`;
  const layer = new SessionDataLayer({ transport: createFailingTransport(new Error(SESSION_NOT_FOUND)) });

  const lease = layer.acquire(sessionId);
  await settle();

  assert.equal(lease.store.getState().status, "error", "the failure stays visible");
  assert.match(lease.store.getState().lastError ?? "", /sessionNotFound/);
  assert.equal(
    isSessionRetired(sessionId),
    false,
    "one ambiguous subscribe must not become a durable loss of access",
  );
  // 未被 retire：会话仍可再次 acquire（例如换回正确 Host 之后）。
  const again = layer.acquire(sessionId);
  assert.ok(again.store);
  again.release();

  lease.release();
  layer.dispose();
});

test("T-563 P0-A: the prefetch path follows the same rule as the foreground path", async () => {
  const sessionId = `sess_t563_prefetch_${Date.now()}`;
  const layer = new SessionDataLayer({ transport: createFailingTransport(new Error(SESSION_NOT_FOUND)) });

  const lease = layer.acquire(sessionId, true);
  await settle();

  assert.equal(isSessionRetired(sessionId), false, "speculative traffic cannot retire either");
  lease.release();
  layer.dispose();
});

test("T-563 P0-A: a later healthy subscribe for the same session is not blocked", async () => {
  const sessionId = `sess_t563_recover_${Date.now()}`;
  const failing = new SessionDataLayer({
    transport: createFailingTransport(new Error(SESSION_NOT_FOUND)),
  });
  const failedLease = failing.acquire(sessionId);
  await settle();
  failedLease.release();
  failing.dispose();

  const healthy = new SessionDataLayer({ transport: createWorkingTransport() });
  const lease = healthy.acquire(sessionId);
  await settle();
  assert.equal(lease.store.getState().status, "live", "a restored Host must be able to serve it");
  lease.release();
  healthy.dispose();
});

test("T-563 P0-A: a transport fault is not mistaken for a gone session", async () => {
  const sessionId = `sess_t563_transport_${Date.now()}`;
  const layer = new SessionDataLayer({
    transport: createFailingTransport(new Error("transport closed")),
  });

  const lease = layer.acquire(sessionId);
  await settle();

  assert.equal(lease.store.getState().status, "error");
  assert.equal(isSessionGoneSubscriptionError(lease.store.getState().lastError), false);
  assert.equal(isSessionRetired(sessionId), false, "a retryable transport fault keeps the session");
  lease.release();
  layer.dispose();
});
