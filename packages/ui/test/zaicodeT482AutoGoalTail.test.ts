import assert from "node:assert/strict";
import test from "node:test";

const raw = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => raw.get(key) ?? null,
  setItem: (key: string, value: string) => void raw.set(key, value),
  removeItem: (key: string) => void raw.delete(key),
};

type Tail = typeof import("../src/zaicode/zaicodeAutoGoalTail.js");
const load = (n: number) => import(`../src/zaicode/zaicodeAutoGoalTail.js?reload=${n}`) as Promise<Tail>;

const base = {
  autoGoalOn: true,
  halted: false,
  projectDisabled: false,
  running: false,
  waiting: false,
  stopped: false,
  failed: false,
  goalOpen: false,
  goalTerminal: false,
  armedOverTerminalGoal: false,
  sawTurnEnd: true,
  inFlight: false,
  waitingOperator: false,
};

test("T-802: Stop holds the tail; it never opens a goal over a turn the operator cut", async () => {
  const tail = await load(11);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch(base).dispatch, true);
  const held = tail.zaicodeAutoGoalTailShouldDispatch({ ...base, stopped: true });
  assert.equal(held.dispatch, false);
  assert.equal(held.reasonId, "zaicode.autoGoalTail.reason.stopped");
  const { readFileSync } = await import("node:fs");
  const owner = readFileSync(
    new URL("../src/zaicode/zaicodeAutoGoalTail.ts", import.meta.url),
    "utf8",
  );
  assert.match(owner, /stopped: brief\.manuallyStopped/);
  assert.match(owner, /running: brief\.running \|\| brief\.interrupted \|\| brief\.crashCut/);
  assert.match(owner, /if \(brief\.manuallyStopped\) sawTurnEnd\.delete/);
  assert.match(owner, /live\.waiting \|\| live\.manuallyStopped\) return false/);
});

test("T-482: one dynamic, durable, target-isolated typed goal tail", async () => {
  const first = await load(1);
  first.resetZaicodeAutoGoalTailForTest();
  const a = first.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s1" });
  assert.ok(a);
  assert.equal(a.reason, "AUTO_GOAL_QUEUE_DRAIN");
  assert.equal(a.objective, "cc all");
  assert.deepEqual(first.zaicodeAutoGoalTailCommand(), { kind: "goal", objective: "cc all" });
  assert.equal(a.commandId.startsWith("auto-goal:tail:"), true);

  // Each new user-work submission pushes the SAME target's tail to the new end.
  const a2 = first.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s1" });
  assert.ok(a2);
  assert.ok(a2.seq > a.seq);
  assert.notEqual(a2.commandId, a.commandId);

  // Different targets never share or reorder one another's tail.
  const b = first.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s2" });
  assert.ok(b);
  assert.notEqual(first.zaicodeAutoGoalTailFor("p", "s1")?.targetKey, b.targetKey);

  // Renderer restart restores the durable tail. Claim is synchronous and exact-once.
  const second = await load(2);
  assert.equal(second.zaicodeAutoGoalTailFor("p", "s1")?.seq, a2.seq);
  const claim = second.claimZaicodeAutoGoalTail("p", "s1");
  assert.equal(claim.claimed, true);
  assert.equal(second.claimZaicodeAutoGoalTail("p", "s1").claimed, false);

  // A real refusal remains visibly WAITING_OPERATOR; it never schedules a loop.
  second.parkZaicodeAutoGoalTail("p", "s1", "SAIPEN refused the terminal goal");
  assert.equal(second.zaicodeAutoGoalTailFor("p", "s1")?.state, "waiting_operator");
  assert.equal(
    second.zaicodeAutoGoalTailShouldDispatch({ ...base, waitingOperator: true }).dispatch,
    false,
  );
  assert.equal(second.claimZaicodeAutoGoalTail("p", "s1").claimed, false);

  // Target isolation: settling s1 cannot consume s2's tail.
  second.settleZaicodeAutoGoalTail("p", "s1");
  assert.equal(second.zaicodeAutoGoalTailFor("p", "s1"), null);
  assert.ok(second.zaicodeAutoGoalTailFor("p", "s2"));
});

test("T-482: the tail dispatch gate waits for drained user work and dedups existing goals", async () => {
  const tail = await load(3);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, sawTurnEnd: false }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, running: true }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, waiting: true }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, failed: true }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, goalOpen: true }).dispatch, false);
  // T-524: a verified complete goal is closed work, never a reason to send another.
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, goalTerminal: true }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, halted: true }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, autoGoalOn: false }).dispatch, false);
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch(base).dispatch, true);
});

test("T-482: an in-flight tail left by a restart is parked, never silently re-sent", async () => {
  const before = await load(5);
  before.resetZaicodeAutoGoalTailForTest();
  const armed = before.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s1" });
  assert.ok(armed);
  // The dispatch was admitted and claimed, then the process died before it settled.
  assert.equal(before.claimZaicodeAutoGoalTail("p", "s1").claimed, true);

  // Boot reads the durable record: unknown admission is resolved for the operator,
  // not re-dispatched (which could run a second /goal) and not dropped silently.
  const after = await load(6);
  const restored = after.zaicodeAutoGoalTailFor("p", "s1");
  assert.ok(restored);
  assert.equal(restored.state, "waiting_operator", "unknown admission is parked, not retried");
  assert.match(restored.reason, /restart/i);
  assert.equal(after.claimZaicodeAutoGoalTail("p", "s1").claimed, false, "it can never be spent again by itself");
  assert.equal(
    after.zaicodeAutoGoalTailShouldDispatch({ ...base, waitingOperator: true }).dispatch,
    false,
  );
});

