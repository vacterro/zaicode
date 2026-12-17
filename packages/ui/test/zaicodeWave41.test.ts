import assert from "node:assert/strict";
import test from "node:test";
import { zaicodeProjectRuntimeState, zaicodeSaipenProjectionFromV1, type ZaicodeProjectRuntimeSnapshot } from "@zcode/shared";
import { zaicodeSaipenSnapshotFromV1, type ZaicodeSaipenSnapshot } from "../src/zaicode/zaicodeSaipenModel.js";
import { assembleZaicodeProjectRuntime, sameZaicodeProjectPath, zaicodeSaipenHeadline } from "../src/zaicode/zaicodeProjectRuntime.js";
import { saipenV1Fixture, saipenV1Task } from "./zaicodeSaipenV1Fixture.js";

const goal = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "g1",
  status,
  auto: true,
  objective: "x",
  constraints: [],
  acceptance: [],
  blocked: null,
  closed: null,
  closed_by: null,
  evidence: null,
  ...extra,
});

const view = (overrides: Record<string, unknown> = {}) => zaicodeSaipenSnapshotFromV1(saipenV1Fixture(overrides), 1);

function snapshot(saipen: ZaicodeSaipenSnapshot | null, extra: { running?: number; waiting?: number; workers?: number } = {}): ZaicodeProjectRuntimeSnapshot {
  const at = (n = 0) => Array.from({ length: n }, () => ({ workspacePath: "V:\\proj" }));
  return assembleZaicodeProjectRuntime({
    projectPath: "V:/proj/",
    saipen,
    running: at(extra.running),
    waiting: at(extra.waiting),
    workers: Array.from({ length: extra.workers ?? 0 }, () => ({ projectPath: "v:\\PROJ", exitCode: null })),
  });
}

test("saipen json becomes the protocol projection", () => {
  const projection = zaicodeSaipenProjectionFromV1(saipenV1Fixture(), 7);
  assert.equal(projection.source, "saipen");
  assert.equal(projection.protocolVersion, "0.0.1");
  assert.equal(projection.goalState, "active");
  assert.equal(projection.objective, "Ship the composer strip");
  assert.equal(projection.blocker, null);
  assert.equal(projection.claimedTicket, "T2");
  assert.equal(projection.topWorkableTicket, "T4");
  assert.equal(projection.closureComplete, false);
  assert.deepEqual(projection.parkedWork, ["T5: WAIT: operator decides", "T6: flaky build"]);
  assert.equal(projection.pendingHandoffs, 1);
  assert.equal(projection.readAt, 7);
  // A goal SAIPEN does not drive on its own is paused, never driven.
  assert.equal(zaicodeSaipenProjectionFromV1(saipenV1Fixture({ goal: goal("open", { auto: false }) }), 1).goalState, "paused");
  assert.equal(zaicodeSaipenProjectionFromV1(saipenV1Fixture({ goal: goal("weird") }), 1).goalState, "paused");
  assert.equal(zaicodeSaipenProjectionFromV1(saipenV1Fixture({ goal: null }), 1).goalState, "none");
});

test("one verdict: blocked and waiting before running, running before open work, done only when SAIPEN says so", () => {
  const open = view();
  // Open work but nothing runs: pending, not "working".
  assert.equal(zaicodeProjectRuntimeState(snapshot(open)).state, "pending");
  // Something runs for this project (paths compared case/slash-insensitively).
  assert.equal(zaicodeProjectRuntimeState(snapshot(open, { running: 1 })).state, "working");
  assert.equal(zaicodeProjectRuntimeState(snapshot(open, { workers: 2 })).state, "working");
  // A session waiting for the human outranks running work.
  assert.equal(zaicodeProjectRuntimeState(snapshot(open, { running: 1, waiting: 1 })).state, "waiting");
  // A blocked goal outranks everything; only a person-liftable blocker is orange.
  const blocked = view({ goal: goal("blocked", { blocked: "ACTIVE_DEPENDENCY:T5 -- paused" }) });
  assert.equal(zaicodeProjectRuntimeState(snapshot(blocked, { running: 1 })).state, "blocked");
  const human = view({ goal: goal("blocked", { blocked: "OPERATOR_REQUIRED: sign the release" }) });
  assert.equal(zaicodeProjectRuntimeState(snapshot(human)).state, "waiting");
  // Done comes from SAIPEN's goal, even when tasks stay blocked.
  const done = zaicodeProjectRuntimeState(snapshot(view({ goal: goal("done") })));
  assert.equal(done.state, "done");
  assert.equal(done.label, "DONE · 2 parked");
  const paused = zaicodeProjectRuntimeState(snapshot(view({ goal: goal("open", { auto: false }) })));
  assert.equal(paused.label, "PAUSED");
  assert.equal(zaicodeProjectRuntimeState(snapshot(view({ goal: null }))).label, "NO GOAL");
  // No store: idle.
  assert.equal(zaicodeProjectRuntimeState(snapshot(null)).state, "idle");
});

test("paths compare like Windows does", () => {
  assert.equal(sameZaicodeProjectPath("V:\\A\\b\\", "v:/a/B"), true);
  assert.equal(sameZaicodeProjectPath("V:/a", "V:/ab"), false);
});

test("surface headlines print SAIPEN's state and never the active task twice", () => {
  const headline = zaicodeSaipenHeadline(view());
  assert.equal(headline?.phase, "ACTIVE");
  assert.equal(headline?.task, "T2");
  assert.equal(headline?.nextAction, "wire the style button");
  assert.equal(headline?.blocker, null);
  assert.deepEqual(headline?.nextTicket, { id: "T4", title: "title T4" });
  const only = zaicodeSaipenHeadline(view({ tasks: [saipenV1Task("T2", "active")], task_order: [] }));
  assert.equal(only?.nextTicket, null);
  assert.equal(zaicodeSaipenHeadline(null), null);
});
