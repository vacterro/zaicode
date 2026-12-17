import assert from "node:assert/strict";
import { test } from "node:test";
import { NATIVE_HANDLERS } from "../src/zcode-protocol-v4/commands/handlers/index.js";
import { applyGoalCommand, V4GoalCompactRejectedError } from "../src/zcode-protocol-v4/commands/handlers/goal-compact.js";

// T49: a crash cut the goal's run, so the runtime parked the goal (paused, origin
// system). The automatic recovery that takes it up again used to write a NEW goal
// generation: a new target id, the accounting and the budget reset, the goal the
// operator set replaced by a copy. It is the same goal going on, as the
// operator's `cc` and the parked-goal watch already treat it. A goal the operator
// paused stays paused for every automatic command.

const SESSION = "s-1";
const OBJECTIVE = "ship the widget";

const AUTOMATIC = {
  origin: "agent_runtime",
  source: "background_automation",
  producerId: "zaicode-crash-resume",
  recoveryTargetId: "t-A",
  originalUserIntentId: `p::${SESSION}::${OBJECTIVE}`,
  goalIntentId: `p::${SESSION}::${OBJECTIVE}`,
};

function goalRow(status: string, pauseOrigin: string | null): any {
  return {
    sessionID: SESSION,
    targetID: "t-A",
    objective: OBJECTIVE,
    summaryTitle: null,
    status,
    pauseOrigin,
    tokenBudget: 50_000,
    tokensUsed: 1_234,
    timeUsedSeconds: 77,
    time: { created: 111, updated: 222 },
  };
}

function subject(goal: any): any {
  const counters = { setTarget: 0, router: 0, mutation: 0 };
  const statusWrites: any[] = [];
  const mutations: string[] = [];
  const record: any = {
    app: {
      sessionId: SESSION,
      getMode: () => "build",
      getModel: () => "fixture:model",
      runtime: {
        getPlanEnabled: () => false,
        getSessionModelSelection: () => ({ providerId: "fixture", modelId: "model" }),
        setExecutionState: async () => undefined,
        acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
        releaseForegroundPromotionLease: () => undefined,
        hasActiveOrQueuedTurnWork: () => false,
      },
      readTarget: async () => goal,
      readLatestHumanIngress: async () => null,
      setTarget: async (input: any) => {
        counters.setTarget += 1;
        goal = { ...goal, targetID: "t-B", objective: input.objective, status: "active", pauseOrigin: null, tokensUsed: 0, timeUsedSeconds: 0 };
        return goal;
      },
      updateTargetStatus: async (status: string, origin?: string, expectation?: any) => {
        statusWrites.push({ status, origin, expectation });
        if (record.app.casLoses) return null;
        goal = { ...goal, status, pauseOrigin: status === "paused" ? origin ?? null : null };
        return goal;
      },
      continueActiveTarget: async () => {
        counters.router += 1;
        return null;
      },
    },
    workspace: { workspacePath: "V:/fixture" },
    persistence: "immediate",
    traceContext: { traceId: "trace-1" },
  };
  const host: any = {
    getRecord: (id: string) => (id === SESSION ? record : undefined),
    getQueueItem: () => null,
    getQueueLength: () => 0,
    getInputRoutingMode: () => "startNow",
    ensureModelReady: async () => undefined,
    afterLegacyStateMutation: async (_record: unknown, reason: string) => {
      counters.mutation += 1;
      mutations.push(reason);
    },
  };
  return { counters, statusWrites, mutations, record, host, goal: () => goal };
}

function send(s: any, commandId: string, declared?: object, text = OBJECTIVE): Promise<unknown> {
  return (NATIVE_HANDLERS as any).sendGoalCommand(s.host, {
    commandId,
    clientId: "c-1",
    sessionId: SESSION,
    type: "sendGoalCommand",
    payload: {
      text,
      displayText: `/goal ${text}`,
      heldQueueDisposition: "keepQueueAndSend",
      idleOnly: true,
      ...(declared ? { inputProvenance: declared } : {}),
    },
    issuedAt: 1,
  });
}

