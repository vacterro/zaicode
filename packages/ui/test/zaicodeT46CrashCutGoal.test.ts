import assert from "node:assert/strict";
import { test } from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";
import { unionCommittedAndLiveSessionRows } from "../src/zaicode/zaicodeSidebarPrefs.js";
import { zaicodeSessionBriefOf } from "../src/zaicode/zaicodeContinue.js";
import { planZaicodeCrashResume } from "../src/zaicode/zaicodeCrashResume.js";
import { isZaicodeCutOffForRecovery } from "../src/zaicode/zaicodeTurnRetryWatch.js";

// T46: after a crash the sessions-index sends the session's summary, which knows its
// last activity but not its goal or model: those live in tasks-index. The live row is
// the fresher one, and taken whole it dropped the goal, so a goal cut off by a crash
// read as a session with no goal and nothing continued it.
const workspacePath = "V:/t46/project";
const key = workspacePath;
const goal = {
  sessionID: "sess-cut",
  targetID: "target-cut",
  objective: "ACC-GOAL finish the fixture",
  summaryTitle: null,
  status: "active",
  tokenBudget: null,
  tokensUsed: 0,
  timeUsedSeconds: 30,
  time: { created: 1000, updated: 2000 },
} as const;

const committed = attachTaskListRowActivity(
  { taskId: "sess-cut", workspacePath, title: "ACC-SETUP hello", updatedAt: 2000, model: "stub/SAIFREN", target: goal } as ZCodeTaskMeta,
  { phase: "completedSuccess", lastActivityAt: 2000, hasBackgroundWork: false },
);
// What mapSessionSummaryToTaskMeta makes of the summary after a restart: no goal, no model.
const live = attachTaskListRowActivity(
  { taskId: "sess-cut", workspacePath, title: "ACC-SETUP hello", updatedAt: 5000, status: "completed" } as ZCodeTaskMeta,
  { phase: "completedSuccess", lastActivityAt: 5000, hasBackgroundWork: false },
);

test("T46: the fresher live row keeps the session's goal and model from tasks-index", () => {
  const [row] = unionCommittedAndLiveSessionRows([committed], [live], key, 6000, true);
  assert.equal(row?.updatedAt, 5000, "the live row still wins on activity");
  assert.deepEqual(row?.target, goal);
  assert.equal(row?.model, "stub/SAIFREN");
});

test("T46: a goal cut off by a crash is continued after the restart", () => {
  const rows = unionCommittedAndLiveSessionRows([committed], [live], key, 6000, true);
  const briefs = rows.map((row) => zaicodeSessionBriefOf(row, key, { workspacePath }));
  assert.equal(briefs[0]?.goalStatus, "active");
  assert.equal(briefs[0]?.crashCut, true);
  const steps = planZaicodeCrashResume(briefs, () => ({ hasSaipen: false, disabled: false }), 6000, 12);
  assert.deepEqual(steps.map((step) => step.command), [{ kind: "goal", objective: "ACC-GOAL finish the fixture" }]);
});

test("T46: a goal the live summary does carry is not overwritten by tasks-index", () => {
  const ended = { ...goal, status: "complete" } as const;
  const withGoal = attachTaskListRowActivity(
    { taskId: "sess-cut", workspacePath, updatedAt: 5000, target: ended, model: "stub/OTHER" } as ZCodeTaskMeta,
    { phase: "completedSuccess", lastActivityAt: 5000, hasBackgroundWork: false },
  );
  const [row] = unionCommittedAndLiveSessionRows([committed], [withGoal], key, 6000, true);
  assert.equal(row?.target?.status, "complete");
  assert.equal(row?.model, "stub/OTHER");
});

test("T46: a newer committed row still wins whole", () => {
  const older = attachTaskListRowActivity(
    { taskId: "sess-cut", workspacePath, updatedAt: 1500 } as ZCodeTaskMeta,
    { phase: "running", lastActivityAt: 1500, hasBackgroundWork: false },
  );
  const [row] = unionCommittedAndLiveSessionRows([committed], [older], key, 6000, true);
  assert.equal(row, committed);
});

test("T46: a paused goal is parked, not cut off: no autonomous recovery takes it up", () => {
  const paused = attachTaskListRowActivity(
    { taskId: "sess-park", workspacePath, updatedAt: 2000, target: { ...goal, sessionID: "sess-park", status: "paused" } } as ZCodeTaskMeta,
    { phase: "completedSuccess", lastActivityAt: 2000, hasBackgroundWork: false },
  );
  const parked = zaicodeSessionBriefOf(paused, key, { workspacePath });
  assert.equal(parked.interrupted, true, "still listed apart as unfinished");
  assert.equal(isZaicodeCutOffForRecovery(parked), false);
  assert.deepEqual(planZaicodeCrashResume([parked], () => ({ hasSaipen: false, disabled: false }), 6000, 12), []);
  const [cut] = unionCommittedAndLiveSessionRows([committed], [live], key, 6000, true)
    .map((row) => zaicodeSessionBriefOf(row, key, { workspacePath }));
  assert.equal(isZaicodeCutOffForRecovery(cut!), true, "an active goal cut off by a crash is recovered");
});

// Every summary the runtime published carries a liveness receipt, a clean end included.
const receipt = (orphaned: boolean) => ({
  ownerId: "runtime",
  released: false,
  observedAt: Date.now(),
  validUntil: Date.now() + 120_000,
  background: [],
  orphaned,
  unconfirmed: false,
});
const parkedAfter = (phase: "completedSuccess" | "completedInterrupted", orphaned: boolean) =>
  zaicodeSessionBriefOf(
    attachTaskListRowActivity(
      { taskId: "sess-park", workspacePath, updatedAt: 5000, status: "completed", target: { ...goal, sessionID: "sess-park", status: "paused" } } as ZCodeTaskMeta,
      { phase, lastActivityAt: 5000, hasBackgroundWork: false, executionLiveness: receipt(orphaned), livenessReceivedAt: Date.now() },
    ),
    key,
    { workspacePath },
  );

test("T46: a goal a blocked verdict parked is not taken for a crash because its session has a liveness receipt", () => {
  const parked = parkedAfter("completedSuccess", false);
  assert.equal(parked.crashCut, false, "the turn ended cleanly; the goal's pause is no evidence of a crash");
  assert.equal(isZaicodeCutOffForRecovery(parked), false);
  assert.deepEqual(planZaicodeCrashResume([parked], () => ({ hasSaipen: false, disabled: false }), 6000, 12), []);
});

test("T46: a goal the start parked after a crash is still continued: the replayed turn was orphaned", () => {
  const cut = parkedAfter("completedInterrupted", true);
  assert.equal(cut.crashCut, true);
  assert.equal(isZaicodeCutOffForRecovery(cut), true);
  assert.deepEqual(
    planZaicodeCrashResume([cut], () => ({ hasSaipen: false, disabled: false }), 6000, 12).map((step) => step.command),
    [{ kind: "goal", objective: "ACC-GOAL finish the fixture" }],
  );
});
