// Run from packages/services:
//   node --import tsx --test test/zaicodeSaipen0DirectorNoFalseTerminal.test.ts
// SAIHANDOFF ZAICODE COMPLETE REBIRTH, P1 "Director false terminal": the
// SAIPEN 0.x adapter reported available work and a terminal disposition at
// once (goal null, T1 todo -> workable_work [T1], next_action "task T1",
// verdict IDLE, quiescent, classifier TERMINAL). The disposition must come
// from the whole authorized project state, by SAIPEN's own task rules.
import assert from "node:assert/strict";
import test from "node:test";
import { parseSaipenV1, SAIPEN_V1_SCHEMA, type SaipenV1Snapshot } from "../src/zaicode/zaicodeSaipenV1.js";
import { saipen0MissionSnapshotFrom, saipen0TaskAnalysis } from "../src/zaicode/zaicodeSaipen0Mission.js";
import { classifySaipenMissionDisposition, saipenMissionInputKeyPart } from "../src/zaicode/zaicodeSaipenMissionFormat.js";

type Task = { id: string; status: string; after?: string[]; session?: string | null; blocked?: string | null; priority?: number | null };

function task(t: Task) {
  return {
    id: t.id, title: `title ${t.id}`, status: t.status, priority: t.priority ?? null,
    after: t.after ?? [], waiting_on: [], accept: [], progress: null, blocked: t.blocked ?? null,
    evidence: null, session: t.session ?? null, created: "", updated: "", closed: null, body: "",
  };
}

const goal = (status: string, auto = true) => ({
  id: "g1", status, auto, objective: "ship it", constraints: [], acceptance: ["tests pass"],
  blocked: status === "blocked" ? "the vendor API key" : null, closed: null, closed_by: null, evidence: null,
});

function snap(input: { goal?: unknown; tasks?: Task[]; order?: string[]; pending?: string[]; taken?: string[] }): SaipenV1Snapshot {
  const tasks = input.tasks ?? [];
  const parsed = parseSaipenV1(JSON.stringify({
    schema: SAIPEN_V1_SCHEMA, version: "0.0.1", present: true, root: "C:\\p",
    goal: input.goal ?? null, checkpoint: null, memory: [], checks_configured: [],
    evidence: { proof: [], problems: [] },
    inbox: { pending: input.pending ?? [], taken: input.taken ?? [] },
    tasks: tasks.map(task),
    // SAIPEN's task_order: every unfinished task, waiting and blocked ones included.
    task_order: input.order ?? tasks.filter((t) => t.status !== "done").map((t) => t.id),
  }));
  assert.equal(parsed.ok, true);
  return parsed.ok ? parsed.snapshot : (undefined as never);
}

function judge(s: SaipenV1Snapshot, ownSessions: string[] = []) {
  const mission = saipen0MissionSnapshotFrom("C:\\p", s, { ownSessions });
  return { mission, auto: mission.autonomy!, disp: classifySaipenMissionDisposition(mission) };
}

/** No snapshot may say "work is available" and "terminal" at once. */
function consistent(r: ReturnType<typeof judge>) {
  if (r.disp.kind === "TERMINAL") {
    assert.deepEqual(r.auto.workable_work, [], "terminal with workable work");
    assert.equal(r.auto.next_action, null, "terminal with a next action");
    assert.equal(r.auto.actionable, false);
  }
  if (r.auto.actionable) assert.equal(r.auto.quiescent, false);
}

test("the reported reproduction: no goal, T1 todo, a pending handoff -> RUNNABLE on T1, never TERMINAL", () => {
  const r = judge(snap({ tasks: [{ id: "T1", status: "todo" }], pending: ["new"] }));
  consistent(r);
  assert.equal(r.disp.kind, "RUNNABLE");
  assert.equal(r.disp.kind === "RUNNABLE" ? r.disp.ticketId : null, "T1");
  assert.deepEqual(r.auto.workable_work, ["T1"]);
  assert.equal(r.auto.next_action, "task T1");
  assert.equal(r.auto.quiescent, false);
  assert.equal(r.mission.missionCard?.ticket_id, "T1");
});

test("a completed goal does not hide unrelated unfinished tasks, and its id/objective never label them", () => {
  const r = judge(snap({ goal: goal("done"), tasks: [{ id: "T1", status: "done" }, { id: "T2", status: "todo" }] }));
  consistent(r);
  assert.equal(r.disp.kind, "RUNNABLE");
  assert.equal(r.mission.missionCard?.ticket_id, "T2");
  assert.equal(r.mission.missionCard?.objective, "T2: title T2");
});

test("a blocked goal does not hold up an independent task", () => {
  const r = judge(snap({ goal: goal("blocked"), tasks: [{ id: "T1", status: "todo" }] }));
  consistent(r);
  assert.equal(r.disp.kind, "RUNNABLE");
  assert.match(r.auto.reason, /goal is blocked/);
  assert.equal(r.mission.missionCard?.ticket_id, "T1");
});

test("a blocked task does not hold up an independent one; its dependants wait", () => {
  const s = snap({
    tasks: [
      { id: "T1", status: "blocked", blocked: "needs the owner's key" },
      { id: "T2", status: "todo", after: ["T1"] },
      { id: "T3", status: "todo" },
    ],
  });
  const r = judge(s);
  consistent(r);
  assert.equal(r.disp.kind, "RUNNABLE");
  assert.deepEqual(r.auto.workable_work, ["T3"]);
  const a = saipen0TaskAnalysis(s);
  assert.deepEqual(a.blocked.map((t) => t.id), ["T1"]);
  assert.deepEqual(a.waiting.map((w) => [w.task.id, w.on]), [["T2", ["T1"]]]);
});

