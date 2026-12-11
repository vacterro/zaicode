// In-memory localStorage mock for Node test runner
if (typeof (globalThis as any).localStorage === "undefined" || !(globalThis as any).localStorage?.getItem) {
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (key: string) => (memStore.has(key) ? memStore.get(key)! : null),
    setItem: (key: string, val: string) => {
      memStore.set(key, String(val));
    },
    removeItem: (key: string) => {
      memStore.delete(key);
    },
    clear: () => {
      memStore.clear();
    },
    get length() {
      return memStore.size;
    },
    key: (i: number) => Array.from(memStore.keys())[i] ?? null,
  };
}

import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import {
  classifyZaicodeProjectIdle,
  dispatchBackgroundRecovery,
  dispatchCollect,
  dispatchQueueRetry,
  dispatchAutoGoalContinuation,
  getZaicodeRecoveryStatus,
  isAuthorizationRefusal,
  resolveAuthoritativeProbeTime,
  PROJECT_SWEEP_TIMEOUT_MS,
  executeZaicodeProviderProbe,
  getPersistedProbeTime,
  setPersistedProbeTime,
  getPersistedProbeOutcome,
  globalHostExecutionLeases,
  HOST_EXECUTION_LEASE_STORAGE_KEY,
} from "../src/zaicode/zaicodeBackgroundSupervisor.js";
import {
  markZaicodeQuotaWall,
  isZaicodeQuotaWall,
} from "../src/zaicode/zaicodeRetryPolicy.js";
import {
  bumpZaicodeAutoRetryAttempt,
  zaicodeAutoRetryAttempts,
  resetZaicodeAutoRetryAttempt,
} from "../src/zaicode/zaicodeAutoRetry.js";
import { useZaicodeUiPrefs } from "../src/zaicode/zaicodeUiPrefs.js";
import { restoreRoute } from "@zcode/shared";
import {
  ZaicodeOutboxCollectGuard,
  type ZaicodeOutboxPackage,
} from "../src/zaicode/zaicodeSubOutbox.js";
import type { ZaicodeSessionBrief, ZaicodeSessionFailureBrief } from "../src/zaicode/zaicodeSessionBrief.js";
import type { ZaicodeSubOutboxSnapshot } from "../src/zaicode/useZaicodeSubOutbox.js";
import {
  clearZaicodeRetrySafety,
  zaicodeRecoveryClaimed,
} from "../src/zaicode/zaicodeRetrySafety.js";
import {
  zaicodeGoalIntentId,
  registerZaicodeGoalIntent,
  resetZaicodeGoalIntentsForTest,
  noteZaicodeGoalSawRunning,
  noteZaicodeGoalHandback,
  claimZaicodeGoalContinuation,
  zaicodeGoalIntentById,
  zaicodeGoalHandbackRevision,
} from "../src/zaicode/zaicodeGoalSupervisor.js";

// A dispatched recovery keeps its Host-owned lease until the executor's own
// terminal settles it (SRC-373/T-521), and these tests share project keys. Each
// test therefore starts from an empty renderer-local lease authority instead of
// inheriting the previous test's live run.
beforeEach(() => {
  globalHostExecutionLeases.clear();
  localStorage.removeItem(HOST_EXECUTION_LEASE_STORAGE_KEY);
});

function baseBrief(overrides: Partial<ZaicodeSessionBrief> = {}): ZaicodeSessionBrief {
  return {
    sessionId: "s1",
    projectKey: "p1",
    title: "test session",
    workspacePath: "/workspace",
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: Date.now(),
    model: "test-model",
    unreadAt: null,
    goalStatus: null,
    goalObjective: null,
    queue: null,
    failure: undefined,
    ...overrides,
  };
}

function baseFailure(overrides: Partial<ZaicodeSessionFailureBrief> = {}): ZaicodeSessionFailureBrief {
  return {
    code: "test_error",
    at: Date.now(),
    commitProvenance: "TOOL_RESULT_COMMITTED",
    durableRecoveryAnchorId: "anchor-123",
    awaitingToolResultReconciliation: false,
    ...overrides,
  };
}

// ----------------------------------------------------------------
// T01 - T04: P0 WAIT/BLOCK GATES
// ----------------------------------------------------------------