async function waitForRouter(counters: { router: number }): Promise<void> {
  for (let i = 0; i < 200 && counters.router === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function caught(promise: Promise<unknown>): Promise<any> {
  return await promise.then(
    () => null,
    (error: unknown) => error,
  );
}

test("T49.1: an automatic recovery takes the goal the runtime parked up again in place", async () => {
  const s = subject(goalRow("paused", "system"));
  await send(s, "auto-recover-s-1-9", AUTOMATIC);
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 0, "no new goal generation is written");
  assert.equal(s.goal().targetID, "t-A", "the same goal goes on");
  assert.equal(s.goal().status, "active");
  assert.equal(s.goal().tokensUsed, 1_234, "its accounting is kept");
  assert.equal(s.goal().timeUsedSeconds, 77);
  assert.equal(s.goal().tokenBudget, 50_000, "its budget is kept");
  assert.deepEqual(s.statusWrites, [
    { status: "active", origin: undefined, expectation: { targetID: "t-A", status: "paused", updatedAt: 222 } },
  ], "one compare-and-apply resume of the generation the command was decided against");
  assert.equal(s.counters.router, 1, "the goal runs once");
  assert.equal(s.mutations[0], "goal_resumed");
});

test("T49.2: a goal the operator paused stays paused for an automatic command", async () => {
  const s = subject(goalRow("paused", "operator"));
  const error = await caught(send(s, "auto-recover-s-1-9", AUTOMATIC));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalPausedByOperator");
  assert.equal(s.counters.setTarget, 0);
  assert.deepEqual(s.statusWrites, []);
  assert.equal(s.goal().status, "paused");
  assert.equal(s.counters.router, 0, "nothing runs");
});

test("T49.3: a paused goal that names no origin is not the runtime's to take up", async () => {
  const s = subject(goalRow("paused", null));
  const error = await caught(send(s, "auto-recover-s-1-9", AUTOMATIC));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalPausedByOperator");
  assert.equal(s.counters.router, 0);
});

test("T49.4: the resume refuses when the goal changed under it, and nothing runs", async () => {
  const s = subject(goalRow("paused", "system"));
  s.record.app.casLoses = true;
  const error = await caught(send(s, "auto-recover-s-1-9", AUTOMATIC));
  assert.ok(error instanceof V4GoalCompactRejectedError, `expected refusal, got ${String(error)}`);
  assert.equal(error.reasonCode, "guard.goalGenerationTerminal");
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.counters.router, 0);
});

test("T49.5: an operator's own /goal still writes a new generation", async () => {
  const s = subject(goalRow("paused", "system"));
  await send(s, "operator-goal-1");
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 1);
  assert.equal(s.goal().targetID, "t-B");
  assert.equal(s.mutations[0], "goal_replaced");
});

for (const producerId of ["zaicode-crash-resume", "zaicode-turn-retry-watch", "zaicode-replay-recovery", "zaicode-background-supervisor"]) {
  for (const [label, row, objective, recoveryTargetId] of [
    ["different objective", goalRow("paused", "system"), "other", "t-A"],
    ["operator replaced the target after planning with identical text", { ...goalRow("active", null), targetID: "t-B" }, OBJECTIVE, "t-A"],
    ["target deleted", null, OBJECTIVE, "t-A"],
    ["legacy unbound plan", goalRow("paused", "system"), OBJECTIVE, undefined],
  ] as const) {
    test(`T49.6: ${producerId} refuses ${label}`, async () => {
      const s = subject(row);
      const error = await caught(send(s, "auto-recover-s-1-9", { ...AUTOMATIC, producerId, recoveryTargetId }, objective));
      assert.equal(error?.reasonCode, "guard.goalGenerationTerminal");
      assert.deepEqual(s.statusWrites, []);
      assert.equal(s.counters.setTarget, 0);
      assert.equal(s.counters.router, 0);
    });
  }
}

test("T49.7: a recovery takes up an active goal nothing runs (the crash came between two turns)", async () => {
  const s = subject(goalRow("active", null));
  await send(s, "auto-recover-s-1-9", AUTOMATIC);
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.goal().targetID, "t-A");
  assert.equal(s.goal().tokensUsed, 1_234);
  assert.equal(s.counters.router, 1);
});

test("T49.8: an idle re-dispatch of an active goal stays a no-op (T-558)", async () => {
  const s = subject(goalRow("active", null));
  const error = await caught(send(s, "auto-goal:s-1:9", { ...AUTOMATIC, source: "goal_autocontinuation" }));
  assert.equal(error?.reasonCode, "goal.automaticAlreadyOwned");
  assert.deepEqual(s.statusWrites, []);
  assert.equal(s.counters.router, 0);
});

test("T49.9: the operator's send-now of an automatic item takes up the goal they paused", async () => {
  const s = subject(goalRow("paused", "operator"));
  await applyGoalCommand(s.host, s.record, {
    inputId: "queued-1",
    objective: OBJECTIVE,
    heldQueueDisposition: "keepQueueAndSend",
    heldQueuePromotion: true,
    intent: { provenance: { ...AUTOMATIC, source: "queue_promotion", sourceCommandId: "queued-1", humanAuthored: false, goalGenerationId: "t-A", goalGenerationStatus: "active" } } as any,
  });
  await waitForRouter(s.counters);
  assert.equal(s.counters.setTarget, 0);
  assert.equal(s.goal().targetID, "t-A");
  assert.equal(s.goal().status, "active");
  assert.equal(s.counters.router, 1);
});
