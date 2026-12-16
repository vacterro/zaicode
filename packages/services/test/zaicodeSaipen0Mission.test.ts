import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseSaipenV1,
  SAIPEN_V1_SCHEMA,
  type SaipenV1Snapshot,
} from "../src/zaicode/zaicodeSaipenV1.js";
import {
  readSaipen0MissionSnapshot,
  saipen0MissionSnapshotFrom,
  saipenV1TicketStates,
} from "../src/zaicode/zaicodeSaipen0Mission.js";
import { classifySaipenMissionDisposition } from "../src/zaicode/zaicodeSaipenMissionFormat.js";

/**
 * The SAIPEN 0.0.1 Director adapter: one `saipen json` snapshot mapped onto the
 * mission snapshot the Director reads. The mapping must put every decision in
 * the right disposition (RUNNABLE / BLOCKED / TERMINAL) and keep a 0.x project
 * with no goal, no tasks or no binary an honest answer instead of a silent pass.
 */

function json(goal: unknown = OPEN, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: SAIPEN_V1_SCHEMA,
    version: "0.0.1",
    present: true,
    root: "C:\\p",
    goal,
    checkpoint: { goal: "g1", updated: "", head: "", next: "wire the lexer", done: [], notes: [] },
    memory: [],
    checks_configured: ["pnpm test"],
    evidence: { proof: [], problems: [] },
    inbox: { pending: ["h1", "h2"], taken: [] },
    tasks: [
      { id: "T1", title: "Parser", status: "active", priority: 1, after: [], waiting_on: [], accept: ["fixtures green"], progress: null, blocked: null, evidence: null, session: "s", created: "", updated: "", closed: null, body: "port the parser" },
      { id: "T2", title: "Lexer", status: "todo", priority: 2, after: ["T1"], waiting_on: [], accept: [], progress: null, blocked: null, evidence: null, session: null, created: "", updated: "", closed: null, body: "" },
      { id: "T3", title: "Done one", status: "done", priority: null, after: [], waiting_on: [], accept: [], progress: null, blocked: null, evidence: "ok", session: null, created: "", updated: "", closed: "2026-12-15T16:00:00Z", body: "" },
    ],
    task_order: ["T1", "T2"],
    ...extra,
  });
}

const OPEN = {
  id: "g1",
  status: "open",
  auto: true,
  objective: "## Port the parser\nkeep flags",
  constraints: ["no regressions"],
  acceptance: ["fixtures 1-30 green", "typecheck clean"],
  blocked: null,
  closed: null,
  closed_by: null,
  evidence: null,
};

function parse(text: string): SaipenV1Snapshot {
  const parsed = parseSaipenV1(text);
  assert.equal(parsed.ok, true);
  return parsed.ok ? parsed.snapshot : (undefined as never);
}

test("1. an open autonomous goal is RUNNABLE for the Director, with the v1 facts", () => {
  const snapshot = parse(json());
  const mission = saipen0MissionSnapshotFrom("C:\\p", snapshot, { exe: "saipen.exe" });
  assert.equal(mission.governed, true);
  assert.equal(mission.ok, true);
  assert.equal(mission.missionCard?.ticket_id, "g1");
  assert.equal(mission.missionCard?.objective, OPEN.objective);
  assert.equal(mission.missionCard?.verify, "fixtures 1-30 green\ntypecheck clean");
  assert.deepEqual(mission.missionCard?.completion_proof.required_checks, ["pnpm test"]);
  assert.equal(mission.autonomy?.next_action, "wire the lexer");
  // T1 is active in another session ("s") and T2 waits for T1: neither is
  // workable here. task_order lists unfinished work, not executable work.
  assert.deepEqual(mission.autonomy?.workable_work, []);
  assert.equal(mission.autonomy?.verdict, "RUN_WORK");
  assert.deepEqual(mission.inbox, { pending: ["h1", "h2"], taken: [] });
  const disp = classifySaipenMissionDisposition(mission);
  assert.equal(disp.kind, "RUNNABLE");
  assert.equal(disp.kind === "RUNNABLE" ? disp.ticketId : "", "g1");
  assert.equal(disp.kind === "RUNNABLE" ? disp.nextCommand : "", "saipen brief");
});

test("2. task statuses map onto the Director ticket vocabulary", () => {
  const mission = saipen0MissionSnapshotFrom("C:\\p", parse(json()));
  assert.deepEqual(saipenV1TicketStates(parse(json())), { T1: "DOING", T2: "TODO", T3: "DONE" });
  assert.deepEqual(mission.ticketStates, { T1: "DOING", T2: "TODO", T3: "DONE" });
});