test("T01-T04: dispatchBackgroundRecovery must NOT send plain command on WAIT or BLOCK plans", async () => {
  const sentCommands: Array<{ sessionId: string; command: unknown }> = [];
  const mockHandle = {
    send: async (sessionId: string, command: unknown) => {
      sentCommands.push({ sessionId, command });
    },
  };

  // T01: WAIT_FOR_PROVIDER (e.g. quotaWall)
  const waitBrief = baseBrief({
    sessionId: "s_wait",
    failed: true,
    failure: baseFailure({
      code: "insufficient_quota",
      reason: "Rate limit reached",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const inFlight = new Set<string>();
  const resultWait = await dispatchBackgroundRecovery({
    brief: waitBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [waitBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(resultWait.action, "waiting");
  assert.equal(sentCommands.length, 0, "T01: WAIT_FOR_PROVIDER must produce zero model-command dispatches");

  // T02: BLOCK_UNKNOWN_OUTCOME
  const unknownBrief = baseBrief({
    sessionId: "s_unknown",
    failed: true,
    failure: baseFailure({
      commitProvenance: "UNKNOWN_SIDE_EFFECT",
    }),
  });

  const resultUnknown = await dispatchBackgroundRecovery({
    brief: unknownBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [unknownBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(resultUnknown.action, "blocked");
  assert.equal(sentCommands.length, 0, "T02: BLOCK_UNKNOWN_OUTCOME must produce zero plain continuation dispatches");

  // T03: BLOCK_AUTHORIZATION
  const authBrief = baseBrief({
    sessionId: "s_auth",
    failed: true,
    failure: baseFailure({
      code: "POLICY_REFUSAL",
      reason: "Account policy prohibits this request",
      commitProvenance: "NO_OUTPUT",
    }),
  });

  const resultAuth = await dispatchBackgroundRecovery({
    brief: authBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [authBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(resultAuth.action, "blocked");
  assert.equal(sentCommands.length, 0, "T03: BLOCK_AUTHORIZATION must NOT bypass SAIPEN policy refusal");

  // T04: BLOCK_OPERATOR_STOP
  const stopBrief = baseBrief({
    sessionId: "s_stop",
    manuallyStopped: true,
    failed: true,
    failure: baseFailure({
      commitProvenance: "NO_OUTPUT",
      retryable: true,
    }),
  });

  const resultStop = await dispatchBackgroundRecovery({
    brief: stopBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [stopBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(resultStop.action, "blocked");
  assert.equal(sentCommands.length, 0, "T04: BLOCK_OPERATOR_STOP must not restart a stopped session");
});

test("T05: Post-commit stream failure with valid durable anchor resumes exactly once", async () => {
  clearZaicodeRetrySafety();
  const sentCommands: Array<{ sessionId: string; command: unknown }> = [];
  const mockHandle = {
    send: async (sessionId: string, command: unknown) => {
      sentCommands.push({ sessionId, command });
    },
  };

  const anchorBrief = baseBrief({
    sessionId: "s_anchor",
    updatedAt: 1000,
    failed: true,
    failure: baseFailure({
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "anchor-valid-99",
      awaitingToolResultReconciliation: false,
    }),
  });

  const inFlight = new Set<string>();
  const first = await dispatchBackgroundRecovery({
    brief: anchorBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [anchorBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(first.action, "dispatched");
  assert.equal(sentCommands.length, 1);

  // Second simultaneous or sequential sweep with same episode:
  const second = await dispatchBackgroundRecovery({
    brief: anchorBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [anchorBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(second.action, "held", "Already claimed recovery lease prevents duplicate dispatch");
  assert.equal(sentCommands.length, 1, "Exactly once guarantee");
});

test("T06: Post-commit stream failure without anchor does NOT duplicate tools", async () => {
  const sentCommands: unknown[] = [];
  const mockHandle = {
    send: async () => {
      sentCommands.push(true);
    },
  };

  const noAnchorBrief = baseBrief({
    sessionId: "s_no_anchor",
    failed: true,
    failure: baseFailure({
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "", // missing anchor
      awaitingToolResultReconciliation: false,
    }),
  });

  const inFlight = new Set<string>();
  const result = await dispatchBackgroundRecovery({
    brief: noAnchorBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [noAnchorBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(result.action, "blocked");
  assert.equal(result.decision, "BLOCK_UNSAFE_WHOLE_TURN_REPLAY");
  assert.equal(sentCommands.length, 0, "No duplicate tool execution");
});

test("T07: Pre-commit transient failure retries safely", async () => {
  clearZaicodeRetrySafety();
  const sentCommands: unknown[] = [];
  const mockHandle = {
    send: async () => {
      sentCommands.push(true);
    },
  };

  const precommitBrief = baseBrief({
    sessionId: "s_precommit",
    updatedAt: 2000,
    failed: true,
    failure: baseFailure({
      commitProvenance: "NO_OUTPUT",
      durableRecoveryAnchorId: "",
      retryable: true,
    }),
  });

  const inFlight = new Set<string>();
  const result = await dispatchBackgroundRecovery({
    brief: precommitBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [precommitBrief],
    inFlight,
    handle: mockHandle,
  });

  assert.equal(result.action, "dispatched");
  assert.equal(sentCommands.length, 1);
});

// ----------------------------------------------------------------
// T08 - T10, T13: DURABLE WORK INTENT & PROVIDER RECOVERY
// ----------------------------------------------------------------

test("T09, T13: Route attempt budget exhausted retains Work intent in WAITING_PROVIDER with next probe", () => {
  const activeGoalBrief = baseBrief({
    sessionId: "s_goal_exhausted",
    goalStatus: "active",
    goalObjective: "build feature X",
    failed: true,
    model: "saifren-combo",
    failure: baseFailure({
      code: "insufficient_quota",
      reason: "Model quota exhausted",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const status = getZaicodeRecoveryStatus(activeGoalBrief, { now: 100_000 });
  assert.ok(
    status.status === "WAITING_PROVIDER" || status.status === "WAITING_QUOTA_RESET",
    "Exhausted route budget must retain intent in WAITING_PROVIDER, not terminal DONE",
  );
  assert.ok(status.nextProbeTime !== undefined && status.nextProbeTime > 100_000, "Probe time scheduled");
  assert.equal(status.workIdentity, "build feature X");
});

test("T14, T16: Simultaneous supervisors or multiple windows perform exactly one dispatch", async () => {
  clearZaicodeRetrySafety();
  const sentCommands: unknown[] = [];
  const mockHandle = {
    send: async () => {
      sentCommands.push(true);
    },
  };

  const cutoffBrief = baseBrief({
    sessionId: "s_cutoff",
    updatedAt: 5000,
    crashCut: true,
  });

  const inFlight1 = new Set<string>();
  const inFlight2 = new Set<string>();

  // Window 1 and Window 2 sweep at the same moment
  const [res1, res2] = await Promise.all([
    dispatchBackgroundRecovery({
      brief: cutoffBrief,
      projectKey: "p1",
      project: { path: "/workspace", disabled: false },
      allBriefs: [cutoffBrief],
      inFlight: inFlight1,
      handle: mockHandle,
    }),
    dispatchBackgroundRecovery({
      brief: cutoffBrief,
      projectKey: "p1",
      project: { path: "/workspace", disabled: false },
      allBriefs: [cutoffBrief],
      inFlight: inFlight2,
      handle: mockHandle,
    }),
  ]);

  const dispatchedCount = [res1, res2].filter((r) => r.action === "dispatched").length;
  assert.equal(dispatchedCount, 1, "Exactly one window/supervisor dispatches");
  assert.equal(sentCommands.length, 1);
});

// ----------------------------------------------------------------
// T17 - T18: QUEUE RECOVERY
// ----------------------------------------------------------------

test("T17: Queue paused with committed effects unresolved blocks promotion", async () => {
  let resumed = false;
  const mockHandle = {
    resumeQueue: async () => {
      resumed = true;
    },
  };

  const unreconciledBrief = baseBrief({
    sessionId: "sq1",
    queue: {
      autoDrain: false,
      itemCount: 2,
      headItemId: "item-1",
    },
    failure: baseFailure({
      commitProvenance: "TOOL_RESULT_COMMITTED",
      durableRecoveryAnchorId: "",
      awaitingToolResultReconciliation: true,
    }),
  });

  const didResume = await dispatchQueueRetry({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [unreconciledBrief],
    ownSessions: [unreconciledBrief],
    inFlight: new Set(),
    episodes: {
      sq1: {
        sessionId: "sq1",
        queueHeadId: "item-1",
        attempts: 0,
      },
    },
    handle: mockHandle,
  });

  assert.equal(didResume, false);
  assert.equal(resumed, false, "T17: Must not promote queue before effect reconciliation");
});

test("T18: Queue safely terminal resumes in FIFO order", async () => {
  let resumed = false;
  const mockHandle = {
    resumeQueue: async () => {
      resumed = true;
    },
  };

  const safeQueueBrief = baseBrief({
    sessionId: "sq_safe",
    queue: {
      autoDrain: false,
      itemCount: 3,
      headItemId: "head-item-1",
    },
    failed: false,
  });

  const didResume = await dispatchQueueRetry({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [safeQueueBrief],
    ownSessions: [safeQueueBrief],
    inFlight: new Set(),
    episodes: {
      sq_safe: {
        sessionId: "sq_safe",
        queueHeadId: "head-item-1",
        attempts: 0,
      },
    },
    handle: mockHandle,
  });

  assert.equal(didResume, true);
  assert.equal(resumed, true);
});

// ----------------------------------------------------------------
// T19: AUTO GOAL HANDBACK
// ----------------------------------------------------------------

test("T19: Auto Goal handback accepted results in no repeat continuation", async () => {
  const sentCommands: unknown[] = [];
  const mockHandle = {
    send: async () => {
      sentCommands.push(true);
    },
  };

  const autoGoalSession = baseBrief({
    sessionId: "s_goal_handback",
    goalStatus: "active",
    goalObjective: "cc all",
    updatedAt: 7000,
  });

  const intentId = zaicodeGoalIntentId("p1", autoGoalSession.sessionId, autoGoalSession.goalObjective!);
  noteZaicodeGoalHandback(intentId, {
    kind: "blocked",
    objective: "cc all",
    revision: "7000",
  });

  const didContinue = await dispatchAutoGoalContinuation({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false, hasSaipen: true },
    ownSessions: [autoGoalSession],
    inFlight: new Set(),
    autoGoalOn: true,
    handle: mockHandle,
  });

  assert.equal(didContinue, false, "T19: Standing handback prevents duplicate goal continuation");
  assert.equal(sentCommands.length, 0);
});

// ----------------------------------------------------------------
// T20 - T22: SUBSAIPEN COLLECT & PRIORITY
// ----------------------------------------------------------------

test("T20: Ready SubSAIPEN package while MAIN busy produces NO automatic collect", () => {
  const pkg: ZaicodeOutboxPackage = {
    id: "PKG-01",
    title: "Security audit",
    status: "ready",
    summary: "Found vulnerability",
    producer: "saihunt",
    severity: "high",
    critical: true,
    generation: "gen-1",
  };

  const outbox: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saihunt"],
    packages: [pkg],
  };

  const runningBrief = baseBrief({ running: true });
  const classification = classifyZaicodeProjectIdle(
    "p1",
    [runningBrief],
    false,
    false,
    false,
    outbox,
  );

  assert.equal(classification.state, "PRIMARY_RUNNING");
  assert.equal(classification.collectReady, false, "T20: No automatic collect while MAIN actively executing");
});

test("T21, T22: MAIN quiescent collects with real host command; failure does not consume generation", async () => {
  const pkg: ZaicodeOutboxPackage = {
    id: "PKG-02",
    title: "Wiki docs",
    status: "ready",
    summary: "Updated docs",
    producer: "saiwiki",
    severity: "low",
    critical: false,
    generation: "gen-wiki-1",
  };

  const outbox: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saiwiki"],
    packages: [pkg],
  };

  const idleBrief = baseBrief({ running: false, failed: false });
  const classification = classifyZaicodeProjectIdle(
    "p1",
    [idleBrief],
    false,
    false,
    false,
    outbox,
  );

  assert.equal(classification.state, "QUIESCENT_ELIGIBLE");
  assert.equal(classification.collectReady, false, "T-628: OUTBOX readiness is not project work");

  // T22: Host submission failure preserves generation
  let failHost = true;
  const sentCommands: string[] = [];
  const mockHandle = {
    send: async (_sid: string, cmd: { text?: string }) => {
      if (failHost) throw new Error("Host timeout");
      sentCommands.push(cmd.text ?? "");
    },
  };

  const failedResult = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
  });

  assert.deepEqual(failedResult, [], "T22: Rejected host command does not report delivered");

  // T21: Quiescent MAIN succeeds on valid host submission
  failHost = false;
  const successResult = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
  });

  assert.deepEqual(successResult, ["saiwiki"]);
  assert.equal(sentCommands[0], "saipen collect saiwiki", "T21: Canonical saipen collect command dispatched to host");
});

// ----------------------------------------------------------------
// T25: PROJECT ISOLATION
// ----------------------------------------------------------------

test("T25: Two independent projects, one provider-blocked; the other progresses normally", () => {
  const blockedProjectBrief = baseBrief({
    sessionId: "s_projA",
    projectKey: "projA",
    failed: true,
    failure: baseFailure({
      code: "insufficient_quota",
      reason: "Quota wall",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const healthyProjectBrief = baseBrief({
    sessionId: "s_projB",
    projectKey: "projB",
    running: false,
    failed: false,
  });

  const allBriefs = [blockedProjectBrief, healthyProjectBrief];

  const classA = classifyZaicodeProjectIdle("projA", allBriefs, false, false, false, null);
  const classB = classifyZaicodeProjectIdle("projB", allBriefs, false, false, false, null);

  assert.ok(classA.state === "WAITING_PROVIDER" || classA.state === "WAITING_QUOTA_RESET");
  assert.equal(classB.state, "DONE");
});

// ----------------------------------------------------------------
// R01 - R30: CANONICAL ACCEPTANCE SUITE (SAIHANDOFF Section 15)
// ----------------------------------------------------------------

test("R01: Canonical goal registered using zaicodeGoalIntentId(); exactly one continuation admitted", async () => {
  resetZaicodeGoalIntentsForTest();
  const projectKey = "proj_r01";
  const sessionId = "s_r01";
  const objective = "implement feature R01";
  const canonicalId = zaicodeGoalIntentId(projectKey, sessionId, objective);

  const { intent } = registerZaicodeGoalIntent({
    projectKey,
    sessionId,
    objective,
    fresh: true,
  });
  assert.equal(intent.intentId, canonicalId);

  noteZaicodeGoalSawRunning(canonicalId);
  assert.equal(zaicodeGoalIntentById(canonicalId)?.outcome, "active");

  const brief = baseBrief({
    sessionId,
    projectKey,
    goalStatus: "active",
    goalObjective: objective,
    running: false,
    waiting: false,
    failed: false,
    updatedAt: 12345,
  });

  const classification = classifyZaicodeProjectIdle(projectKey, [brief], false, true, false, null);
  assert.equal(classification.state, "PRIMARY_READY_TO_CONTINUE");
  assert.equal(classification.autoGoalEligible, true);

  const sentCommands: Array<{ sessionId: string; command: unknown; options: unknown }> = [];
  const mockHandle = {
    send: async (sid: string, cmd: unknown, opts: unknown) => {
      sentCommands.push({ sessionId: sid, command: cmd, options: opts });
    },
  };

  const didContinue = await dispatchAutoGoalContinuation({
    projectKey,
    project: { path: "/workspace", disabled: false },
    ownSessions: [brief],
    inFlight: new Set(),
    autoGoalOn: true,
    handle: mockHandle,
  });

  assert.equal(didContinue, true, "R01: Canonical goal continuation dispatches successfully");
  assert.equal(sentCommands.length, 1);
  const sent = sentCommands[0]!;
  assert.equal(
    (sent.options as { inputProvenance?: { originalUserIntentId?: string } })?.inputProvenance?.originalUserIntentId,
    canonicalId,
    "R01: Command provenance carries the exact canonical intent ID",
  );
});

test("R02: Two projects share one objective; zero cross-project intent collision", () => {
  resetZaicodeGoalIntentsForTest();
  const sharedObjective = "shared target objective";

  const { intent: intentA } = registerZaicodeGoalIntent({
    projectKey: "projA",
    sessionId: "sessA",
    objective: sharedObjective,
    fresh: true,
  });

  const { intent: intentB } = registerZaicodeGoalIntent({
    projectKey: "projB",
    sessionId: "sessB",
    objective: sharedObjective,
    fresh: true,
  });

  assert.notEqual(intentA.intentId, intentB.intentId, "R02: Project keys isolate intent IDs");
  assert.ok(intentA.intentId.startsWith("projA::"));
  assert.ok(intentB.intentId.startsWith("projB::"));

  noteZaicodeGoalSawRunning(intentA.intentId);
  assert.equal(zaicodeGoalIntentById(intentA.intentId)?.intentId, intentA.intentId);
  assert.equal(zaicodeGoalIntentById(intentB.intentId)?.continuations, 0);
});

test("R03: Goal already has standing handback; no duplicate continuation", async () => {
  resetZaicodeGoalIntentsForTest();
  const projectKey = "proj_r03";
  const sessionId = "sess_r03";
  const objective = "complete work";
  const intentId = zaicodeGoalIntentId(projectKey, sessionId, objective);

  registerZaicodeGoalIntent({ projectKey, sessionId, objective, fresh: true });
  noteZaicodeGoalSawRunning(intentId);

  // T-557: the wall is keyed to the goal's own published disposition, not to the
  // tasks-index activity stamp. This fixture still stored the old activity stamp
  // ("999"), which no longer matches anything the supervisor asks about, so the
  // wall silently stopped standing and the continuation went out. The brief below
  // keeps a moved `updatedAt` on purpose: that is what must NOT lift the wall.
  noteZaicodeGoalHandback(intentId, {
    kind: "blocked",
    objective,
    revision: zaicodeGoalHandbackRevision("active"),
  });

  const brief = baseBrief({
    projectKey,
    sessionId,
    goalStatus: "active",
    goalObjective: objective,
    updatedAt: 999,
  });

  let dispatched = false;
  const mockHandle = {
    send: async () => {
      dispatched = true;
    },
  };

  const didContinue = await dispatchAutoGoalContinuation({
    projectKey,
    project: { path: "/workspace", disabled: false },
    ownSessions: [brief],
    inFlight: new Set(),
    autoGoalOn: true,
    handle: mockHandle,
  });

  assert.equal(didContinue, false, "R03: Handback prevents duplicate continuation");
  assert.equal(dispatched, false);
});

test("R04: Two competing observers on same eligible goal; exactly one dispatch", async () => {
  resetZaicodeGoalIntentsForTest();
  const projectKey = "proj_r04";
  const sessionId = "sess_r04";
  const objective = "goal r04";
  const intentId = zaicodeGoalIntentId(projectKey, sessionId, objective);

  registerZaicodeGoalIntent({ projectKey, sessionId, objective, fresh: true });
  noteZaicodeGoalSawRunning(intentId);

  const brief = baseBrief({
    projectKey,
    sessionId,
    goalStatus: "active",
    goalObjective: objective,
    updatedAt: 1000,
  });

  let sendCount = 0;
  const mockHandle = {
    send: async () => {
      sendCount++;
    },
  };

  const [res1, res2] = await Promise.all([
    dispatchAutoGoalContinuation({
      projectKey,
      project: { path: "/workspace", disabled: false },
      ownSessions: [brief],
      inFlight: new Set(),
      autoGoalOn: true,
      handle: mockHandle,
    }),
    dispatchAutoGoalContinuation({
      projectKey,
      project: { path: "/workspace", disabled: false },
      ownSessions: [brief],
      inFlight: new Set(),
      autoGoalOn: true,
      handle: mockHandle,
    }),
  ]);

  const successCount = [res1, res2].filter(Boolean).length;
  assert.equal(successCount, 1, "R04: Only one dispatch succeeds");
  assert.equal(sendCount, 1, "R04: Exactly one command reaches host");
});

test("R05: Recovery claim before authorization check; no leaked recovery claim", async () => {
  clearZaicodeRetrySafety();
  const authRefusedBrief = baseBrief({
    sessionId: "s_r05",
    projectKey: "proj_r05",
    crashCut: true,
    updatedAt: 5555,
    failed: true,
    failure: {
      code: "403_FORBIDDEN",
      reason: "policy_refusal",
      commitProvenance: "NO_OUTPUT",
      durableRecoveryAnchorId: "",
      awaitingToolResultReconciliation: false,
    },
  });

  let dispatched = false;
  const mockHandle = {
    send: async () => {
      dispatched = true;
    },
  };

  const outcome = await dispatchBackgroundRecovery({
    brief: authRefusedBrief,
    projectKey: "proj_r05",
    project: { path: "/workspace", hasSaipen: true, disabled: false },
    allBriefs: [authRefusedBrief],
    inFlight: new Set(),
    handle: mockHandle,
  });

  assert.equal(outcome.action, "blocked");
  assert.equal(dispatched, false);
  assert.equal(
    zaicodeRecoveryClaimed(authRefusedBrief.sessionId, authRefusedBrief.updatedAt),
    false,
    "R05: No leaked recovery claim on authorization refusal",
  );
});

test("R05-B: SAIPEN session without UI goalObjective continues canonically via cc", async () => {
  clearZaicodeRetrySafety();
  const cutoffBrief = baseBrief({
    sessionId: "s_r05_b",
    projectKey: "proj_r05_b",
    crashCut: true,
    updatedAt: 5556,
    goalObjective: null,
  });

  let sentCommand: any = null;
  const mockHandle = {
    send: async (_sid: string, cmd: any) => {
      sentCommand = cmd;
    },
  };

  const outcome = await dispatchBackgroundRecovery({
    brief: cutoffBrief,
    projectKey: "proj_r05_b",
    project: { path: "/workspace", hasSaipen: true, disabled: false },
    allBriefs: [cutoffBrief],
    inFlight: new Set(),
    handle: mockHandle,
  });

  assert.equal(outcome.action, "dispatched");
  assert.deepEqual(sentCommand, { kind: "text", text: "cc" });
});

test("R06: Host unavailable; no phantom RECOVERING state", async () => {
  clearZaicodeRetrySafety();
  const cutoffBrief = baseBrief({
    sessionId: "s_r06",
    crashCut: true,
    updatedAt: 6666,
  });

  const outcome = await dispatchBackgroundRecovery({
    brief: cutoffBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [cutoffBrief],
    inFlight: new Set(),
    handle: null, // Host not available
  });

  assert.equal(outcome.action, "no-handle");
  assert.equal(
    zaicodeRecoveryClaimed(cutoffBrief.sessionId, cutoffBrief.updatedAt),
    false,
    "R06: No claim registered when continue handle is unavailable",
  );
});

test("R07: Recovery send refused by host before acceptance; next valid attempt remains possible", async () => {
  clearZaicodeRetrySafety();
  const cutoffBrief = baseBrief({
    sessionId: "s_r07",
    crashCut: true,
    updatedAt: 7777,
  });

  let shouldFail = true;
  let attempts = 0;
  const mockHandle = {
    send: async () => {
      attempts++;
      if (shouldFail) throw new Error("Host temporary transport rejection");
    },
  };

  // First attempt fails at host send:
  await assert.rejects(
    async () => {
      await dispatchBackgroundRecovery({
        brief: cutoffBrief,
        projectKey: "p1",
        project: { path: "/workspace", disabled: false },
        allBriefs: [cutoffBrief],
        inFlight: new Set(),
        handle: mockHandle,
      });
    },
    /Host temporary transport rejection/,
  );

  assert.equal(
    zaicodeRecoveryClaimed(cutoffBrief.sessionId, cutoffBrief.updatedAt),
    false,
    "R07: Failed host send rolled back recovery claim",
  );

  // Next attempt succeeds:
  shouldFail = false;
  const retryOutcome = await dispatchBackgroundRecovery({
    brief: cutoffBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [cutoffBrief],
    inFlight: new Set(),
    handle: mockHandle,
  });

  assert.equal(retryOutcome.action, "dispatched");
  assert.equal(attempts, 2);
});

test("R08: Host accepted execution; recovery lease remains valid until terminal disposition", async () => {
  clearZaicodeRetrySafety();
  const cutoffBrief = baseBrief({
    sessionId: "s_r08",
    crashCut: true,
    updatedAt: 8888,
  });

  const mockHandle = {
    send: async () => {},
  };

  const outcome = await dispatchBackgroundRecovery({
    brief: cutoffBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [cutoffBrief],
    inFlight: new Set(),
    handle: mockHandle,
  });

  assert.equal(outcome.action, "dispatched");
  assert.equal(
    zaicodeRecoveryClaimed(cutoffBrief.sessionId, cutoffBrief.updatedAt),
    true,
    "R08: Accepted recovery retains claim lease",
  );

  // Subsequent sweep detects existing lease and holds
  const second = await dispatchBackgroundRecovery({
    brief: cutoffBrief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [cutoffBrief],
    inFlight: new Set(),
    handle: mockHandle,
  });
  assert.equal(second.action, "held");
});

test("R09: Authorization-expired structured guard recognized as WAITING_AUTHORIZATION", () => {
  assert.equal(
    isAuthorizationRefusal("guard.recognizedContinueAuthorizationExpired", undefined),
    true,
    "R09: Structured guard code recognized directly",
  );

  const authExpiredBrief = baseBrief({
    sessionId: "s_r09",
    waiting: true,
    failure: baseFailure({
      code: "guard.recognizedContinueAuthorizationExpired",
      reason: "Session authority expired",
    }),
  });

  const status = getZaicodeRecoveryStatus(authExpiredBrief);
  assert.equal(status.status, "WAITING_AUTHORIZATION");
});

test("R10: Auto Goal continuation carries agent_runtime provenance and canonical intent ID", async () => {
  resetZaicodeGoalIntentsForTest();
  const projectKey = "p10";
  const sessionId = "s10";
  const objective = "provenance test";
  const intentId = zaicodeGoalIntentId(projectKey, sessionId, objective);

  registerZaicodeGoalIntent({ projectKey, sessionId, objective, fresh: true });
  noteZaicodeGoalSawRunning(intentId);

  let capturedProvenance: unknown = null;
  const mockHandle = {
    send: async (_sid: string, _cmd: unknown, opts: { inputProvenance?: unknown }) => {
      capturedProvenance = opts.inputProvenance;
    },
  };

  const brief = baseBrief({
    projectKey,
    sessionId,
    goalStatus: "active",
    goalObjective: objective,
    updatedAt: 1000,
  });

  await dispatchAutoGoalContinuation({
    projectKey,
    project: { path: "/workspace", disabled: false },
    ownSessions: [brief],
    inFlight: new Set(),
    autoGoalOn: true,
    handle: mockHandle,
  });

  assert.ok(capturedProvenance !== null);
  const prov = capturedProvenance as { origin: string; source: string; originalUserIntentId: string };
  assert.equal(prov.origin, "agent_runtime", "R10: Origin declared as agent_runtime, never real_user");
  assert.equal(prov.source, "goal_autocontinuation");
  assert.equal(prov.originalUserIntentId, intentId, "R10: Canonical intent ID preserved");
});

test("R11: Supervisor project sweep isolation; failing or hanging project does not starve others", () => {
  assert.ok(PROJECT_SWEEP_TIMEOUT_MS > 0, "R11: Bounded sweep timeout constant exists");

  const blockedProjectBrief = baseBrief({
    sessionId: "s_projA",
    projectKey: "projA",
    failed: true,
    failure: baseFailure({
      code: "insufficient_quota",
      reason: "Rate limited",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const healthyProjectBrief = baseBrief({
    sessionId: "s_projB",
    projectKey: "projB",
    running: false,
    failed: false,
  });

  const allBriefs = [blockedProjectBrief, healthyProjectBrief];
  const classA = classifyZaicodeProjectIdle("projA", allBriefs, false, false, false, null);
  const classB = classifyZaicodeProjectIdle("projB", allBriefs, false, false, false, null);

  assert.ok(classA.state === "WAITING_PROVIDER" || classA.state === "WAITING_QUOTA_RESET");
  assert.equal(classB.state, "DONE");
});

test("R14: Two windows, one goal generation; atomic claim allows only one dispatch", () => {
  resetZaicodeGoalIntentsForTest();
  const intentId = zaicodeGoalIntentId("p14", "s14", "two windows test");
  registerZaicodeGoalIntent({ projectKey: "p14", sessionId: "s14", objective: "two windows test", fresh: true });

  const claim1 = claimZaicodeGoalContinuation(intentId);
  assert.equal(claim1.claimed, true);

  const claim2 = claimZaicodeGoalContinuation(intentId);
  assert.equal(claim2.claimed, false);
  if (!claim2.claimed) {
    assert.match(claim2.reason, /already in flight/);
  }
});

test("R15: Ready SubSAIPEN package while MAIN running produces NO automatic collect", () => {
  const pkg: ZaicodeOutboxPackage = {
    id: "PKG-R15",
    title: "Sec audit",
    status: "ready",
    summary: "Findings",
    producer: "saihunt",
    severity: "high",
    critical: true,
    generation: "gen-r15",
  };

  const outbox: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saihunt"],
    packages: [pkg],
  };

  const runningBrief = baseBrief({ running: true });
  const classification = classifyZaicodeProjectIdle("p1", [runningBrief], false, false, false, outbox);
  assert.equal(classification.state, "PRIMARY_RUNNING");
  assert.equal(classification.collectReady, false);
});

test("R16: MAIN quiescent collects with real host command", async () => {
  const pkg: ZaicodeOutboxPackage = {
    id: "PKG-R16",
    title: "Doc update",
    status: "ready",
    summary: "Update",
    producer: "saiwiki",
    severity: "low",
    critical: false,
    generation: "gen-r16",
  };

  const outbox: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saiwiki"],
    packages: [pkg],
  };

  const idleBrief = baseBrief({ running: false, failed: false });
  const classification = classifyZaicodeProjectIdle("p1", [idleBrief], false, false, false, outbox);
  assert.equal(classification.state, "QUIESCENT_ELIGIBLE");
  assert.equal(classification.collectReady, false, "T-628: OUTBOX readiness is not project work");

  const guard = new ZaicodeOutboxCollectGuard();
  guard.resetForTest();

  const sent: string[] = [];
  const mockHandle = {
    send: async (_sid: string, cmd: { text?: string }) => {
      sent.push(cmd.text ?? "");
    },
  };

  const res = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
    guard,
  });

  assert.deepEqual(res, ["saiwiki"]);
  assert.equal(sent[0], "saipen collect saiwiki");
});

test("R17: Collect host rejection leaves generation available", async () => {
  const pkg: ZaicodeOutboxPackage = {
    id: "PKG-R17",
    title: "Bug fix",
    status: "ready",
    summary: "Patch",
    producer: "saihunt",
    severity: "medium",
    critical: false,
    generation: "gen-r17",
  };

  const outbox: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saihunt"],
    packages: [pkg],
  };

  const guard = new ZaicodeOutboxCollectGuard();
  guard.resetForTest();

  let shouldFail = true;
  const mockHandle = {
    send: async () => {
      if (shouldFail) throw new Error("Host timeout");
    },
  };

  const failedResult = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
    guard,
  });

  assert.deepEqual(failedResult, []);
  assert.equal(guard.isGenerationCollected("workspaceKey", "saihunt", "gen-r17"), false);

  shouldFail = false;
  const successResult = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
    guard,
  });

  assert.deepEqual(successResult, ["saihunt"]);
});

test("R18: Application restart after successful collect; generation is not recollected", async () => {
  const pkg: ZaicodeOutboxPackage = {
    id: "PKG-R18",
    title: "Security patch",
    status: "ready",
    summary: "Fixed CVE",
    producer: "saihunt",
    severity: "high",
    critical: true,
    generation: "gen-r18-durable",
  };

  const outbox: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saihunt"],
    packages: [pkg],
  };

  const guardWindow1 = new ZaicodeOutboxCollectGuard();
  guardWindow1.resetForTest();

  let sendCount = 0;
  const mockHandle = {
    send: async () => {
      sendCount++;
    },
  };

  // Window 1 collects successfully:
  const res1 = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
    guard: guardWindow1,
  });
  assert.deepEqual(res1, ["saihunt"]);
  assert.equal(sendCount, 1);

  // Cold app restart: new guard instance created with clean memory
  const guardWindow2 = new ZaicodeOutboxCollectGuard();
  const res2 = await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox,
    mainSessionId: "s1",
    handle: mockHandle,
    guard: guardWindow2,
  });

  assert.deepEqual(res2, [], "R18: Second instance/window skips already admitted generation");
  assert.equal(sendCount, 1, "R18: Zero duplicate host commands");
});

test("R19: New OUTBOX generation is eligible for fresh collect", async () => {
  const guard = new ZaicodeOutboxCollectGuard();
  guard.resetForTest();

  const pkg1: ZaicodeOutboxPackage = {
    id: "PKG-01",
    title: "Gen 1",
    status: "ready",
    summary: "Summary",
    producer: "saiwiki",
    severity: "low",
    critical: false,
    generation: "gen-alpha",
  };

  const outbox1: ZaicodeSubOutboxSnapshot = {
    workspacePath: "/workspace",
    readError: null,
    counts: { ready: 1, draft: 0, blocked: 0, reviewed: 0, stale: 0, actionable: 1 },
    producers: ["saiwiki"],
    packages: [pkg1],
  };

  let dispatches = 0;
  const mockHandle = {
    send: async () => {
      dispatches++;
    },
  };

  await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox: outbox1,
    mainSessionId: "s1",
    handle: mockHandle,
    guard,
  });
  assert.equal(dispatches, 1);

  // New package with different generation
  const pkg2: ZaicodeOutboxPackage = {
    ...pkg1,
    generation: "gen-beta",
  };
  const outbox2: ZaicodeSubOutboxSnapshot = {
    ...outbox1,
    packages: [pkg2],
  };

  await dispatchCollect({
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    outbox: outbox2,
    mainSessionId: "s1",
    handle: mockHandle,
    guard,
  });
  assert.equal(dispatches, 2, "R19: Genuinely new generation is collected");
});

test("R23: Route cooldown displays authoritative fixed probe time without floating", () => {
  const sessionId = "s_r23";
  const now = 1_000_000;
  const probeAt = resolveAuthoritativeProbeTime(sessionId, 120_000, now);
  assert.equal(probeAt, 1_120_000);

  // 30 seconds later, probe time must NOT float forward to now + 120_000
  const laterProbeAt = resolveAuthoritativeProbeTime(sessionId, 120_000, now + 30_000);
  assert.equal(laterProbeAt, 1_120_000, "R23: Probe time remains fixed across ticks");
});

test("R27: getZaicodeRecoveryStatus projects structured next-at data", () => {
  const brief = baseBrief({
    sessionId: "s_r27",
    failed: true,
    model: "claude-3-7-sonnet",
    failure: baseFailure({
      code: "insufficient_quota",
      reason: "Quota wall",
      commitProvenance: "NO_OUTPUT",
      retryable: false,
    }),
  });

  const status = getZaicodeRecoveryStatus(brief, { now: 50_000 });
  assert.ok(status.status === "WAITING_PROVIDER" || status.status === "WAITING_QUOTA_RESET");
  assert.ok(status.nextProbeTime !== undefined && status.nextProbeTime >= 50_000);
  assert.equal(status.lastFailedRoute, "claude-3-7-sonnet");
});

test("R28: Active Auto Goal session without running execution is NOT false DONE", () => {
  const activeGoalBrief = baseBrief({
    sessionId: "s_r28",
    goalStatus: "active",
    goalObjective: "build feature Z",
    running: false,
    failed: false,
    manuallyStopped: false,
  });

  const status = getZaicodeRecoveryStatus(activeGoalBrief);
  assert.notEqual(status.status, "DONE", "R28: Active canonical work must not project false DONE");
  assert.equal(status.status, "RECOVERING");
  assert.equal(status.workIdentity, "build feature Z");
});

test("R30: Provider cooldown pending survives restart; probe time remains stable", () => {
  const sessionId = "s_r30";
  const probeAt = resolveAuthoritativeProbeTime(sessionId, 120_000, 100_000);
  assert.equal(probeAt, 220_000);

  // Check from a new caller 10 seconds later:
  const retrieved = resolveAuthoritativeProbeTime(sessionId, 120_000, 110_000);
  assert.equal(retrieved, 220_000);
});

// ----------------------------------------------------------------
// P0 Defect 1: Real Provider Probe Verification
// ----------------------------------------------------------------

test("P0 (Defect 1): executeZaicodeProviderProbe fails and preserves quota wall on failed connectivity", async () => {
  const sessionId = "s_probe_fail";
  markZaicodeQuotaWall(sessionId);
  assert.equal(isZaicodeQuotaWall(sessionId), true);

  const route = { comboId: "test-provider", modelId: "test-model" };
  restoreRoute(route);

  const session = baseBrief({
    sessionId,
    failed: true,
    failure: baseFailure({
      providerId: "test-provider",
      modelId: "test-model",
      code: "insufficient_quota",
    }),
  });

  const now = 100_000;
  setPersistedProbeTime(sessionId, now);

  const success = await executeZaicodeProviderProbe(
    session,
    { path: "/workspace" },
    now,
    {
      testConnectivity: async () => ({
        success: false,
        error: { code: "SERVER_UNAVAILABLE", message: "Server connection refused" },
      }),
    },
  );

  assert.equal(success, false);
  // Quota wall MUST be preserved
  assert.equal(isZaicodeQuotaWall(sessionId), true, "quota wall must remain active on probe failure");

  // Next probe scheduled
  const nextProbe = getPersistedProbeTime(sessionId);
  assert.ok(nextProbe !== null && nextProbe > now, "next probe time rescheduled");

  // Probe outcome persisted
  const outcome = getPersistedProbeOutcome(sessionId);
  assert.ok(outcome !== null);
  assert.equal(outcome.success, false);
  assert.equal(outcome.error, "Server connection refused");
});

test("P0 (Defect 1): executeZaicodeProviderProbe succeeds and clears quota wall on confirmed connectivity", async () => {
  const sessionId = "s_probe_success";
  markZaicodeQuotaWall(sessionId);
  assert.equal(isZaicodeQuotaWall(sessionId), true);

  const route = { comboId: "test-provider-ok", modelId: "test-model-ok" };
  restoreRoute(route);

  const session = baseBrief({
    sessionId,
    failed: true,
    failure: baseFailure({
      providerId: "test-provider-ok",
      modelId: "test-model-ok",
      code: "insufficient_quota",
    }),
  });

  const now = 200_000;
  setPersistedProbeTime(sessionId, now);

  const success = await executeZaicodeProviderProbe(
    session,
    { path: "/workspace" },
    now,
    {
      testConnectivity: async () => ({
        success: true,
      }),
    },
  );

  assert.equal(success, true);
  // Quota wall MUST be cleared on confirmed health
  assert.equal(isZaicodeQuotaWall(sessionId), false, "quota wall cleared on probe success");
  assert.equal(getPersistedProbeTime(sessionId), null, "probe schedule cleared");

  // Probe outcome persisted as HEALTHY
  const outcome = getPersistedProbeOutcome(sessionId);
  assert.ok(outcome !== null);
  assert.equal(outcome.success, true);
  assert.equal(outcome.state, "HEALTHY");
});

// ----------------------------------------------------------------
// P0 Defect 2: Fallback Dispatch Safety Verification
// ----------------------------------------------------------------

test("P0 (Defect 2): dispatchBackgroundRecovery fallback switch acquires lease, deterministic command ID, and does not wipe attempts pre-admission", async () => {
  const sessionId = "s_fallback_safety";
  const updatedAt = 50_000;

  clearZaicodeRetrySafety();
  resetZaicodeAutoRetryAttempt(sessionId);
  useZaicodeUiPrefs.setState({ autoRetryMaxAttempts: 3 });
  // Bump attempts to limit (3 attempts)
  bumpZaicodeAutoRetryAttempt(sessionId);
  bumpZaicodeAutoRetryAttempt(sessionId);
  bumpZaicodeAutoRetryAttempt(sessionId);
  assert.equal(zaicodeAutoRetryAttempts(sessionId), 3);

  const brief = baseBrief({
    sessionId,
    updatedAt,
    failed: true,
    model: "account:zai-bad-model",
    failure: baseFailure({
      code: "gateway_timeout",
      commitProvenance: "NO_OUTPUT",
      streamOutputCommitted: false,
      retryable: true,
    }),
  });

  const mockView = {
    providers: [
      {
        providerId: "sairoute",
        models: [{ modelId: "SAIFREN", config: { properties: { supportsToolCall: true } } }],
      },
    ],
  };

  const sentCommands: Array<{ sessionId: string; command: any; options: any }> = [];
  const mockHandle = {
    send: async (id: string, cmd: any, opts: any) => {
      sentCommands.push({ sessionId: id, command: cmd, options: opts });
    },
  };

  const inFlight = new Set<string>();
  const outcome = await dispatchBackgroundRecovery({
    brief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [brief],
    inFlight,
    handle: mockHandle,
    modelSelectionView: mockView,
  });

  assert.equal(outcome.action, "dispatched");
  assert.equal(sentCommands.length, 1);
  const sent = sentCommands[0]!;
  assert.equal(
    sent.options.commandId,
    `fallback-switch-${sessionId}-${updatedAt}-sairoute-SAIFREN`,
    "deterministic command ID required",
  );
  assert.equal(sent.options.modelSelection?.providerId, "sairoute");
  assert.equal(sent.options.modelSelection?.modelId, "SAIFREN");
  assert.equal(typeof sent.options.canDispatch, "function");
});

test("P0 (Defect 2): dispatchBackgroundRecovery fallback switch releases lease and preserves attempts if send throws", async () => {
  const sessionId = "s_fallback_throw";
  const updatedAt = 60_000;

  clearZaicodeRetrySafety();
  resetZaicodeAutoRetryAttempt(sessionId);
  useZaicodeUiPrefs.setState({ autoRetryMaxAttempts: 3 });
  bumpZaicodeAutoRetryAttempt(sessionId);
  bumpZaicodeAutoRetryAttempt(sessionId);
  bumpZaicodeAutoRetryAttempt(sessionId);
  assert.equal(zaicodeAutoRetryAttempts(sessionId), 3);

  const brief = baseBrief({
    sessionId,
    updatedAt,
    failed: true,
    model: "account:zai-bad-model",
    failure: baseFailure({
      code: "gateway_timeout",
      commitProvenance: "NO_OUTPUT",
      streamOutputCommitted: false,
      retryable: true,
    }),
  });

  const mockView = {
    providers: [
      {
        providerId: "sairoute",
        models: [{ modelId: "SAIFREN", config: { properties: { supportsToolCall: true } } }],
      },
    ],
  };

  const mockHandle = {
    send: async () => {
      throw new Error("Network offline during fallback switch");
    },
  };

  const inFlight = new Set<string>();
  const outcome = await dispatchBackgroundRecovery({
    brief,
    projectKey: "p1",
    project: { path: "/workspace", disabled: false },
    allBriefs: [brief],
    inFlight,
    handle: mockHandle,
    modelSelectionView: mockView,
  });

  assert.equal(outcome.action, "held");
  // Recovery claim must be released so next attempt can recover
  assert.equal(zaicodeRecoveryClaimed(sessionId, updatedAt), false);
  // Attempts must NOT be wiped pre-admission
  assert.equal(zaicodeAutoRetryAttempts(sessionId), 3);
});
