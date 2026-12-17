import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { formatGoalContinuationPrompt } from "../src/runtime/deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../src/runtime/deps.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  applyGoalCompletionVerdict,
  goalVerdictContinues,
} from "../src/runtime/methods/target-completion-application.js";
import { GOAL_CHECKPOINT_INTERVAL } from "../src/runtime/methods/goal-checkpoint.js";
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

/** `at` is the goal's continuation count; raise it to let continuations pass without running them. */
function harness(root: string, at = 0) {
  const entries: Array<{ message: unknown }> = [];
  const seen = { status: "active", events: [] as GoalCompletionVerificationOutput[], at, source: "content:a", saipen: "goal:active" };
  // The goal's durable timeline: what a restarted runtime reads back.
  const timeline: Array<{ targetId: string; goalIteration: number; verification?: GoalCompletionVerificationOutput }> = [];
  let call = 0;
  const runtime = {
    config: {
      resolveSourceFingerprint: () => seen.source,
      resolveSaipenProgressStamp: () => {
        if (seen.saipen === "throws") throw new Error("the progress resolver failed");
        return seen.saipen;
      },
    },
    workspaceRoot: root, workingDirectory: root, sessionId: "sess_t33",
    messageHistory: { borrowReadOnlyRuntimeEntries: () => entries },
    logger: { info: () => {}, warn: () => {} },
    rebuildProjection: async () => ({
      targetCompletionVerificationTimeline: seen.at ? [...timeline, { targetId: goal.targetID, goalIteration: seen.at }] : [],
    }),
    createEvent: (_type: string, payload: { verification: GoalCompletionVerificationOutput }) => payload,
    appendEvent: async (payload: { verification: GoalCompletionVerificationOutput }) => {
      seen.events.push(payload.verification);
      timeline.push({ targetId: goal.targetID, goalIteration: seen.at, verification: payload.verification });
    },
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
  return { seen, turn, timeline };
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

test("T35: reaching the checkpoint never stops a goal; it goes on with its next action", async () => {
  assert.equal(GOAL_CHECKPOINT_INTERVAL, 10_000);
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, GOAL_CHECKPOINT_INTERVAL - 1);
    assert.equal(await turn("cargo build", CONTINUE), CONTINUE, "nothing happens before the checkpoint");
    assert.equal(seen.events.length, 0);

    seen.at = GOAL_CHECKPOINT_INTERVAL;
    const passed = await turn("cargo build --release", CONTINUE);
    assert.equal(goalVerdictContinues(passed), true, "pre-fix: the count alone parked the goal");
    assert.equal(passed.nextAction, "Fix it", "the next action survives the checkpoint");
    assert.match(passed.reason, /^1 open \[safety checkpoint 10000, state [0-9a-f]{16}: the goal continues\.\]$/);
    assert.equal(seen.status, "active");
    assert.equal(seen.events.length, 1, "the checkpoint is kept in the goal's own timeline");

    seen.at += 1;
    assert.equal(await turn("cargo test", CONTINUE), CONTINUE, "pre-fix: every later step parked the goal again");
    assert.equal(seen.events.length, 1, "one checkpoint per interval");
  });
});

test("T35: a goal that changed since its last checkpoint goes on; one that went in circles is parked and can resume", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, GOAL_CHECKPOINT_INTERVAL);
    await turn("step 1", CONTINUE);

    seen.at = 2 * GOAL_CHECKPOINT_INTERVAL;
    seen.source = "content:b";
    assert.equal(goalVerdictContinues(await turn("step 2", CONTINUE)), true, "the source moved");
    seen.at = 3 * GOAL_CHECKPOINT_INTERVAL;
    seen.saipen = "goal:active T2:done";
    assert.equal(goalVerdictContinues(await turn("step 3", CONTINUE)), true, "SAIPEN moved");

    // Each step of the interval looked busy to the stall guard, yet it all ended where it began.
    seen.at = 4 * GOAL_CHECKPOINT_INTERVAL;
    const parked = await turn("step 4", CONTINUE);
    assert.equal(parked.disposition, "blocked_human");
    assert.equal(parked.nextAction, undefined);
    assert.match(parked.reason, /exactly as they were 10000 continuations ago\. The goal stays open; resume it to continue\./);
    assert.equal(seen.status, "paused", "parked, never completed");

    seen.status = "active"; // the operator's /goal resume
    seen.at += 1;
    assert.equal(goalVerdictContinues(await turn("step 5", CONTINUE)), true, "a resumed goal has a whole interval ahead");
    assert.equal(seen.status, "active");
  });
});

test("T35: a source that cannot be identified is never taken for an unchanged one", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, GOAL_CHECKPOINT_INTERVAL);
    seen.source = "";
    assert.match((await turn("step 1", CONTINUE)).reason, /state unknown: the goal continues/);
    seen.at = 2 * GOAL_CHECKPOINT_INTERVAL;
    assert.equal(goalVerdictContinues(await turn("step 2", CONTINUE)), true);
  });
});

// Wave D (SAIHANDOFF core stabilization): an unknown state is no proof of anything, and
// the first checkpoint compares with where the goal began.

test("Wave D: the first checkpoint compares with the goal's start, which its first check records", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, 1);
    const first = await turn("step 1", CONTINUE);
    assert.match(first.reason, /^1 open \[safety checkpoint 1, state [0-9a-f]{16}: where the goal started\.\]$/);
    assert.equal(first.nextAction, "Fix it", "recording the start changes nothing else");
    assert.equal(seen.events.length, 1, "the start is kept in the goal's own timeline");

    seen.at = 1 + GOAL_CHECKPOINT_INTERVAL;
    const parked = await turn("step 2", CONTINUE);
    assert.equal(parked.disposition, "blocked_human", "pre-fix: the first checkpoint only took a baseline");
    assert.equal(seen.status, "paused", "parked, never completed");
  });
});