test("dependencies are respected: a todo task waiting on an unfinished one is not executable", () => {
  const r = judge(snap({ tasks: [{ id: "T1", status: "active", session: "sess_other" }, { id: "T2", status: "todo", after: ["T1"] }] }));
  consistent(r);
  assert.deepEqual(r.auto.workable_work, []);
  assert.equal(r.disp.kind, "AWAIT_WORKER");
  assert.match(r.disp.kind === "AWAIT_WORKER" ? r.disp.reason : "", /T1 \(session sess_other\)/);
});

test("a dependency that names no task keeps its dependant waiting (never silently runnable)", () => {
  const r = judge(snap({ tasks: [{ id: "T2", status: "todo", after: ["T9"] }] }));
  consistent(r);
  assert.equal(r.disp.kind, "BLOCKED");
  assert.match(r.disp.kind === "BLOCKED" ? r.disp.reason : "", /T2 waits for T9/);
});

test("ownership: another session's active task is not taken; the Director's own executor session resumes it", () => {
  const s = snap({ tasks: [{ id: "T1", status: "active", session: "sess_exec" }] });
  assert.equal(judge(s).disp.kind, "AWAIT_WORKER");
  const own = judge(s, ["sess_exec"]);
  consistent(own);
  assert.equal(own.disp.kind, "RUNNABLE");
  assert.equal(own.auto.active_work, "T1");
  assert.equal(own.auto.classification, "ACTIVE_WORK");
  // An unowned active task (no session ids from the host) is resumable by anyone.
  assert.equal(judge(snap({ tasks: [{ id: "T1", status: "active", session: null }] })).disp.kind, "RUNNABLE");
});

test("an explicit pause stops everything, even with actionable tasks and a blocked goal", () => {
  for (const g of [goal("open", false), goal("blocked", false)]) {
    const r = judge(snap({ goal: g, tasks: [{ id: "T1", status: "todo" }], pending: ["h"] }));
    consistent(r);
    assert.equal(r.disp.kind, "BLOCKED");
    assert.equal(r.disp.kind === "BLOCKED" ? r.disp.requiresHuman : false, true);
    assert.equal(r.auto.classification, "PAUSED");
    assert.equal(r.auto.may_mutate, false);
  }
});

test("only blocked work left: honest external blocking, not terminal and not runnable", () => {
  const r = judge(snap({ goal: goal("done"), tasks: [{ id: "T1", status: "blocked", blocked: "the vendor" }] }));
  consistent(r);
  assert.equal(r.disp.kind, "BLOCKED");
  assert.equal(r.disp.kind === "BLOCKED" ? r.disp.requiresHuman : true, false);
  assert.match(r.disp.kind === "BLOCKED" ? r.disp.reason : "", /T1 blocked: the vendor/);
});

test("an untrusted inbox file alone grants no execution authority: operator decision, not RUNNABLE, not TERMINAL", () => {
  const r = judge(snap({ pending: ["20261216-x.md"] }));
  consistent(r);
  assert.equal(r.disp.kind, "BLOCKED");
  assert.equal(r.auto.may_mutate, false);
  assert.equal(r.auto.actionable, false);
  assert.equal(r.auto.classification, "INBOX_PENDING");
  assert.equal(r.disp.kind === "BLOCKED" ? r.disp.requiresHuman : false, true);
});

test("an open autonomous goal is work, and lists only actionable tasks", () => {
  const r = judge(snap({ goal: goal("open"), tasks: [{ id: "T1", status: "blocked" }, { id: "T2", status: "todo" }] }));
  consistent(r);
  assert.equal(r.disp.kind, "RUNNABLE");
  assert.deepEqual(r.auto.workable_work, ["T2"]);
  assert.equal(r.mission.missionCard?.ticket_id, "g1");
});

test("genuinely complete: nothing invented", () => {
  for (const s of [
    snap({ goal: goal("done"), tasks: [{ id: "T1", status: "done" }], taken: ["old.md"] }),
    snap({}),
  ]) {
    const r = judge(s);
    consistent(r);
    assert.equal(r.disp.kind, "TERMINAL");
  }
});

test("working order follows SAIPEN's task_order, not file order", () => {
  const r = judge(snap({
    tasks: [{ id: "T1", status: "todo" }, { id: "T2", status: "todo" }, { id: "T3", status: "todo" }],
    order: ["T3", "T1", "T2"],
  }));
  assert.deepEqual(r.auto.workable_work, ["T3", "T1", "T2"]);
  assert.equal(r.auto.executable_work, "T3");
});

test("T52: dependency and write scope changes invalidate a decision on an unchanged goal", () => {
  const planned = judge(snap({ goal: goal("open"), tasks: [
    { id: "T1", status: "todo" }, { id: "T2", status: "todo" },
  ] })).mission;
  const waiting = judge(snap({ goal: goal("open"), tasks: [
    { id: "T1", status: "todo", after: ["T2"] }, { id: "T2", status: "todo" },
  ] })).mission;
  assert.equal(waiting.autonomy?.executable_work, "T2");
  assert.notDeepEqual(saipenMissionInputKeyPart(planned), saipenMissionInputKeyPart(waiting));
  const retargeted = structuredClone(planned);
  retargeted.missionCard!.write_scope = ["src/other.ts"];
  assert.notDeepEqual(saipenMissionInputKeyPart(planned), saipenMissionInputKeyPart(retargeted));
});
