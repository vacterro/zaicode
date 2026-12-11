import assert from "node:assert/strict";
import test from "node:test";
import {
  createHostQueueRecoverySweep,
  planHostQueueRecovery,
  type HostQueueRecoveryDeps,
  type HostQueueRecoverySession,
} from "../src/zcode-protocol-v4/host-queue-recovery.js";

// T-647 / SAIHANDOFF-33 §11, extended by T-649 §4-§9: recovery must work with
// no renderer open. These cases pin the Host sweep against the durable queue
// facts, not against a window: operator decisions win, permanent causes wait
// for a person, an unmapped cause gets a bounded diagnostic window, a Stop that
// lands mid-sweep is never overridden, and one hung session cannot stop the
// others.

function held(overrides: Partial<HostQueueRecoverySession> = {}): HostQueueRecoverySession {
  return {
    sessionId: "sess-1",
    autoDrain: false,
    itemCount: 1,
    headItemId: "item-1",
    pauseReason: "system_error",
    pauseOrigin: "system",
    pauseReasonCode: "TurnToolFailed",
    ...overrides,
  };
}

interface HarnessOptions {
  live?: boolean;
  busy?: boolean;
  clear?: boolean;
  drain?: () => Promise<{ stage: "INPUT_COMMITTED" | "WAITING_ELIGIBILITY" | "OUTCOME_UNCONFIRMED" } | void>;
  resume?: (sessionId: string) => Promise<boolean>;
  policy?: { deliveryEnabled?: boolean; maxDeliveryAttempts?: number; maxDiagnosticAttempts?: number; source?: string };
  conditionReady?: (session: HostQueueRecoverySession) => boolean;
  operationTimeoutMs?: number;
  now?: () => number;
}

function harness(
  sessions: HostQueueRecoverySession[],
  options: HarnessOptions & { queued?: HostQueueRecoverySession[] } = {},
) {
  const calls: string[] = [];
  const deps: HostQueueRecoveryDeps = {
    listPausedSessions: async () => sessions,
    ...(options.queued ? { listQueuedSessions: async () => options.queued! } : {}),
    isLive: () => options.live ?? false,
    isBusy: () => options.busy ?? false,
    resume: async (sessionId) => {
      calls.push(`resume:${sessionId}`);
      return options.resume ? options.resume(sessionId) : true;
    },
    clearPause: async (sessionId) => {
      calls.push(`clear:${sessionId}`);
      return options.clear ?? true;
    },
    drain: async (sessionId) => {
      calls.push(`drain:${sessionId}`);
      return options.drain ? options.drain() : { stage: "INPUT_COMMITTED" };
    },
    ...(options.policy ? { resolvePolicy: () => options.policy } : {}),
    ...(options.conditionReady ? { conditionReady: (session) => options.conditionReady!(session) } : {}),
    log: () => undefined,
    logWarn: () => undefined,
    intervalMs: 60_000,
    operationTimeoutMs: options.operationTimeoutMs ?? 25,
    ...(options.now ? { now: options.now } : {}),
  };
  return { sweep: createHostQueueRecoverySweep(deps), calls };
}

test("T647-H1: a system-held transient failure is recovered without a renderer", async () => {
  const h = harness([held()]);
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 1, "the durable commit is authoritative delivery");
  assert.deepEqual(h.calls, ["resume:sess-1", "clear:sess-1", "drain:sess-1"]);
});

test("T647-H2: a live idle session is cleared and drained without a resume", async () => {
  const h = harness([held()], { live: true });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 1);
  assert.deepEqual(h.calls, ["clear:sess-1", "drain:sess-1"]);
});

test("T647-H3: an operator Stop or manual pause is never overridden", async () => {
  for (const session of [
    held({ pauseOrigin: "user", pauseReason: "stopped", pauseReasonCode: "operator_stopped" }),
    held({ pauseReason: "manual", pauseOrigin: "user" }),
  ]) {
    const h = harness([session]);
    const result = await h.sweep.tick();
    assert.equal(result.delivered, 0);
    assert.deepEqual(h.calls, [], "no resume, no clear, no drain");
  }
});

test("T647-H4: a permanent cause is left for a person, never auto-delivered", async () => {
  const h = harness([held({ pauseReasonCode: "session_corrupted" })]);
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 0);
  assert.deepEqual(h.calls, []);
});

test("T647-H5: an unmapped cause gets a bounded diagnostic window, then stays visible", async () => {
  const h = harness([held({ pauseReasonCode: "third_party_unmapped_failure" })], {
    drain: async () => ({ stage: "WAITING_ELIGIBILITY" }),
  });
  const first = await h.sweep.tick();
  const second = await h.sweep.tick();
  const third = await h.sweep.tick();
  assert.equal(first.diagnosed, 1);
  assert.equal(second.diagnosed, 1);
  assert.equal(third.diagnosed, 0, "the diagnostic budget is spent");
  assert.deepEqual(h.calls, [
    "resume:sess-1",
    "clear:sess-1",
    "drain:sess-1",
    "resume:sess-1",
    "clear:sess-1",
    "drain:sess-1",
  ]);
});

