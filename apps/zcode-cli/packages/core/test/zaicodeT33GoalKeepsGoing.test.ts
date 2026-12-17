import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatGoalContinuationPrompt } from "../src/runtime/deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../src/runtime/deps.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  GOAL_AUTOMATIC_CONTINUATION_LIMIT,
  applyGoalCompletionVerdict,
  goalVerdictContinues,
} from "../src/runtime/methods/target-completion-application.js";
import {
  continuationPromptVerification,
  goalContinuationEnds,
} from "../src/runtime/methods/target-continuation-verdict.js";

// T33: "/goal" goals stopped every few minutes. Live log, 2026-12-17: every stop was
// "Goal continuation skipped after verifier failed without next action" -- the
// verifier request was cancelled at its 120 s timeout, or SAIPEN could not be read --
// while the goal itself stayed active. An undecided check is not a reason to stop.

const goal = {
  sessionID: "sess_t33", targetID: "goal_t33", objective: "ship the release", summaryTitle: null, status: "active",
  tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, time: { created: 1, updated: 2 },
} as SessionGoal;

const TIMED_OUT: GoalCompletionVerificationOutput = {
  disposition: "invalid_or_unverified", passed: false, reason: "Completion verifier request failed: Model request was cancelled.",
};
const NO_SAIPEN: GoalCompletionVerificationOutput = {
  disposition: "invalid_or_unverified", passed: false, reason: "UNVERIFIED: SAIPEN could not be read (no snapshot). The goal is not marked complete.",
};
const CONTINUE: GoalCompletionVerificationOutput = { disposition: "continue", passed: false, reason: "1 open", nextAction: "Fix it" };

test("T33: an undecided check continues the goal; only completion and a blocked verdict end it", () => {
  assert.equal(goalVerdictContinues(TIMED_OUT), true, "pre-fix: a verifier timeout ended the goal");
  assert.equal(goalVerdictContinues(NO_SAIPEN), true);
  assert.equal(goalVerdictContinues({ passed: false, reason: "no JSON" }), true);
  assert.equal(goalVerdictContinues(CONTINUE), true);
  assert.equal(goalVerdictContinues({ disposition: "complete", passed: true, reason: "done" }), false);
  assert.equal(goalVerdictContinues({ disposition: "blocked_human", passed: false, reason: "operator" }), false);
  assert.equal(goalVerdictContinues({ disposition: "blocked_external", passed: false, reason: "service" }), false);
});

test("T33: the continuation prompt names the next step and why the check could not decide", () => {
  const prompt = formatGoalContinuationPrompt(goal, continuationPromptVerification(TIMED_OUT));
  assert.match(prompt, /Take the next concrete step toward the goal and verify it yourself/);
  assert.match(prompt, /Model request was cancelled/);
  assert.equal(continuationPromptVerification(CONTINUE), CONTINUE, "a real next action is passed through");
  assert.equal(continuationPromptVerification(undefined), undefined);
  assert.equal(TIMED_OUT.nextAction, undefined, "the persisted verdict is never given a next action");
});

test("T33: the continuation command ends only on a blocked verdict and logs why", () => {
  const logged: Array<{ level: string; event: unknown }> = [];
  const logger = {
    info: (_m: string, c: { event?: unknown }) => logged.push({ level: "info", event: c.event }),
    warn: (_m: string, c: { event?: unknown }) => logged.push({ level: "warn", event: c.event }),
  };
  const runtime = { logger } as unknown as Pick<AgentRuntimeInternal, "logger">;
  const trace = { traceId: "t33", spanId: "s33" } as never;
  const ends = (verification: GoalCompletionVerificationOutput) =>
    goalContinuationEnds(runtime, trace, { target: { targetID: "goal_t33" }, verification });
  assert.equal(ends(TIMED_OUT), false, "pre-fix: a verifier timeout ended the continuation");
  assert.equal(ends(NO_SAIPEN), false);
  assert.equal(ends(CONTINUE), false);
  assert.equal(ends({ disposition: "blocked_human", passed: false, reason: "operator" }), true);
  assert.deepEqual(logged, [
    { level: "warn", event: "target.continuation.undecided_check" },
    { level: "warn", event: "target.continuation.undecided_check" },
    { level: "info", event: "target.continuation.skipped_blocked" },
  ]);
});