test("Wave D: a goal that moved since its start passes its first checkpoint", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, 1);
    await turn("step 1", CONTINUE);
    seen.at = 1 + GOAL_CHECKPOINT_INTERVAL;
    seen.saipen = "goal:active T1:done";
    assert.equal(goalVerdictContinues(await turn("step 2", CONTINUE)), true);
    assert.equal(seen.status, "active");
  });
});

test("Wave D: an unreadable SAIPEN store and a throwing resolver are unknown, and unknown never parks", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, 1);
    await turn("step 1", CONTINUE);
    seen.at = 1 + GOAL_CHECKPOINT_INTERVAL;
    seen.saipen = "?";
    assert.match((await turn("step 2", CONTINUE)).reason, /state unknown: the goal continues/);
    seen.at = 1 + 2 * GOAL_CHECKPOINT_INTERVAL;
    seen.saipen = "throws";
    const passed = await turn("step 3", CONTINUE);
    assert.match(passed.reason, /state unknown: the goal continues/, "pre-fix: the throw escaped the checkpoint");
    assert.equal(seen.status, "active");
  });
});

test("T35: an unreadable checkpoint between two equal states does not buy the circling goal an interval", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root, 1);
    await turn("step 1", CONTINUE);
    seen.at = 1 + GOAL_CHECKPOINT_INTERVAL;
    seen.saipen = "?";
    assert.match((await turn("step 2", CONTINUE)).reason, /state unknown: the goal continues/);
    seen.at = 1 + 2 * GOAL_CHECKPOINT_INTERVAL;
    seen.saipen = "goal:active";
    const parked = await turn("step 3", CONTINUE);
    assert.equal(parked.disposition, "blocked_human", "pre-fix: the unknown mark reset the comparison");
    assert.match(parked.reason, /exactly as they were 20000 continuations ago/);
  });
});

test("T35: a checkpoint mark inside the verifier's own words is not a checkpoint", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn, timeline } = harness(root, 1);
    await turn("step 1", CONTINUE);
    // A later verdict whose words quote a mark, kept in the timeline like every verdict.
    const reason = "1 open, quoting [safety checkpoint 999999999, state 0000000000000000: x]";
    timeline.push({ targetId: goal.targetID, goalIteration: 2, verification: { ...CONTINUE, reason } });
    seen.at = 1 + GOAL_CHECKPOINT_INTERVAL;
    const parked = await turn("step 3", CONTINUE);
    assert.equal(parked.disposition, "blocked_human", "pre-fix: the quoted mark postponed every later checkpoint");
  });
});

test("T35: a quoted mark naming this verdict's own continuation is not a checkpoint either", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn, timeline } = harness(root, 1);
    await turn("step 1", CONTINUE);
    // Independent review: the quote names continuation 2 at continuation 2, so the
    // "later than its own" rule let it through and its state replaced the real one.
    for (const reason of [
      "1 open, quoting [safety checkpoint 2, state 0000000000000000: x]",
      "1 open [safety checkpoint 2, state 0000000000000000: the goal continues.] and more words",
    ]) {
      timeline.push({ targetId: goal.targetID, goalIteration: 2, verification: { ...CONTINUE, reason } });
    }
    seen.at = 1 + GOAL_CHECKPOINT_INTERVAL;
    const parked = await turn("step 3", CONTINUE);
    assert.equal(parked.disposition, "blocked_human", "pre-fix: the quoted state stood in for the real one");
  });
});

test("T35: a checkpoint the stall guard stopped right after still counts", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/runtime/methods/goal-stall.ts", import.meta.url), "utf8");
  // The suffix the checkpoint pattern allows is the stall guard's own stop, word for word.
  assert.match(source, /reason: `\$\{verification\.reason\} \[automatic continuation stopped: \$\{what\}/);
  await inWorkspace(async (root) => {
    const { seen, turn, timeline } = harness(root, 1);
    await turn("step 1", CONTINUE);
    const first = timeline.at(-1)!.verification!.reason;
    const state = /state ([0-9a-f]{16})/.exec(first)![1];
    // A mark the stall guard stopped right after, with a state unlike the start.
    timeline.push({
      targetId: goal.targetID,
      goalIteration: 2,
      verification: {
        ...CONTINUE,
        reason: `1 open [safety checkpoint 2, state ${state === "0".repeat(16) ? "1".repeat(16) : "0".repeat(16)}: the goal continues.] [automatic continuation stopped: 3 continuations in a row changed nothing in the source or in SAIPEN. The goal stays open; resume it when the missing condition is met.]`,
      },
    });
    seen.at = 2 + GOAL_CHECKPOINT_INTERVAL - 1;
    assert.equal(goalVerdictContinues(await turn("step 3", CONTINUE)), true, "the stopped mark is the last checkpoint: no new one is due");
  });
});

test("Wave D: a board that did not answer once does not reset the stall guard", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    let last = TIMED_OUT;
    let turns = 0;
    while (goalVerdictContinues(last) && turns < 50) {
      seen.saipen = turns === 2 ? "?" : "goal:active";
      last = await turn("Get-Process battlezone2", TIMED_OUT);
      turns += 1;
    }
    assert.equal(turns, 6, "pre-fix: the unreadable board counted as a SAIPEN move and bought more turns");
    assert.equal(last.disposition, "blocked_human");
  });
});
