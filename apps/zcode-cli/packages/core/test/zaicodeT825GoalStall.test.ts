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

type Work = { answer?: string; tool?: string; failed?: boolean };

function harness(root: string, entries: Array<{ message: unknown }> = []) {
  const seen = { status: "active", events: [] as GoalCompletionVerificationOutput[], fingerprint: "content:a" as string | undefined, reads: 0, saipen: "goal:active" };
  let call = entries.length;
  const runtime = {
    config: {
      resolveSourceFingerprint: () => {
        seen.reads += 1;
        if (!seen.fingerprint) throw new Error("the source identity could not be read");
        return seen.fingerprint;
      },
      // What `saipen json` would show: the goal, its tasks and the checkpoint.
      resolveSaipenProgressStamp: () => seen.saipen,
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
  const turn = async (command: string, { answer = command, tool = "Bash", failed = false }: Work = {}, verification = CONTINUE) => {
    const id = `call_${++call}`;
    entries.push({ message: { role: "user", content: "Continue the goal" } });
    entries.push({ message: { role: "assistant", content: "", toolCalls: [{ id, name: tool, input: { command } }] } });
    entries.push({ message: { role: "tool", toolCallId: id, toolName: tool, content: answer, isError: failed } });
    return (await applyGoalCompletionVerdict.call(runtime, { target: goal, traceContext: {} as never, verification })).verification;
  };
  /** Continuations until the goal is parked. */
  const turnsUntilStop = async (next: (turn: number) => Parameters<typeof turn>, limit = 300) => {
    let turns = 0, last: GoalCompletionVerificationOutput = CONTINUE;
    while (last.nextAction && turns < limit) last = await turn(...next(turns++));
    return { turns, last };
  };
  return { seen, turn, turnsUntilStop, entries };
}

async function inWorkspace(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t825-"));
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "format"), "saipen-rebirth 1\n");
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
    const applied = await turn("Get-Process battlezone2", {}, merged);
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
    const { seen, turnsUntilStop } = harness(root);
    const { turns, last } = await turnsUntilStop(() => ["Get-Process battlezone2"]);
    assert.equal(turns, 6, "the first run and five repeats");
    assert.equal(seen.status, "paused");
    assert.equal(last.disposition, "blocked_human");
    assert.match(last.reason, /5 continuations in a row brought no new answer/);
    assert.equal(seen.events.at(-1)?.disposition, "blocked_human", "the operator sees why it stopped");
    assert.equal(seen.reads, 2, "the source is read when the count begins and before the verdict, not each time");
  });
});

test("T-825 another command with the same answer is a repeat, and so is the same answer at another time", async () => {
  await inWorkspace(async (root) => {
    const { turnsUntilStop } = harness(root);
    const other = await turnsUntilStop((turn) => [`Get-Process | Select-String battlezone # ${turn}`, { answer: "(no output)" }]);
    assert.equal(other.turns, 6);
  });
  await inWorkspace(async (root) => {
    const { turnsUntilStop } = harness(root);
    const clock = await turnsUntilStop((turn) => ["date", { answer: `2026-12-13T02:${10 + turn}:07.123Z took ${turn}.5 s, log 9f3c2a${turn}b1` }]);
    assert.equal(clock.turns, 6);
  });
});

test("T-825 new answers that change nothing end too, later; without a source identity later still", async () => {
  await inWorkspace(async (root) => {
    const { seen, turnsUntilStop } = harness(root);
    const { turns, last } = await turnsUntilStop((turn) => [`check ${turn}`]);
    assert.equal(turns, 16);
    assert.equal(seen.status, "paused");
    assert.match(last.reason, /15 continuations in a row changed nothing/);
  });
  await inWorkspace(async (root) => {
    const { seen, turnsUntilStop } = harness(root);
    seen.fingerprint = undefined;
    assert.equal((await turnsUntilStop((turn) => [`check ${turn}`])).turns, 31, "an unknown source is no licence to go on for ever");
  });
});

test("T-825 bookkeeping is no progress: LOG.md, the stamps in STATE.md, the same note with a new time", async () => {
  await inWorkspace(async (root) => {
    const { turnsUntilStop } = harness(root);
    const { turns } = await turnsUntilStop((turn) => {
      writeFileSync(join(root, ".saipen", "LOG.md"), "x".repeat(turn + 2));
      writeFileSync(join(root, ".saipen", "STATE.md"), `phase: VERIFY\ntask: T-1\nupdated: "2026-12-13T02:00:${10 + turn}Z"\nlast_event: ${turn}\n`);
      return turn % 2 ? ["saipen checkpoint", { answer: "ok" }] : [`checked at 02:${10 + turn}:00`, { tool: "Edit", answer: "ok" }];
    });
    assert.equal(turns, 6, "the first edit is new, every later one is the same note");
  });
});

test("T-825 repeated commands that only leave generated files behind end as well", async () => {
  await inWorkspace(async (root) => {
    const { seen, turnsUntilStop } = harness(root);
    const { turns } = await turnsUntilStop((turn) => {
      seen.fingerprint = `content:${turn}`;
      return ["npm run report", { answer: "done" }];
    });
    assert.equal(turns, 21, "three times the moved source counts, then it needs an answer");
  });
});

test("T-825 work that moves the source, the tests or the SAIPEN tickets never stalls", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn } = harness(root);
    // An editor, a shell that edits (only the source identity shows it), and SAIPEN tasks that move.
    for (let index = 0; index < 400; index += 1) {
      if (index % 10 === 0) seen.fingerprint = `content:${index}`;
      const next =
        index < 100 && index % 6 === 0
          ? turn(`const line${index} = ${index};`, { tool: "Edit", answer: "ok" })
          : turn("pnpm test", { answer: index < 300 ? `${index % 300} tests failed` : "all green" });
      if (index >= 300 && index % 5 === 0) seen.saipen = `T${index}:done`;
      assert.equal((await next).nextAction, "Fix the finding", `turn ${index}`);
    }
    assert.equal(seen.status, "active");
    assert.ok(seen.reads < 80, `${seen.reads} reads of the source in 400 continuations`);
  });
});

test("T-825 an edit that failed is no edit", async () => {
  await inWorkspace(async (root) => {
    const { turnsUntilStop } = harness(root);
    const { turns } = await turnsUntilStop((turn) => [`line ${turn}`, { tool: "Edit", answer: "old_string not found", failed: true }]);
    assert.equal(turns, 6);
  });
});

test("T-825 a resumed goal has its allowance again, a restarted runtime only the rest of it", async () => {
  await inWorkspace(async (root) => {
    const { seen, turn, turnsUntilStop, entries } = harness(root);
    assert.equal((await turnsUntilStop(() => ["look"])).turns, 6);
    seen.status = "active";
    for (let index = 0; index < 5; index += 1) assert.ok((await turn("look")).nextAction, "the operator resumed it");
    for (let restart = 0; restart < 3; restart += 1) {
      const again = harness(root, entries);
      assert.equal((await again.turnsUntilStop(() => ["look"])).turns, 2, "a restart is no new allowance");
    }
  });
});

test("T-825 a compacted conversation is read again without taking old answers for new ones", async () => {
  await inWorkspace(async (root) => {
    const { turn, entries } = harness(root);
    await turn("a");
    for (let index = 0; index < 4; index += 1) assert.ok((await turn("a")).nextAction);
    entries.splice(0, entries.length - 3);
    entries[0] = { message: { role: "user", content: "Summary" } };
    entries[2] = { message: { ...(entries[2]!.message as object) } };
    assert.equal((await turn("a")).nextAction, undefined);
  });
});
