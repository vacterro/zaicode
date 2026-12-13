import assert from "node:assert/strict";
import test from "node:test";

// SAIHANDOFF MODE 2 P0-B / APPEND_AFTER_CURRENT_TURN.
//
// The operator's mid-turn addition must not become a second, independent goal.
// The composer path calls `registerZaicodeGoalIntent({ ..., fresh: true })` on
// every eligible submission (T-222/T-482), so the question is what `fresh` does
// to a LIVE lifecycle. Two facts decide it, and both are pinned here:
//
//   1. The intent id is project + session + OBJECTIVE, and an ordinary prompt's
//      objective is the shared Auto Goal objective (`cc all`). A second ordinary
//      prompt therefore re-derives the SAME id, and idempotent registration
//      returns the existing live intent: no fork, no budget reset, no handback
//      clear.
//   2. The tail is one record per target. A re-arm bumps its seq but the
//      dispatch gate refuses while a goal is open, and refuses a tail armed
//      during a live goal after that goal settles -- so no extra `/goal cc all`
//      can be dispatched between ordinary tasks.
//
// An explicit `/goal <objective>` is the operator's own fresh-goal action and
// keeps a distinct intent.

const raw = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => raw.get(key) ?? null,
  setItem: (key: string, value: string) => void raw.set(key, value),
  removeItem: (key: string) => void raw.delete(key),
};

type Supervisor = typeof import("../src/zaicode/zaicodeGoalSupervisor.js");
type Tail = typeof import("../src/zaicode/zaicodeAutoGoalTail.js");

let loadSeq = 0;
function freshSupervisor(): Promise<Supervisor> {
  loadSeq += 1;
  return import(
    `../src/zaicode/zaicodeGoalSupervisor.js?append-goal=${loadSeq}`
  ) as Promise<Supervisor>;
}
function freshTail(): Promise<Tail> {
  loadSeq += 1;
  return import(`../src/zaicode/zaicodeAutoGoalTail.js?append-goal=${loadSeq}`) as Promise<Tail>;
}

const PROJECT = "p-append";
const SESSION = "s-append";

function spendOne(supervisor: Supervisor, intentId: string): void {
  const claim = supervisor.claimZaicodeGoalContinuation(intentId);
  assert.equal(claim.claimed, true, "the continuation may be claimed");
  supervisor.settleZaicodeGoalContinuation(intentId);
}

test("APPEND: an ordinary addition re-derives the live goal intent, so fresh does not fork or reset it", async () => {
  const supervisor = await freshSupervisor();
  const running = supervisor.registerZaicodeGoalIntent({
    projectKey: PROJECT,
    sessionId: SESSION,
    objective: supervisor.zaicodeGoalObjectiveOf("fix the sidebar jitter"),
    fresh: true,
  });
  assert.equal(running.created, true);
  assert.equal(running.intent.objective, "cc all", "ordinary work shares the Auto Goal objective");
  spendOne(supervisor, running.intent.intentId);
  spendOne(supervisor, running.intent.intentId);
  assert.equal(supervisor.zaicodeGoalIntentById(running.intent.intentId)?.continuations, 2);

  // The exact composer call shape for a mid-turn appends: same objective, fresh.
  const appended = supervisor.registerZaicodeGoalIntent({
    projectKey: PROJECT,
    sessionId: SESSION,
    objective: supervisor.zaicodeGoalObjectiveOf("also update the changelog"),
    fresh: true,
  });

  assert.equal(
    appended.created,
    false,
    "the append is the SAME logical goal, not a new generation",
  );
  assert.equal(appended.intent.intentId, running.intent.intentId);
  assert.equal(
    appended.intent.continuations,
    2,
    "the append never resets the authoritative continuation budget (T-242)",
  );
  assert.equal(
    supervisor.zaicodeGoalLiveIntent(PROJECT, SESSION)?.intentId,
    running.intent.intentId,
    "goal identity stays G1; the append did not take over the project",
  );
  assert.equal(
    supervisor.mayContinueZaicodeGoal(running.intent.intentId).send,
    true,
    "the live goal still owns its continuation",
  );
});

test("APPEND: an explicit /goal objective is still the operator's own fresh goal", async () => {
  const supervisor = await freshSupervisor();
  const first = supervisor.registerZaicodeGoalIntent({
    projectKey: PROJECT,
    sessionId: SESSION,
    objective: supervisor.zaicodeGoalObjectiveOf("fix the sidebar"),
    fresh: true,
  });
  spendOne(supervisor, first.intent.intentId);

  const explicit = supervisor.registerZaicodeGoalIntent({
    projectKey: PROJECT,
    sessionId: SESSION,
    objective: supervisor.zaicodeGoalObjectiveOf("/goal build the release notes") ?? "",
    fresh: true,
  });

  assert.equal(explicit.created, true, "an explicit objective is genuinely different work");
  assert.notEqual(explicit.intent.intentId, first.intent.intentId);
  assert.equal(explicit.intent.objective, "build the release notes");
  assert.equal(explicit.intent.continuations, 0, "a new explicit goal starts its own budget");
});

test("APPEND: one tail per target, and no second /goal while a goal is open", async () => {
  const tail = await freshTail();
  tail.resetZaicodeAutoGoalTailForTest();
  const armed = tail.armZaicodeAutoGoalTail({ projectKey: PROJECT, sessionId: SESSION });
  assert.ok(armed);

  // A busy APPEND re-stamps the same tail (dynamic), it never stacks a second one.
  const restamped = tail.armZaicodeAutoGoalTail({ projectKey: PROJECT, sessionId: SESSION });
  assert.ok(restamped);
  assert.ok(restamped.seq > armed.seq);
  assert.equal(tail.zaicodeAutoGoalTails().length, 1, "the target owns exactly one tail");

  const base = {
    autoGoalOn: true,
    halted: false,
    projectDisabled: false,
    running: false,
    waiting: false,
    stopped: false,
    failed: false,
    goalOpen: true,
    goalTerminal: false,
    armedOverTerminalGoal: false,
    sawTurnEnd: true,
    inFlight: false,
    waitingOperator: false,
  };
  assert.deepEqual(tail.zaicodeAutoGoalTailShouldDispatch(base), {
    dispatch: false,
    reason: "zaicode.autoGoalTail.reason.goalOpen",
    reasonId: "zaicode.autoGoalTail.reason.goalOpen",
  });

  // Once that goal settles, a tail armed DURING it belongs to the settled goal.
  assert.deepEqual(
    tail.zaicodeAutoGoalTailShouldDispatch({
      ...base,
      goalOpen: false,
      goalTerminal: true,
      armedOverTerminalGoal: false,
    }),
    {
      dispatch: false,
      reason: "zaicode.autoGoalTail.reason.goalTerminal",
      reasonId: "zaicode.autoGoalTail.reason.goalTerminal",
    },
    "no extra /goal cc all between ordinary tasks",
  );

  // Control: a tail the operator arms OVER a finished goal is new authorization.
  assert.equal(
    tail.zaicodeAutoGoalTailShouldDispatch({
      ...base,
      goalOpen: false,
      goalTerminal: true,
      armedOverTerminalGoal: true,
    }).dispatch,
    true,
  );
});
