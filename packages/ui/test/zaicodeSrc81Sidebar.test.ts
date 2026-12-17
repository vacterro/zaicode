import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_RUNTIME_STATE_COLOR,
  ZAICODE_WAITING_COLOR,
  isZaicodeHumanBlocker,
  zaicodeProjectRuntimeState,
  type ZaicodeProjectRuntimeSnapshot,
} from "@zcode/shared";
import { saipenBoardShares, zaicodeSaipenSnapshotFromV1 } from "../src/zaicode/zaicodeSaipenModel.js";
import { saipenV1Fixture, saipenV1Task } from "./zaicodeSaipenV1Fixture.js";
import { assembleZaicodeProjectRuntime } from "../src/zaicode/zaicodeProjectRuntime.js";

// SRC-081: "let the BLOCKED strip be orange exactly when a HUMAN is awaited, and red only for
// a real BLOCKED"; "an outline for the selected project"; "in the third (MAIN) view the TODO
// meter is shown on the other side too".

const source = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");

const TASKS = [
  saipenV1Task("T116", "active"),
  saipenV1Task("T120", "todo"),
  saipenV1Task("T1", "done"),
  saipenV1Task("T9", "blocked", { blocked: "OPERATOR_REQUIRED: needs a human-run desktop session" }),
  saipenV1Task("T94", "blocked", { blocked: "OPERATOR_REQUIRED: live multi-monitor acceptance" }),
  saipenV1Task("T113", "blocked", { blocked: "ACTIVE_DEPENDENCY:T116 -- PAUSED" }),
  saipenV1Task("T200", "blocked", { blocked: "gate stays red after two fix cycles" }),
];

test("only a blocker a person can lift counts as waiting for a human", () => {
  for (const human of ["OPERATOR_REQUIRED: needs a desktop session", "WAIT: operator", "WAIT: manual-verify -- run it", "HUMAN_REQUIRED", "awaiting human review"]) {
    assert.equal(isZaicodeHumanBlocker(human), true, human);
  }
  for (const blocked of ["ACTIVE_DEPENDENCY:T-116 -- PAUSED", "gate stays red", "HUMANE handling", "", null, undefined, "DEBT_SNAPSHOT_FOREIGN_PROJECT"]) {
    assert.equal(isZaicodeHumanBlocker(blocked), false, String(blocked));
  }
});

test("the task counts separate tasks that wait for a person from tasks that are BLOCKED", () => {
  const snapshot = zaicodeSaipenSnapshotFromV1(saipenV1Fixture({ tasks: TASKS, task_order: ["T120"] }), 1);
  assert.deepEqual(snapshot.counts, { doing: 1, todo: 1, done: 1, blocked: 4, humanBlocked: 2 });
  const shares = saipenBoardShares(snapshot)!;
  assert.equal(shares.total, 7);
  assert.ok(Math.abs(shares.human - 2 / 7) < 1e-9, "two of seven wait for a person");
  assert.ok(Math.abs(shares.blocked - 2 / 7) < 1e-9, "two of seven are blocked for real");
  assert.ok(Math.abs(shares.blocked + shares.human + shares.todo + shares.done - 1) < 1e-9, "the segments sum to 1");
  // Counts without the split still draw every blocked task red.
  const old = saipenBoardShares({ ...snapshot, counts: { doing: 1, todo: 1, done: 1, blocked: 4 } })!;
  assert.equal(old.human, 0);
  assert.ok(Math.abs(old.blocked - 4 / 7) < 1e-9);
});

function verdictFor(blocker: string | null, waiting = 0) {
  const goal = {
    id: "g1",
    status: blocker ? "blocked" : "open",
    auto: true,
    objective: "x",
    constraints: [],
    acceptance: [],
    blocked: blocker,
    closed: null,
    closed_by: null,
    evidence: null,
  };
  const saipen = zaicodeSaipenSnapshotFromV1(saipenV1Fixture({ goal, tasks: [saipenV1Task("T1", "active")], task_order: [] }), 1);
  const at = (n: number) => Array.from({ length: n }, () => ({ workspacePath: "V:/proj/" }));
  const runtime: ZaicodeProjectRuntimeSnapshot = assembleZaicodeProjectRuntime({ projectPath: "V:/proj", saipen, running: [], waiting: at(waiting), workers: [] });
  return zaicodeProjectRuntimeState(runtime);
}

test("a project waiting for you is orange; a project really BLOCKED stays red", () => {
  const human = verdictFor("OPERATOR_REQUIRED: acceptance on a Windows desktop");
  assert.equal(human.state, "waiting");
  assert.equal(human.label, "WAITING FOR YOU");
  const hard = verdictFor("ACTIVE_DEPENDENCY:T-9 -- paused");
  assert.equal(hard.state, "blocked");
  assert.equal(ZAICODE_RUNTIME_STATE_COLOR.waiting, ZAICODE_WAITING_COLOR);
  assert.equal(ZAICODE_RUNTIME_STATE_COLOR.blocked, "var(--color-destructive)");
  assert.notEqual(ZAICODE_RUNTIME_STATE_COLOR.waiting, ZAICODE_RUNTIME_STATE_COLOR.blocked);
  // A session waiting for an answer is a person needed, too.
  assert.equal(verdictFor(null, 1).state, "waiting");
});

test("the sidebar row: orange segment for a human, red for BLOCKED; the open project is outlined; MAIN shows its TODO meter on the top edge", () => {
  const row = source("WorkspaceSidebarItem.tsx");
  assert.match(row, /data-zaicode-board-human/);
  assert.match(row, /background: ZAICODE_WAITING_COLOR/);
  assert.match(row, /data-zaicode-board-blocked/);
  assert.match(row, /data-zaicode-project-selected=\{isZaicodeProductMode\(\) && isActiveWorkspace \? "" : undefined\}/);
  assert.match(source("zaicode/zaicodeBevels.ts"), /\[data-zaicode-project-selected\][\s\S]*?outline: 2px solid/, "the whole open project row carries a persistent two-pixel outline");
  const meter = /data-zaicode-main-todo-meter=\{zaicodeMainTask\.taskId\}/.exec(row);
  assert.ok(meter, "MAIN's own TODO meter is drawn on the project row");
  const before = row.slice(Math.max(0, meter!.index - 400), meter!.index);
  assert.match(before, /top-0/, "the meter sits on the top edge, opposite the bottom board strip");
  assert.match(row, /ZaicodeTodoMiniGauge/);
});