test("3. blocked goal is WAITING/blocked; paused stops; done and no-goal are terminal only with nothing left", () => {
  const bare = { tasks: [], task_order: [], inbox: { pending: [], taken: [] } };
  const blocked = saipen0MissionSnapshotFrom("C:\\p", parse(json({ ...OPEN, status: "blocked", blocked: "API key from the owner" }, bare)));
  const blockedDisp = classifySaipenMissionDisposition(blocked);
  assert.equal(blockedDisp.kind, "BLOCKED");
  assert.match(blockedDisp.kind === "BLOCKED" ? blockedDisp.reason : "", /API key from the owner/);
  assert.equal(blockedDisp.kind === "BLOCKED" ? blockedDisp.requiresHuman : true, false);

  // The same blocked goal while T1 is active in another session: that session's work, awaited.
  const owned = saipen0MissionSnapshotFrom("C:\\p", parse(json({ ...OPEN, status: "blocked", blocked: "API key from the owner" })));
  assert.equal(classifySaipenMissionDisposition(owned).kind, "AWAIT_WORKER");

  const paused = saipen0MissionSnapshotFrom("C:\\p", parse(json({ ...OPEN, auto: false })));
  const pausedDisp = classifySaipenMissionDisposition(paused);
  assert.equal(pausedDisp.kind, "BLOCKED");
  assert.equal(pausedDisp.kind === "BLOCKED" ? pausedDisp.requiresHuman : false, true);

  const done = saipen0MissionSnapshotFrom("C:\\p", parse(json({ ...OPEN, status: "done" }, bare)));
  assert.equal(classifySaipenMissionDisposition(done).kind, "TERMINAL");

  const noGoal = saipen0MissionSnapshotFrom("C:\\p", parse(json(null, bare)));
  assert.equal(classifySaipenMissionDisposition(noGoal).kind, "TERMINAL");
});

test("4. a snapshot with present:false is a plain project, not a governed one", () => {
  const snapshot = parse(JSON.stringify({ schema: SAIPEN_V1_SCHEMA, version: "0.0.1", present: false }));
  const mission = saipen0MissionSnapshotFrom("C:\\p", snapshot);
  assert.equal(mission.governed, false);
  assert.equal(mission.ok, true);
  assert.equal(classifySaipenMissionDisposition(mission).kind, "NOT_GOVERNED");
});

test("5. the reader runs saipen json and maps it; a failure is ok:false with the reason", async () => {
  const calls: Array<{ exe: string; args: string[]; cwd: string }> = [];
  const ok = await readSaipen0MissionSnapshot("C:\\p", {
    exe: "C:\\Users\\u\\.saipen0\\bin\\saipen.exe",
    run: async (exe, args, cwd) => {
      calls.push({ exe, args, cwd });
      return json();
    },
  });
  assert.deepEqual(calls, [
    { exe: "C:\\Users\\u\\.saipen0\\bin\\saipen.exe", args: ["json"], cwd: "C:\\p" },
  ]);
  assert.equal(ok.ok, true);
  assert.equal(ok.governed, true);
  assert.equal(classifySaipenMissionDisposition(ok).kind, "RUNNABLE");

  const failed = await readSaipen0MissionSnapshot("C:\\p", {
    exe: "saipen.exe",
    run: async () => {
      throw new Error("exit 1");
    },
  });
  assert.equal(failed.governed, true);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /saipen json failed: exit 1/);
  assert.equal(classifySaipenMissionDisposition(failed).kind, "UNAVAILABLE");
});

test("6. an outdated binary in a 0.x project is UNAVAILABLE with the reason, not a plain project", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zaicode-saipen0-mission-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".saipen"));
  writeFileSync(join(root, ".saipen", "format"), "saipen-rebirth 1\n");
  const mission = await readSaipen0MissionSnapshot(root, {
    exe: "C:\\old\\saipen.exe",
    run: async () => JSON.stringify({ schema: SAIPEN_V1_SCHEMA, version: "0.0.1", present: false }),
  });
  assert.equal(mission.governed, true);
  assert.equal(mission.ok, false);
  assert.match(mission.error ?? "", /does not see the 0\.x store/);
  assert.equal(classifySaipenMissionDisposition(mission).kind, "UNAVAILABLE");
});
