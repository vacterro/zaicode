import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ZaicodeGoalContinuationFacts } from "../src/zaicode/zaicodeGoalSupervisor.js";

// T-557 (OPERATOR AUTHORIZATION 2026-11-17): the automatic continuation loop.
//
// The operator's incident: Auto Goal / `/goal cc all` kept re-dispatching `cc` for
// four hours, ten adjacent runs in sixteen minutes, each printing the same
// STATUS: BLOCKED handback while SAIPEN's decisive counters never moved. The core
// half of the cause (a stagnation identity built from SAIPEN's own event counter,
// which every automatic turn advances) is pinned by the T-557 case in
// apps/zcode-cli/packages/core/test/saipenGoalVerdict.test.ts.
//
// This file pins the renderer half: the handback WALL. It used to be keyed to
// `brief.updatedAt`, the tasks-index activity stamp -- which the automatic turn
// itself bumps, so the wall was gone before the next render and the same blocked
// goal was re-armed on every pass. The wall now answers to the goal's published
// disposition, and a park survives a brief that still says `active`.

const KEY = "zaicode-goal-handback-v1";
const raw = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => raw.get(key) ?? null,
  setItem: (key: string, value: string) => void raw.set(key, value),
  removeItem: (key: string) => void raw.delete(key),
};

type Supervisor = typeof import("../src/zaicode/zaicodeGoalSupervisor.js");

/** One renderer instance: a fresh module, the same durable localStorage. */
function startRenderer(n: number): Promise<Supervisor> {
  return import(`../src/zaicode/zaicodeGoalSupervisor.js?t557=${n}`) as Promise<Supervisor>;
}

function openFacts(overrides: Partial<ZaicodeGoalContinuationFacts> = {}): ZaicodeGoalContinuationFacts {
  return {
    autoGoalOn: true,
    halted: false,
    projectDisabled: false,
    running: false,
    waiting: false,
    failed: false,
    goalOpen: true,
    handbackStands: false,
    sawRunning: true,
    pending: false,
    ...overrides,
  };
}

const OBJECTIVE = "cc all";
const PROJECT = "p-t557";
const SESSION = "s-t557";

const owner = readFileSync(new URL("../src/zaicode/zaicodeGoalContinuation.ts", import.meta.url), "utf8");
const background = readFileSync(
  new URL("../src/zaicode/zaicodeBackgroundSupervisor.ts", import.meta.url),
  "utf8",
);

