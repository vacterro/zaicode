import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mergeSaipenAndModelVerification } from "../src/runtime/methods/completion-quality.js";
import { applyGoalCompletionVerdict } from "../src/runtime/methods/target-completion-application.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../src/runtime/deps.js";

// T-825: a live goal ran 293 continuations in three hours. Its board was clear, the one
// remaining line needed the operator in the game, and every turn repeated one command.

const goal = {
  sessionID: "sess_t825", targetID: "goal_t825", objective: "cc all", summaryTitle: null, status: "active",
  tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, time: { created: 1, updated: 2 },
} as SessionGoal;
const BOARD: GoalCompletionVerificationOutput = { disposition: "complete", passed: true, reason: "SAIPEN board clear: 57 done, nothing left." };
const CONTINUE: GoalCompletionVerificationOutput = { disposition: "continue", passed: false, reason: "1 finding open", nextAction: "Fix the finding" };

function harness(root: string) {
  const seen = { status: "active", events: [] as GoalCompletionVerificationOutput[], fingerprint: "content:a" as string | undefined };
  const entries: Array<{ message: unknown }> = [];
  let call = 0;
  const runtime = {
    config: {
      resolveSourceFingerprint: () => {
        if (!seen.fingerprint) throw new Error("the source identity could not be read");
        return seen.fingerprint;
      },
    },
    workspaceRoot: root, workingDirectory: root, sessionId: "sess_t825",
    messageHistory: { borrowReadOnlyRuntimeEntries: () => entries },
    logger: { info: () => {}, warn: () => {} },
    createEvent: (_type: string, payload: { verification: GoalCompletionVerificationOutput }) => payload,
    appendEvent: async (payload: { verification: GoalCompletionVerificationOutput }) => { seen.events.push(payload.verification); },
    readSessionTargetForContext: async () => ({ ...goal, status: seen.status }),
    recordTargetChanged: async () => {},
    sessionStore: { updateTargetStatus: async (input: { status: string }) => { seen.status = input.status; return { ...goal, status: input.status }; } },
  } as unknown as AgentRuntimeInternal;
  const turn = async (command: string, verification = CONTINUE) => {
    entries.push({ message: { role: "assistant", content: "", toolCalls: [{ id: `call_${++call}`, name: "Bash", input: { command } }] } });
    return (await applyGoalCompletionVerdict.call(runtime, { target: goal, traceContext: {} as never, verification })).verification;
  };
  return { seen, turn };
}

async function inWorkspace(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t825-"));
  mkdirSync(join(root, ".saipen"));
  for (const name of ["STATE.md", "BOARD.md", "LOG.md"]) writeFileSync(join(root, ".saipen", name), "x");
  try { await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("T-825 a reviewer that names only operator work parks the goal and dispatches nothing", async () => {
  const merged = mergeSaipenAndModelVerification(BOARD, {
    passed: false, reason: "the sole remaining requirement is human-bound: GAME_BEHAVIOR NOT_VERIFIED (operator observation)",
  });
  assert.equal(merged.disposition, "blocked_human");
  assert.equal(merged.passed, false);
  assert.equal(merged.nextAction, undefined, "a next action is what starts another turn");
  assert.match(merged.reason, /GAME_BEHAVIOR/);
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    const applied = await turn("Get-Process battlezone2", merged);
    assert.equal(seen.status, "paused");
    assert.equal(applied.nextAction, undefined);
  });
});

test("T-825 a reviewer finding with a next action and a failed verifier still continue", () => {
  const finding = mergeSaipenAndModelVerification(BOARD, { passed: false, reason: "test missing", nextAction: "Add the test" });
  assert.equal(finding.disposition, "continue");
  assert.equal(finding.nextAction, "Add the test");
  const broken = mergeSaipenAndModelVerification(BOARD, { passed: false, disposition: "invalid_or_unverified", reason: "no valid JSON" });
  assert.equal(broken.disposition, "continue");
  const external = mergeSaipenAndModelVerification(BOARD, { passed: false, disposition: "blocked_external", reason: "service down", nextAction: "wait" });
  assert.equal(external.disposition, "blocked_external");
  assert.equal(external.nextAction, undefined);
});

test("T-825 the same command over an unchanged workspace ends after five repeats", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    let last: GoalCompletionVerificationOutput = CONTINUE, turns = 0;
    while (last.nextAction && turns < 300) { last = await turn("Get-Process battlezone2"); turns += 1; }
    assert.equal(turns, 6, "the first run and five repeats");
    assert.equal(seen.status, "paused");
    assert.equal(last.disposition, "blocked_human");
    assert.match(last.reason, /only repeated commands that had already run/);
    assert.equal(seen.events.at(-1)?.disposition, "blocked_human", "the operator sees why it stopped");
  });
});

test("T-825 different commands that change nothing end too, later", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    let last: GoalCompletionVerificationOutput = CONTINUE, turns = 0;
    while (last.nextAction && turns < 300) { last = await turn(`check ${turns}`); turns += 1; }
    assert.equal(turns, 16);
    assert.equal(seen.status, "paused");
  });
});

test("T-825 work that moves the source or the SAIPEN memory never stalls", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    for (let index = 0; index < 60; index += 1) {
      if (index % 8 === 0) seen.fingerprint = `content:${index}`;
      if (index % 8 === 4) writeFileSync(join(root, ".saipen", "LOG.md"), "x".repeat(index + 2));
      assert.equal((await turn("pnpm test")).nextAction, "Fix the finding", `turn ${index}`);
    }
    assert.equal(seen.status, "active");
  });
});

test("T-825 without a source identity only exact repeats count, and a resumed goal starts over", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    seen.fingerprint = undefined;
    for (let index = 0; index < 40; index += 1) assert.ok((await turn(`look ${index}`)).nextAction);
    for (let index = 0; index < 4; index += 1) assert.ok((await turn("look 1")).nextAction);
    assert.equal((await turn("look 1")).nextAction, undefined);
    seen.status = "active";
    assert.ok((await turn("look 1")).nextAction, "resume gives the full allowance again");
  });
});
