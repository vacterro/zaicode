import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deliverSaipen0Handoff } from "../src/zaicode/zaicodeSaipen0Inbox.js";
import {
  runSaipen0ClaudeHook,
  saipen0HookContext,
} from "../src/zaicode/zaicodeSaipen0Hook.js";

/**
 * SAIHANDOFF XXVIII C: continuity wiring against the re-pinned REAL binary.
 * SessionStart -> brief; UserPromptSubmit `cc` -> goal resume instruction;
 * Stop -> {"decision":"block","reason":...} while the goal/tasks/inbox are
 * actionable, and silence once `saipen goal pause` withdraws the authorization.
 * The Stop answer is SAIPEN's whole contract; no ZAICODE loop on top.
 * The release acceptance names the binary the candidate ships in
 * SAIPEN0_TEST_EXE and sets SAIPEN0_TEST_REQUIRED=1: then a missing binary
 * fails instead of skipping.
 */
const EXE = process.env.SAIPEN0_TEST_EXE || join(homedir(), ".saipen", "bin", "saipen.exe");
const skip = existsSync(EXE) || process.env.SAIPEN0_TEST_REQUIRED === "1" ? false : "SAIPEN 0.0.1 binary is not on this machine";

function saipen(cwd: string, args: string[]): string {
  return execFileSync(EXE, args, { cwd, encoding: "utf8" });
}

test("XXVIII-C: SessionStart brief, cc resume, Stop block, and goal pause ends the run", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-saipen0-continuity-"));
  const dir = join(root, "project");
  const home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  const previousHome = process.env.SAIPEN0_HOME;
  process.env.SAIPEN0_HOME = home;
  const sessionId = "sess-xxviii-c";
  try {
    saipen(dir, ["init"]);
    saipen(dir, ["goal", "set", "Port the widget\nkeep flags"]);
    saipen(dir, ["checkpoint", "--next", "wire the lexer"]);
    saipen(dir, ["task", "add", "Parser", "--do", "fixtures 1-30 green"]);

    // SessionStart injects the brief (goal, checkpoint, task list).
    const start = await runSaipen0ClaudeHook(dir, "SessionStart", { sessionId }, { exe: EXE });
    assert.equal(start.ok, true);
    const startText = saipen0HookContext(start.ok ? start.output : null) ?? "";
    assert.match(startText, /Port the widget/);
    assert.match(startText, /wire the lexer/);

    // UserPromptSubmit with bare `cc` resumes and authorizes this session.
    const cc = await runSaipen0ClaudeHook(dir, "UserPromptSubmit", { sessionId, prompt: "cc" }, { exe: EXE });
    assert.equal(cc.ok, true);
    const ccText = saipen0HookContext(cc.ok ? cc.output : null) ?? "";
    assert.match(ccText, /SAIPEN cc: (?:resume the goal|execution first)/);

    // Stop answers "block" with a reason while actionable work remains.
    const stop1 = await runSaipen0ClaudeHook(dir, "Stop", { sessionId }, { exe: EXE });
    assert.equal(stop1.ok, true);
    const out1 = stop1.ok ? stop1.output : null;
    assert.equal(out1?.decision, "block", `expected block, got ${JSON.stringify(out1)}`);
    assert.ok((out1?.reason ?? "").length > 0, "the block carries a reason for the model");

    // Progress keeps the run going: a new checkpoint step, then a handoff arrives.
    saipen(dir, ["checkpoint", "--next", "wire the lexer (step 2)"]);
    // A handoff waiting in audit/ingest keeps the run going (inbox work).
    const delivered = deliverSaipen0Handoff({ projectPath: dir, text: "# XXVIII-C probe\n", title: "probe" });
    assert.equal(delivered.ok, true);
    const stop2 = await runSaipen0ClaudeHook(dir, "Stop", { sessionId }, { exe: EXE });
    assert.equal(stop2.ok ? stop2.output?.decision : null, "block");

    // `saipen goal pause` withdraws the authorization: Stop is silent (allow).
    saipen(dir, ["goal", "pause"]);
    // Also archive the probe handoff so nothing else is left actionable.
    if (delivered.ok) saipen(dir, ["handoff", "done", delivered.name, "--result", "probe done"]);
    const stop3 = await runSaipen0ClaudeHook(dir, "Stop", { sessionId }, { exe: EXE });
    assert.equal(stop3.ok, true);
    assert.equal(stop3.ok ? stop3.output : null, null, "paused + no pending work -> hook allows the stop");
  } finally {
    if (previousHome === undefined) delete process.env.SAIPEN0_HOME;
    else process.env.SAIPEN0_HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});
