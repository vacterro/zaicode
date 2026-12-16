import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSaipenV1 } from "../src/zaicode/zaicodeSaipenV1.js";
import { readSaipenMissionSnapshot } from "../src/zaicode/zaicodeSaipenMissionCard.js";
import { classifySaipenMissionDisposition } from "../src/zaicode/zaicodeSaipenMissionFormat.js";
import { readSaipen0MissionSnapshot } from "../src/zaicode/zaicodeSaipen0Mission.js";
import {
  readSaipen0Brief,
  runSaipen0ClaudeHook,
  saipen0HookContext,
} from "../src/zaicode/zaicodeSaipen0Hook.js";

/**
 * Step (f) acceptance at the state/adapter level with the REAL SAIPEN 0.0.1
 * binary (no mock): without SAIPEN a project stays a plain one; with SAIPEN a
 * goal + checkpoint survive SessionStart (CLEAR), a bare `cc` resumes it, a
 * second read from disk (app restart) still sees it, and the Director reads
 * the gate decision from `saipen json`.
 *
 * The binary path is `%USERPROFILE%/.saipen0/bin/saipen.exe` (override with
 * SAIPEN0_TEST_EXE); the test is skipped on a machine without it.
 * The release acceptance names the binary the candidate ships in
 * SAIPEN0_TEST_EXE and sets SAIPEN0_TEST_REQUIRED=1: then a missing binary
 * fails instead of skipping.
 */
const EXE = process.env.SAIPEN0_TEST_EXE || join(homedir(), ".saipen0", "bin", "saipen.exe");
const skip = existsSync(EXE) || process.env.SAIPEN0_TEST_REQUIRED === "1" ? false : "SAIPEN 0.0.1 binary is not on this machine";

function saipen(cwd: string, args: string[]): string {
  return execFileSync(EXE, args, { cwd, encoding: "utf8" });
}

test("f-1: without SAIPEN the project stays a plain one (no errors, no waiting)", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-saipen0-plain-"));
  try {
    const read = await readSaipenV1(dir, { exe: EXE });
    assert.equal(read.decision.kind, "absent");

    const mission0 = await readSaipen0MissionSnapshot(dir, { exe: EXE });
    assert.equal(mission0.governed, false);
    assert.equal(mission0.ok, true);

    const mission = await readSaipenMissionSnapshot(dir, {}, { saipen0: { exe: EXE } });
    assert.equal(mission.governed, false);
    assert.equal(mission.ok, true);
    assert.equal(classifySaipenMissionDisposition(mission).kind, "NOT_GOVERNED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("f-2: with SAIPEN — CLEAR (SessionStart), bare cc, restart and Director all read saipen.v1", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-saipen0-live-"));
  const dir = join(root, "project");
  const home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const previousHome = process.env.SAIPEN0_HOME;
  process.env.SAIPEN0_HOME = home;
  try {
    saipen(dir, ["init"]);
    saipen(dir, ["goal", "set", "Port the widget\nkeep flags"]);
    saipen(dir, ["checkpoint", "--next", "wire the lexer"]);

    const read = await readSaipenV1(dir, { exe: EXE });
    assert.equal(read.decision.kind, "continuable");
    const goal = read.decision.kind === "continuable" ? read.decision.goal : "";
    assert.ok(goal.length > 0, "goal id is present");
    assert.equal(read.decision.kind === "continuable" ? read.decision.next : "", "wire the lexer");
    assert.match(read.snapshot?.goal?.objective ?? "", /Port the widget/);

    // CLEAR (SessionStart): the brief returns the objective and the checkpoint.
    const start = await runSaipen0ClaudeHook(dir, "SessionStart", { sessionId: "sess-f" }, { exe: EXE });
    assert.equal(start.ok, true);
    const startContext = saipen0HookContext(start.ok ? start.output : null) ?? "";
    assert.match(startContext, /Port the widget/);
    assert.match(startContext, /wire the lexer/);

    // A bare `cc` resumes the goal from its checkpoint, through the 0.0.1 hook.
    const cc = await runSaipen0ClaudeHook(
      dir,
      "UserPromptSubmit",
      { sessionId: "sess-f", prompt: "cc" },
      { exe: EXE },
    );
    assert.equal(cc.ok, true);
    const ccContext = saipen0HookContext(cc.ok ? cc.output : null) ?? "";
    assert.match(ccContext, /SAIPEN cc: resume the goal/);
    assert.ok(ccContext.includes(goal), "the resume instruction names this goal");

    // App restart: a fresh read from disk still returns the same goal + checkpoint.
    const restarted = await readSaipenV1(dir, { exe: EXE });
    assert.equal(restarted.decision.kind, "continuable");
    assert.equal(restarted.decision.kind === "continuable" ? restarted.decision.goal : "", goal);
    assert.equal(restarted.decision.kind === "continuable" ? restarted.decision.next : "", "wire the lexer");

    // Director reads the same goal from `saipen json`.
    const mission = await readSaipenMissionSnapshot(dir, {}, { saipen0: { exe: EXE } });
    assert.equal(mission.governed, true);
    assert.equal(mission.ok, true);
    const disp = classifySaipenMissionDisposition(mission);
    assert.equal(disp.kind, "RUNNABLE");
    assert.equal(disp.kind === "RUNNABLE" ? disp.ticketId : "", goal);
    assert.equal(mission.missionCard?.objective, "Port the widget\nkeep flags");

    const brief = await readSaipen0Brief(dir, { exe: EXE });
    assert.equal(brief.ok, true);
    assert.match(brief.ok ? brief.text : "", /Port the widget/);
    // `saipen init` writes the canonical `.saipen/` on 0.0.1 builds that know it,
    // and `.saipen0/` on older or beside an 8.x `.saipen/`.
    const store = existsSync(join(dir, ".saipen", "goal.md")) ? ".saipen" : ".saipen0";
    assert.ok(existsSync(join(dir, store, "goal.md")));
  } finally {
    if (previousHome === undefined) delete process.env.SAIPEN0_HOME;
    else process.env.SAIPEN0_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});