test("T647-H6: a Stop that lands before clearPause wins the fence", async () => {
  const h = harness([held()], { clear: false });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 0);
  assert.equal(result.authorized, 0, "a refused fence is not authorization");
  assert.deepEqual(h.calls, ["resume:sess-1", "clear:sess-1"], "no drain after a refused clear");
});

test("T647-H7: a busy session is not contended", async () => {
  const h = harness([held()], { busy: true });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 0);
  assert.deepEqual(h.calls, []);
});

test("T647-H8: the pure planner separates delivery from operation retry", () => {
  const deliver = planHostQueueRecovery({ session: held(), attempts: 0 });
  assert.equal(deliver.action, "deliver");
  const stopped = planHostQueueRecovery({
    session: held({ pauseReasonCode: "operator_stopped" }),
    attempts: 0,
  });
  assert.equal(stopped.action, "hold");
  const quota = planHostQueueRecovery({
    session: held({ pauseReasonCode: "quota_exceeded" }),
    attempts: 0,
  });
  assert.equal(quota.action, "condition");
  const exhausted = planHostQueueRecovery({ session: held(), attempts: 5 });
  assert.equal(exhausted.action, "hold");
});

// ── T-649 §25: mandatory Host recovery regressions ─────────────────────────

test("T649-Q1: a hung resume for session A does not stop session B", async () => {
  const never = new Promise<boolean>(() => undefined);
  const h = harness([held({ sessionId: "sess-a" }), held({ sessionId: "sess-b" })], {
    resume: (sessionId) => (sessionId === "sess-a" ? never : Promise.resolve(true)),
  });
  const result = await h.sweep.tick();
  assert.equal(result.unconfirmed, 1, "A's operation did not settle in the bound");
  assert.equal(result.delivered, 1, "B recovered independently");
  assert.deepEqual(h.calls, [
    "resume:sess-a",
    "resume:sess-b",
    "clear:sess-b",
    "drain:sess-b",
  ]);
});

test("T649-Q2: a hung drain for session A does not stop another session's recovery", async () => {
  const never = new Promise<never>(() => undefined);
  let drains = 0;
  const h = harness([held({ sessionId: "sess-a" }), held({ sessionId: "sess-b" })], {
    drain: () => {
      drains += 1;
      return drains === 1 ? never : Promise.resolve({ stage: "INPUT_COMMITTED" as const });
    },
  });
  const result = await h.sweep.tick();
  assert.equal(result.unconfirmed, 1);
  assert.equal(result.delivered, 1);
});

test("T649-Q3: repeated ticks never duplicate A's unresolved mutation", async () => {
  const never = new Promise<boolean>(() => undefined);
  const h = harness([held()], { resume: () => never, operationTimeoutMs: 10 });
  const first = await h.sweep.tick();
  const second = await h.sweep.tick();
  assert.equal(first.unconfirmed, 1);
  assert.equal(second.skipped, 1, "the unresolved operation still owns this session");
  assert.equal(h.calls.filter((call) => call === "resume:sess-1").length, 1);
});

test("T649-Q4: a void drain return is not counted as delivery", async () => {
  const h = harness([held()], { drain: async () => undefined });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 0, "a resolved void promise proves nothing");
  assert.equal(result.unconfirmed, 1);
  assert.equal(result.authorized, 1, "the pause was cleared, but delivery is unconfirmed");
});

test("T649-Q5: only a durable commit counts as delivered", async () => {
  const h = harness([held()], { drain: async () => ({ stage: "WAITING_ELIGIBILITY" }) });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 0);
  assert.equal(result.authorized, 1);
  assert.equal(result.waiting, 1);
});

test("T649-Q6: an effective policy that disables automatic delivery is respected", async () => {
  const h = harness([held()], { policy: { deliveryEnabled: false, source: "project" } });
  const result = await h.sweep.tick();
  assert.equal(result.held, 1);
  assert.deepEqual(h.calls, []);
});

test("T649-Q7: an actual condition watcher may authorize one bounded probe", async () => {
  const h = harness([held({ pauseReasonCode: "quota_exceeded" })], {
    conditionReady: () => true,
  });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 1);
  assert.deepEqual(h.calls, ["resume:sess-1", "clear:sess-1", "drain:sess-1"]);
});

