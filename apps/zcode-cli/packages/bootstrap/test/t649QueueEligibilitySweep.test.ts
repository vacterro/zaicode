import assert from "node:assert/strict";
import test from "node:test";
import {
  createHostQueueRecoverySweep,
  planHostQueueRecovery,
  type HostQueueRecoveryDeps,
  type HostQueueRecoverySession,
} from "../src/zcode-protocol-v4/host-queue-recovery.js";

/**
 * T-649 §6/§10/§11: eligibility is re-read at the admission boundary, a legacy
 * pause episode gets a stable cooldown anchor, one hung watcher cannot stop the
 * pass, and an idle installation stops scanning the store every five seconds.
 */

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

function harness(
  sessions: HostQueueRecoverySession[],
  options: {
    isEligible?: (sessionId: string) => boolean | Promise<boolean>;
    resume?: () => Promise<boolean>;
    conditionReady?: (session: HostQueueRecoverySession) => boolean | Promise<boolean>;
    observationTimeoutMs?: number;
    now?: () => number;
    queued?: HostQueueRecoverySession[];
  } = {},
) {
  const calls: string[] = [];
  const deps: HostQueueRecoveryDeps = {
    listPausedSessions: async () => sessions,
    ...(options.queued ? { listQueuedSessions: async () => options.queued! } : {}),
    isLive: () => false,
    isBusy: () => false,
    resume: async () => {
      calls.push("resume");
      return options.resume ? options.resume() : true;
    },
    clearPause: async () => {
      calls.push("clear");
      return true;
    },
    drain: async () => {
      calls.push("drain");
      return { stage: "INPUT_COMMITTED" as const };
    },
    ...(options.isEligible ? { isEligible: options.isEligible } : {}),
    ...(options.conditionReady ? { conditionReady: (session) => options.conditionReady!(session) } : {}),
    log: () => undefined,
    logWarn: () => undefined,
    intervalMs: 60_000,
    operationTimeoutMs: 50,
    observationTimeoutMs: options.observationTimeoutMs ?? 25,
    ...(options.now ? { now: options.now } : {}),
  };
  return { sweep: createHostQueueRecoverySweep(deps), calls };
}

test("T649-S1: an ineligible (archived) session is never activated", async () => {
  const h = harness([held({ autoDrain: true, pauseReason: undefined, pauseOrigin: undefined })], {
    isEligible: () => false,
  });
  const result = await h.sweep.tick();
  assert.equal(result.delivered, 0);
  assert.equal(result.held, 1);
  assert.deepEqual(h.calls, [], "no resume, no clear, no drain");
});

test("T649-S2: eligibility is re-read after activation, before promotion", async () => {
  let reads = 0;
  const h = harness([held()], {
    isEligible: () => {
      reads += 1;
      return reads === 1;
    },
  });
  const result = await h.sweep.tick();
  assert.equal(reads, 2, "discovery and admission boundary both read the durable fact");
  assert.equal(result.delivered, 0);
  assert.equal(result.waiting, 1);
  assert.deepEqual(h.calls, ["resume"], "the stale promotion is refused before authorization");
});

test("T649-S3: a legacy pause episode reaches eligibility instead of sliding forward", async () => {
  let clock = 1_000;
  const h = harness([held({ pauseReasonCode: "model_rate_limited" })], {
    now: () => clock,
  });
  const first = await h.sweep.tick();
  assert.equal(first.waiting, 1, "the first observation opens the window");
  assert.deepEqual(h.calls, []);

  clock += 59_000;
  const second = await h.sweep.tick();
  assert.equal(second.waiting, 1, "inside the window nothing is submitted");
  assert.deepEqual(h.calls, []);

  clock += 2_000;
  const third = await h.sweep.tick();
  assert.equal(third.delivered, 1, "the anchored window elapsed and the probe committed");
  assert.deepEqual(h.calls, ["resume", "clear", "drain"]);
});

test("T649-S4: the planner anchors a timestamp-less episode to the first observation", () => {
  const session = held({ pauseReasonCode: "model_rate_limited" });
  const anchored = planHostQueueRecovery({
    session,
    attempts: 0,
    now: 61_000,
    observedAt: 1_000,
    conditionReady: null,
  });
  assert.equal(anchored.action, "diagnose", "one minute after the first observation");

  const unanchored = planHostQueueRecovery({
    session,
    attempts: 0,
    now: 61_000,
    conditionReady: null,
  });
  assert.equal(unanchored.action, "condition");
  assert.equal(unanchored.notBefore, 121_000, "without an anchor the wall slides");
});

test("T649-S5: a hung condition watcher does not stop the later sessions", async () => {
  const sessions = [
    held({ sessionId: "sess_hung", pauseReasonCode: "model_rate_limited" }),
    held({ sessionId: "sess_later", headItemId: "item-later", pauseReasonCode: "model_rate_limited" }),
  ];
  const h = harness(sessions, {
    conditionReady: (session) =>
      session.sessionId === "sess_hung" ? new Promise<boolean>(() => undefined) : true,
    observationTimeoutMs: 20,
  });
  const startedAt = Date.now();
  const result = await h.sweep.tick();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2_000, `the pass settled (${elapsed} ms)`);
  assert.equal(result.delivered, 1, "the later session was still delivered");
  assert.deepEqual(h.calls, ["resume", "clear", "drain"]);
});

test("T649-S6: a refused activation backs off instead of cold-resuming every tick", async () => {
  let clock = 1_000;
  let resumes = 0;
  const h = harness([held()], {
    now: () => clock,
    resume: async () => {
      resumes += 1;
      return false;
    },
    isEligible: () => true,
  });
  const first = await h.sweep.tick();
  assert.equal(first.failed, 1);
  assert.equal(resumes, 1);

  clock += 5_000;
  const second = await h.sweep.tick();
  assert.equal(second.held, 1);
  assert.equal(resumes, 1, "no second cold resume inside the backoff");

  clock += 61_000;
  const third = await h.sweep.tick();
  assert.equal(resumes, 2, "the backoff expired and the attempt is visible");
});

test("T649-S7: an idle installation skips the durable scans until a wake", async () => {
  let clock = 1_000;
  let scans = 0;
  const deps: HostQueueRecoveryDeps = {
    listPausedSessions: async () => {
      scans += 1;
      return [];
    },
    listQueuedSessions: async () => [],
    isLive: () => false,
    isBusy: () => false,
    resume: async () => true,
    clearPause: async () => true,
    drain: async () => ({ stage: "INPUT_COMMITTED" as const }),
    log: () => undefined,
    logWarn: () => undefined,
    now: () => clock,
  };
  const sweep = createHostQueueRecoverySweep(deps);
  await sweep.tick();
  assert.equal(scans, 1);

  clock += 5_000;
  await sweep.tick();
  assert.equal(scans, 1, "the idle window suppresses the periodic scan");

  // A durable admission clears the idle gate but must not run a pass inside the
  // admission turn (which still owns the item's reservation): no scan now, one
  // scan on the next interval.
  sweep.noteQueuedInput("input admitted");
  assert.equal(scans, 1, "noteQueuedInput does not promote inside the admission");
  clock += 5_000;
  await sweep.tick();
  assert.equal(scans, 2, "the next interval sees the newly admitted row");

  clock += 31_000;
  await sweep.tick();
  assert.equal(scans, 3, "the idle window ended on its own");
});
