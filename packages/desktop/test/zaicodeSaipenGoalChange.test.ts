import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readSaipenV1, resolveSaipen0Executable } from "@zcode/services/zaicode/saipenV1";
import type { SaipenV1Snapshot, ZaicodeSaipen0Read } from "@zcode/shared";
import { changeZaicodeSaipenGoal, zaicodeSaipenGoalArgs } from "../src/main/zaicodeSaipen0Read.js";

const GOAL = "g20261217T152413Z-16bc71";

function deps(status: string, id = GOAL) {
  const ran: string[][] = [];
  const read = async (): Promise<ZaicodeSaipen0Read> => ({
    snapshot: { goal: { id, status } } as unknown as SaipenV1Snapshot,
    reason: null,
    readAt: 1,
  });
  return {
    ran,
    exe: () => "saipen.exe",
    read,
    run: async (_exe: string, args: string[]) => {
      ran.push(args);
    },
  };
}

test("unblock resumes exactly the goal the operator saw", async () => {
  const host = deps("blocked");
  await changeZaicodeSaipenGoal({ projectPath: "V:/work/demo", goalId: GOAL, action: "unblock" }, host);
  assert.deepEqual(host.ran, [["goal", "resume", "--goal", GOAL]]);
});

test("a goal that was paused, closed or replaced meanwhile is left alone", async () => {
  for (const host of [deps("open"), deps("done"), deps("blocked", "g20261217T160000Z-ffffff")]) {
    for (const action of ["unblock", "done"] as const) {
      await assert.rejects(
        changeZaicodeSaipenGoal({ projectPath: "V:/work/demo", goalId: GOAL, action }, host),
        /no longer blocked/,
      );
    }
    assert.deepEqual(host.ran, []);
  }
});

test("a goal id that could be read as an option is refused", () => {
  assert.throws(() => zaicodeSaipenGoalArgs({ goalId: "--override", action: "done" }), /not a SAIPEN goal id/);
  assert.throws(() => zaicodeSaipenGoalArgs({ goalId: "g1 --x", action: "unblock" }), /not a SAIPEN goal id/);
});

test("without a SAIPEN binary the change fails and says so", async () => {
  const host = { ...deps("blocked"), exe: () => null };
  await assert.rejects(
    changeZaicodeSaipenGoal({ projectPath: "V:/work/demo", goalId: GOAL, action: "done" }, host),
    /binary not found/,
  );
});

const EXE = process.env.SAIPEN0_TEST_EXE || resolveSaipen0Executable();
const skip = EXE && existsSync(EXE) ? false : "SAIPEN 0.0.1 binary is not on this machine";

test("the real binary: a blocked goal is unblocked, blocked again and closed by the operator", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "zaicode-saipen-goal-"));
  const project = join(root, "project");
  mkdirSync(project);
  // SAIPEN's own home (journal, style) stays out of the test.
  const home = process.env.SAIPEN0_HOME;
  process.env.SAIPEN0_HOME = join(root, "home");
  const saipen = (...args: string[]) => execFileSync(EXE!, args, { cwd: project, encoding: "utf8" });
  const read = async (): Promise<ZaicodeSaipen0Read> => {
    const { snapshot, reason } = await readSaipenV1(project, { exe: EXE });
    return { snapshot, reason, readAt: Date.now() };
  };
  const run = async (exe: string, args: string[], cwd: string) => {
    execFileSync(exe, args, { cwd, encoding: "utf8" });
  };
  const host = { exe: () => EXE, read, run };
  try {
    saipen("init");
    saipen("goal", "set", "ship it");
    saipen("goal", "block", "waits for a key");
    const goalId = (await read()).snapshot!.goal!.id;

    const open = await changeZaicodeSaipenGoal({ projectPath: project, goalId, action: "unblock" }, host);
    assert.equal(open.snapshot?.goal?.status, "open");
    assert.equal(open.snapshot?.goal?.auto, true);
    assert.equal(open.snapshot?.goal?.blocked, null);

    saipen("goal", "block", "waits for a key");
    const done = await changeZaicodeSaipenGoal({ projectPath: project, goalId, action: "done" }, host);
    assert.equal(done.snapshot?.goal?.status, "done");
    assert.match(done.snapshot?.goal?.evidence ?? "", /closed by the operator in ZAICODE/);
  } finally {
    if (home === undefined) delete process.env.SAIPEN0_HOME;
    else process.env.SAIPEN0_HOME = home;
    rmSync(root, { recursive: true, force: true });
  }
});