test("T649-Q8: a rate-limited queue waits out its window and probes once", async () => {
  let clock = 1_000_000;
  const pausedAt = clock;
  const h = harness([held({ pauseReasonCode: "model_rate_limited", pausedAt })], {
    drain: async () => ({ stage: "WAITING_ELIGIBILITY" }),
    now: () => clock,
  });
  const waiting = await h.sweep.tick();
  assert.equal(waiting.waiting, 1);
  assert.deepEqual(h.calls, [], "no inference while the known wall is active");

  clock = pausedAt + 61_000;
  const probe = await h.sweep.tick();
  assert.equal(probe.diagnosed, 1);
  assert.deepEqual(h.calls, ["resume:sess-1", "clear:sess-1", "drain:sess-1"]);

  const repeat = await h.sweep.tick();
  assert.equal(repeat.waiting, 1);
  assert.deepEqual(
    h.calls,
    ["resume:sess-1", "clear:sess-1", "drain:sess-1"],
    "the same window never submits twice",
  );
});

test("T649-Q9: a Stop landing between the sweep's read and the write wins", async () => {
  // clearPause is the atomic fence in production; a false answer means the
  // durable fact changed after the plan was made.
  const h = harness([held()], { clear: false });
  const result = await h.sweep.tick();
  assert.equal(result.authorized, 0);
  assert.equal(result.waiting, 1);
});

test("T649-Q10: cursor paging reaches work behind the first page", async () => {
  const sessions = [
    held({ sessionId: "sess-1", headItemId: "item-1" }),
    held({ sessionId: "sess-2", headItemId: "item-2" }),
    held({ sessionId: "sess-3", headItemId: "item-3" }),
  ];
  const calls: string[] = [];
  const sweep = createHostQueueRecoverySweep({
    listPausedSessions: async ({ cursor }) => {
      const index = cursor ? Number(cursor) : 0;
      const session = sessions[index];
      if (!session) return { sessions: [] };
      return {
        sessions: [session],
        ...(index + 1 < sessions.length ? { nextCursor: String(index + 1) } : {}),
      };
    },
    isLive: () => true,
    isBusy: () => false,
    resume: async () => true,
    clearPause: async (sessionId) => {
      calls.push(`clear:${sessionId}`);
      return true;
    },
    drain: async (sessionId) => {
      calls.push(`drain:${sessionId}`);
      return { stage: "INPUT_COMMITTED" };
    },
    operationTimeoutMs: 50,
  });
  await sweep.tick();
  await sweep.tick();
  await sweep.tick();
  assert.deepEqual(calls, ["clear:sess-1", "drain:sess-1", "clear:sess-2", "drain:sess-2", "clear:sess-3", "drain:sess-3"]);
});

test("T649-Q12: a normal autoDrain queue is delivered without a pause clear", async () => {
  const h = harness([], {
    queued: [held({ autoDrain: true, pauseReasonCode: undefined, pauseReason: undefined, pauseOrigin: undefined })],
  });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 1);
  assert.deepEqual(
    h.calls,
    ["resume:sess-1", "drain:sess-1"],
    "normal delivery must not pretend there is a pause to clear",
  );
});

test("T649-Q13: a paused fact wins over the normal-delivery index", async () => {
  const session = held();
  const h = harness([session], { queued: [{ ...session, autoDrain: true }] });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 1);
  assert.deepEqual(h.calls, ["resume:sess-1", "clear:sess-1", "drain:sess-1"]);
});

test("T649-Q14: three admitted heads drain one per pass, in ledger order", async () => {
  const heads = ["item-1", "item-2", "item-3"];
  let index = 0;
  const calls: string[] = [];
  const sweep = createHostQueueRecoverySweep({
    listPausedSessions: async () => [],
    listQueuedSessions: async () =>
      index < heads.length
        ? [held({ autoDrain: true, headItemId: heads[index] })]
        : [],
    isLive: () => true,
    isBusy: () => false,
    resume: async () => true,
    clearPause: async () => {
      calls.push("clear");
      return true;
    },
    drain: async () => {
      calls.push(`drain:${heads[index]}`);
      index += 1;
      return { stage: "INPUT_COMMITTED" };
    },
    operationTimeoutMs: 50,
  });
  await sweep.tick();
  await sweep.tick();
  await sweep.tick();
  assert.deepEqual(calls, ["drain:item-1", "drain:item-2", "drain:item-3"]);
});

test("T649-Q11: an unknown failure is bounded by the effective policy, not a fixed constant", () => {
  const first = planHostQueueRecovery({
    session: held({ pauseReasonCode: "third_party_unmapped_failure" }),
    attempts: 0,
    policy: { maxDiagnosticAttempts: 1 },
  });
  const second = planHostQueueRecovery({
    session: held({ pauseReasonCode: "third_party_unmapped_failure" }),
    attempts: 1,
    policy: { maxDiagnosticAttempts: 1 },
  });
  assert.equal(first.action, "diagnose");
  assert.equal(second.action, "hold");
});