function harness(root: string, timelineIteration = 0) {
  const entries: Array<{ message: unknown }> = [];
  const seen = { status: "active", events: [] as GoalCompletionVerificationOutput[] };
  let call = 0;
  const runtime = {
    config: { resolveSourceFingerprint: () => "content:a", resolveSaipenProgressStamp: () => "goal:active" },
    workspaceRoot: root, workingDirectory: root, sessionId: "sess_t33",
    messageHistory: { borrowReadOnlyRuntimeEntries: () => entries },
    logger: { info: () => {}, warn: () => {} },
    rebuildProjection: async () => ({
      targetCompletionVerificationTimeline: timelineIteration
        ? [{ targetId: goal.targetID, goalIteration: timelineIteration }]
        : [],
    }),
    createEvent: (_type: string, payload: { verification: GoalCompletionVerificationOutput }) => payload,
    appendEvent: async (payload: { verification: GoalCompletionVerificationOutput }) => { seen.events.push(payload.verification); },
    readSessionTargetForContext: async () => ({ ...goal, status: seen.status }),
    recordTargetChanged: async () => {},
    sessionStore: { updateTargetStatus: async (input: { status: string }) => { seen.status = input.status; return { ...goal, status: input.status }; } },
  } as unknown as AgentRuntimeInternal;
  const turn = async (command: string, verification: GoalCompletionVerificationOutput, tool = "Bash") => {
    const id = `call_${++call}`;
    entries.push({ message: { role: "user", content: "Continue the goal" } });
    entries.push({ message: { role: "assistant", content: "", toolCalls: [{ id, name: tool, input: { command } }] } });
    entries.push({ message: { role: "tool", toolCallId: id, toolName: tool, content: command, isError: false } });
    return (await applyGoalCompletionVerdict.call(runtime, { target: goal, traceContext: {} as never, verification })).verification;
  };
  return { seen, turn };
}

async function inWorkspace(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t33-"));
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "format"), "saipen-rebirth 1\n");
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("T33: undecided checks still end a goal that makes no progress (the T-825 stall guard counts them)", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    let last = TIMED_OUT;
    let turns = 0;
    while (goalVerdictContinues(last) && turns < 50) {
      last = await turn("Get-Process battlezone2", TIMED_OUT);
      turns += 1;
    }
    assert.equal(turns, 6, "the first run and five repeats, exactly as with a real next action");
    assert.equal(last.disposition, "blocked_human");
    assert.equal(seen.status, "paused");
  });
});

test("T33: a goal that keeps working runs on undecided checks", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    for (let index = 0; index < 40; index += 1) {
      // Every step edits the source: the progress the stall guard accepts as proof.
      const applied = await turn(`src/step${index}.rs`, NO_SAIPEN, "Edit");
      assert.equal(goalVerdictContinues(applied), true, `turn ${index} must continue`);
    }
    assert.equal(seen.status, "active");
  });
});

test(`T33: a goal parks at its ceiling of ${GOAL_AUTOMATIC_CONTINUATION_LIMIT} automatic continuations, not before`, async () => {
  assert.equal(GOAL_AUTOMATIC_CONTINUATION_LIMIT, 10_000);
  await inWorkspace(async (root) => {
    const below = harness(root, GOAL_AUTOMATIC_CONTINUATION_LIMIT - 1);
    assert.equal(goalVerdictContinues(await below.turn("cargo build", CONTINUE)), true);
    assert.equal(below.seen.status, "active");

    const at = harness(root, GOAL_AUTOMATIC_CONTINUATION_LIMIT);
    const parked = await at.turn("cargo build --release", CONTINUE);
    assert.equal(parked.disposition, "blocked_human");
    assert.equal(parked.nextAction, undefined);
    assert.match(parked.reason, /reached its limit of 10000 automatic continuations/);
    assert.equal(at.seen.status, "paused", "parked, never completed: the goal stays open");
    assert.equal(at.seen.events.at(-1)?.disposition, "blocked_human", "the operator sees why it stopped");
  });
});
