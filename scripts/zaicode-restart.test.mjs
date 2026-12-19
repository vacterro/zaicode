// T61: Playwright can finish closing the transport before Electron finishes quitting.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { shutdown } from "../packages/desktop/scripts/verify-t427-audit-autopilot.cjs";
import { goalPhases } from "../packages/desktop/scripts/live-goal-phase.cjs";

test("shutdown lets the launched process finish after close resolves", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 300)"], {
    windowsHide: true,
  });
  const calls = [];
  const app = {
    process: () => {
      calls.push("process");
      return child;
    },
    close: async () => { calls.push("close"); },
  };
  await shutdown({ app, pid: child.pid });
  assert.deepEqual(calls, ["process", "close"]);
  assert.equal(child.exitCode, 0);
});

test("only restart recovery holds the goal stream across a slow open", () => {
  const { script } = goalPhases.restart;
  const ctx = {};
  const normal = script("ACC-GOAL", {}, ctx);
  assert.ok(Number.isFinite(normal.stream));
  ctx.holdGoal = true;
  assert.equal(script("ACC-GOAL", {}, ctx).stream, Infinity);
  assert.deepEqual(script("QUALITY CHALLENGER ACC-GOAL", {}, ctx), normal);
  ctx.holdGoal = false;
  assert.deepEqual(script("ACC-GOAL", {}, ctx), normal);
});