test("T-524: a completed goal blocks the tail; only a later human submission re-arms it", async () => {
  const tail = await load(7);
  const { zaicodeGoalTerminalStatus } = await import("../src/zaicode/zaicodeGoalTerminal.js");
  assert.equal(zaicodeGoalTerminalStatus("complete"), true);
  assert.equal(zaicodeGoalTerminalStatus("paused"), false);
  assert.equal(zaicodeGoalTerminalStatus("active"), false);
  // The tail that was armed before the goal finished belongs to that goal.
  assert.equal(tail.zaicodeAutoGoalTailShouldDispatch({ ...base, goalTerminal: true }).dispatch, false);
  // A tail the operator armed over the finished goal is new authorized work.
  assert.equal(
    tail.zaicodeAutoGoalTailShouldDispatch({
      ...base,
      goalTerminal: true,
      armedOverTerminalGoal: true,
    }).dispatch,
    true,
  );

  // The discriminator is captured at ARM time from the published brief.
  const { useZaicodeSessionBriefs } = await import("../src/zaicode/zaicodeContinue.js");
  const brief = {
    sessionId: "s1",
    title: "t",
    projectKey: "p",
    workspacePath: "/w",
    running: false,
    waiting: false,
    failed: false,
    interrupted: false,
    manuallyStopped: false,
    crashCut: false,
    updatedAt: 1,
    model: null,
    unreadAt: null,
    goalStatus: "complete" as const,
    goalObjective: "cc all",
  };
  useZaicodeSessionBriefs.getState().publish([brief]);
  tail.resetZaicodeAutoGoalTailForTest();
  const armed = tail.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s1" });
  assert.equal(armed?.armedOverTerminalGoal, true, "a submission after completion is new work");

  // A record written before T-524 cannot prove it, so it never grants the send.
  raw.set(
    "zaicode-auto-goal-tail-v1",
    JSON.stringify({
      tails: [
        {
          targetKey: "p::s1",
          projectKey: "p",
          sessionId: "s1",
          objective: "cc all",
          seq: 1,
          armedAt: 1,
          state: "pending",
          reason: "AUTO_GOAL_QUEUE_DRAIN",
          commandId: "auto-goal:tail:p::s1:1",
          failures: 0,
        },
      ],
    }),
  );
  const reloaded = await load(8);
  assert.equal(reloaded.zaicodeAutoGoalTailFor("p", "s1")?.armedOverTerminalGoal, false);
  assert.equal(
    reloaded.zaicodeAutoGoalTailShouldDispatch({
      ...base,
      goalTerminal: true,
      armedOverTerminalGoal: reloaded.zaicodeAutoGoalTailFor("p", "s1")?.armedOverTerminalGoal ?? false,
    }).dispatch,
    false,
    "a stale durable tail cannot resurrect the completed goal after a reload",
  );
});

test("T-482: a draft tail is adopted by the real session exactly once", async () => {
  const m = await load(4);
  m.resetZaicodeAutoGoalTailForTest();
  // First submit happens before the session exists, so it is keyed on the draft.
  const draft = m.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: null });
  assert.ok(draft);
  assert.equal(draft.targetKey, "p::-");

  // The brief lands: the draft moves onto it instead of forking a second record.
  m.rebindZaicodeAutoGoalTail("p", "s1");
  assert.equal(m.zaicodeAutoGoalTailFor("p", null), null, "the draft record is gone");
  const adopted = m.zaicodeAutoGoalTailFor("p", "s1");
  assert.ok(adopted);
  assert.equal(adopted.commandId, draft.commandId, "the same operation, now on the real target");
  assert.equal(m.zaicodeAutoGoalTails().length, 1, "one tail, never two");

  // A real-session tail already present wins: the draft folds in, not duplicates.
  const fresh = m.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s1" });
  m.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: null });
  m.rebindZaicodeAutoGoalTail("p", "s1");
  assert.equal(m.zaicodeAutoGoalTails().length, 1);
  assert.ok(fresh);
});

test("T-815: with SAIPEN off nothing follows an ordinary answer", async () => {
  const tail = await load(815);
  const { useZaicodeSaipenSwitch } = await import("../src/zaicode/zaicodeSaipenSwitch.js");
  const { ZAICODE_SAIPEN_SWITCH_DEFAULT, applyZaicodeSaipenSwitchChange } = await import("@zcode/shared");
  const { readFileSync } = await import("node:fs");
  tail.resetZaicodeAutoGoalTailForTest();
  try {
    const off = applyZaicodeSaipenSwitchChange(ZAICODE_SAIPEN_SWITCH_DEFAULT, {
      scope: "project",
      workspaceKey: "p",
      choice: "off",
    });
    useZaicodeSaipenSwitch.setState({ state: off });
    assert.equal(tail.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s1" }), null);
    assert.ok(tail.armZaicodeAutoGoalTail({ projectKey: "other", sessionId: "s1" }));
    useZaicodeSaipenSwitch.setState({
      state: applyZaicodeSaipenSwitchChange(off, { scope: "session", sessionId: "s2", choice: "on" }),
    });
    assert.ok(tail.armZaicodeAutoGoalTail({ projectKey: "p", sessionId: "s2" }));
  } finally {
    useZaicodeSaipenSwitch.setState({ state: ZAICODE_SAIPEN_SWITCH_DEFAULT });
    tail.resetZaicodeAutoGoalTailForTest();
  }
  // A tail armed before the switch went off is dropped by the owner, not sent as "continue".
  const owner = readFileSync(new URL("../src/zaicode/zaicodeAutoGoalTail.ts", import.meta.url), "utf8");
  assert.match(owner, /if \(!saipenOnFor\(tail\.projectKey, brief\.sessionId\)\) \{\s*clearZaicodeAutoGoalTail/);
});