test("T-557: the wall is keyed to the goal's disposition, never to the activity stamp", async () => {
  const { zaicodeGoalHandbackRevision } = await startRenderer(1);
  assert.equal(zaicodeGoalHandbackRevision("paused"), "paused");
  assert.equal(zaicodeGoalHandbackRevision("budget_limited"), "budget_limited");
  assert.equal(zaicodeGoalHandbackRevision("active"), "active");
  assert.equal(zaicodeGoalHandbackRevision(null), "unknown");
  // No timestamp can reach the identity: the helper takes the status only.
  assert.equal(zaicodeGoalHandbackRevision.length, 1);

  // Both production owners must use it in BOTH of their gates.
  for (const [name, source] of [
    ["zaicodeGoalContinuation", owner],
    ["zaicodeBackgroundSupervisor", background],
  ] as const) {
    assert.doesNotMatch(source, /revision: String\((brief|liveBrief|autoGoalSession)\.updatedAt\)/, name);
    assert.match(source, /revision: zaicodeGoalHandbackRevision\(/, name);
  }
  assert.equal(
    owner.split("zaicodeGoalHandbackRevision(").length - 1,
    2,
    "the pre-claim gate and the live canDispatch gate both ask the same identity",
  );
});

test("T-557: a repeated BLOCKED turn re-arms nothing, however the activity stamp moves", async () => {
  const engine = await startRenderer(2);
  const { intent } = engine.registerZaicodeGoalIntent({
    projectKey: PROJECT,
    sessionId: SESSION,
    objective: OBJECTIVE,
  });
  const wall = { objective: OBJECTIVE, revision: engine.zaicodeGoalHandbackRevision("paused") };
  engine.noteZaicodeGoalHandback(intent.intentId, { kind: "blocked", objective: OBJECTIVE, revision: wall.revision });

  const sent: number[] = [];
  for (let pass = 1; pass <= 6; pass += 1) {
    // Six identical passes. The only thing that moves is tasks-index activity, the
    // stamp the automatic turn advances by itself -- the incident's exact shape.
    const brief = { goalStatus: "paused" as const, goalObjective: OBJECTIVE, updatedAt: 1000 + pass * 97 };
    void brief.updatedAt;
    const decision = engine.zaicodeGoalContinuationAllowed(
      openFacts({
        goalOpen: brief.goalStatus === "active",
        handbackStands: engine.zaicodeGoalHandbackStands(intent.intentId, {
          objective: OBJECTIVE,
          revision: engine.zaicodeGoalHandbackRevision(brief.goalStatus),
        }),
      }),
    );
    assert.equal(decision.allowed, false, `pass ${pass} must not dispatch`);
    if (decision.allowed) sent.push(pass);
    // The refusal is one stable handback, not a new one per pass.
    engine.noteZaicodeGoalHandback(intent.intentId, { kind: "blocked", ...wall });
  }
  assert.deepEqual(sent, []);
  assert.equal(Object.keys(JSON.parse(raw.get(KEY) ?? "{}")).length, 1, "one durable wall, not six");
});

test("T-557: a resumed goal re-arms, a repeated park does not", async () => {
  const engine = await startRenderer(3);
  const { intent } = engine.registerZaicodeGoalIntent({
    projectKey: PROJECT,
    sessionId: SESSION,
    objective: OBJECTIVE,
    fresh: true,
  });
  // The core verdict answered blocked and the goal was parked: the wall records the
  // disposition, not a timestamp.
  engine.noteZaicodeGoalHandback(intent.intentId, {
    kind: "blocked",
    objective: OBJECTIVE,
    revision: engine.zaicodeGoalHandbackRevision("paused"),
  });

  // Same park, however many passes: the wall stands without any timestamp deciding it.
  for (let pass = 1; pass <= 4; pass += 1) {
    assert.equal(
      engine.zaicodeGoalHandbackStands(intent.intentId, {
        objective: OBJECTIVE,
        revision: engine.zaicodeGoalHandbackRevision("paused"),
      }),
      true,
      `pass ${pass}`,
    );
  }

  // A resume is a human action: the disposition changes, so the wall lifts and the
  // goal can be continued again. Freezing that would stall a working goal.
  const resumed = engine.zaicodeGoalHandbackRevision("active");
  assert.equal(
    engine.zaicodeGoalHandbackStands(intent.intentId, { objective: OBJECTIVE, revision: resumed }),
    false,
  );
  assert.equal(
    engine.zaicodeGoalContinuationAllowed(openFacts({ goalOpen: true, handbackStands: false })).allowed,
    true,
  );

  // A different objective is different work, even in the same disposition.
  assert.equal(
    engine.zaicodeGoalHandbackStands(intent.intentId, { objective: "something else", revision: "paused" }),
    false,
  );
});

test("T-557: a fresh human submission still clears the record", async () => {
  const engine = await startRenderer(5);
  const { intent } = engine.registerZaicodeGoalIntent({
    projectKey: "p-fresh",
    sessionId: "s-fresh",
    objective: OBJECTIVE,
  });
  engine.noteZaicodeGoalHandback(intent.intentId, {
    kind: "blocked",
    objective: OBJECTIVE,
    revision: engine.zaicodeGoalHandbackRevision("paused"),
  });
  assert.equal(engine.stopZaicodeGoalIntents("p-fresh", "s-fresh"), 1);
  assert.equal(engine.zaicodeGoalHandback(intent.intentId), null);
  const { intent: fresh } = engine.registerZaicodeGoalIntent({
    projectKey: "p-fresh",
    sessionId: "s-fresh",
    objective: OBJECTIVE,
    fresh: true,
  });
  assert.equal(engine.zaicodeGoalHandback(fresh.intentId), null);
  assert.equal(
    engine.zaicodeGoalContinuationAllowed(
      openFacts({
        handbackStands: engine.zaicodeGoalHandbackStands(fresh.intentId, {
          objective: OBJECTIVE,
          revision: "active",
        }),
      }),
    ).allowed,
    true,
  );
});

test("T-557: one continuation per turn end still holds, so the fix does not freeze a working goal", async () => {
  const engine = await startRenderer(4);
  const { intent } = engine.registerZaicodeGoalIntent({
    projectKey: "p-live",
    sessionId: "s-live",
    objective: "cc all",
    fresh: true,
  });
  // A goal with real work: no wall was ever recorded, the turn end is fresh evidence.
  assert.deepEqual(engine.zaicodeGoalContinuationAllowed(openFacts()), {
    allowed: true,
    reason: "the goal is open and its turn has ended",
    reasonId: "zaicode.goalReason.openTurnEnded",
  });
  const claim = engine.claimZaicodeGoalContinuation(intent.intentId);
  assert.equal(claim.claimed, true);
  engine.spendZaicodeGoalSawRunning(intent.intentId);
  // The spent evidence is what stops the second send inside the same turn end.
  assert.equal(engine.zaicodeGoalSawRunning(intent.intentId), false);
  assert.equal(engine.zaicodeGoalContinuationAllowed(openFacts({ sawRunning: false })).allowed, false);
});
