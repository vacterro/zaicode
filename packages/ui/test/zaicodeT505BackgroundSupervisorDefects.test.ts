import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyZaicodeProjectIdle,
  dispatchBackgroundRecovery,
  dispatchCollect,
  dispatchQueueRetry,
  dispatchAutoGoalContinuation,
  getZaicodeRecoveryStatus,
} from "../src/zaicode/zaicodeBackgroundSupervisor.js";
import type { ZaicodeOutboxPackage } from "../src/zaicode/zaicodeSubOutbox.js";
import type { ZaicodeSessionBrief, ZaicodeSessionFailureBrief } from "../src/zaicode/zaicodeSessionBrief.js";
import type { ZaicodeSubOutboxSnapshot } from "../src/zaicode/useZaicodeSubOutbox.js";
import { clearZaicodeRetrySafety } from "../src/zaicode/zaicodeRetrySafety.js";
import { noteZaicodeGoalHandback } from "../src/zaicode/zaicodeGoalSupervisor.js";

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

  const intentId = "s_goal_handback::cc all";
  noteZaicodeGoalHandback(intentId, {
    kind: "RESTATE_AND_STOP",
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
  assert.equal(classification.collectReady, true);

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
