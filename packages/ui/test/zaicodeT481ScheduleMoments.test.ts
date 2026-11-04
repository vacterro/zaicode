import assert from "node:assert/strict";
import test from "node:test";
import {
  createZaicodeAutostartJob, evaluateZaicodeAutostartJob,
  markZaicodeWindowsStartingOnUse,
  type ZaicodeAutostartDecision, type ZaicodeLimitSnapshot, type ZaicodeLimitWindow,
} from "../../shared/src/zaicode-engines.js";
import { zaicodeScheduleMoments } from "../src/zaicode/zaicodeScheduler.js";

const reset = 1_800_000_000_000;
const accountId = "codex:fixture";
const window = (patch: Partial<ZaicodeLimitWindow> = {}): ZaicodeLimitWindow => ({
  key: "five_hour", label: "5h", group: "", groupLabel: "", remainingPercent: 25,
  resetsAt: reset, durationMinutes: 300, gatedBy: null, assumedFull: false, startsOnUse: false, ...patch,
});
const snapshot = (windows: ZaicodeLimitWindow[]): ZaicodeLimitSnapshot => ({
  accountId, windows, fetchedAt: reset + 5_000, plan: null, error: null,
});
const job = createZaicodeAutostartJob({ id: "moments", projectPath: "C:/fixture", engineId: accountId, trigger: "everyReset" }, reset - 60_000);

type Decision = Pick<ZaicodeAutostartDecision, "state" | "dueAt">;
const decision = (state: ZaicodeAutostartDecision["state"], dueAt: number | null): Decision => ({ state, dueAt });

test("T-481: a missed recurring occurrence is a LAST fact and never occupies Next", () => {
  const missAt = reset + 961_000;
  const renewed = markZaicodeWindowsStartingOnUse(
    [window({ resetsAt: reset + 300 * 60_000, remainingPercent: 98 })], reset + 40_000, null,
    markZaicodeWindowsStartingOnUse([window({ resetsAt: reset + 300 * 60_000, remainingPercent: 99 })], reset + 5_000, null, [window()]),
  );
  const missed = evaluateZaicodeAutostartJob(job, snapshot(renewed), missAt);
  assert.equal(missed.state, "missed");
  const moments = zaicodeScheduleMoments(job, missed, missAt);
  // The stranded value was decision.dueAt (a PAST moment). It now lives in LAST.
  assert.equal(moments.lastAt, missed.dueAt);
  assert.ok(moments.lastAt <= missAt);
  assert.equal(moments.lastMissed, true);
  assert.equal(moments.nextAt, null, "a missed occurrence leaves no Next moment");
});

test("T-481: LAST prefers the real run, NEXT is the strictly future moment", () => {
  // A real run is known: LAST is that run, even while a later moment is pending.
  const ran = zaicodeScheduleMoments(
    { ...job, lastRunAt: reset + 61_000 },
    decision("waiting-reset", reset + 300 * 60_000 + 60_000),
    reset + 120_000,
  );
  assert.equal(ran.lastAt, reset + 61_000);
  assert.equal(ran.lastMissed, false);
  assert.equal(ran.nextAt, reset + 300 * 60_000 + 60_000);
  // A due-now moment belongs to Now, not to a future countdown.
  const due = zaicodeScheduleMoments(job, decision("due", reset + 61_000), reset + 61_000);
  assert.equal(due.nextAt, reset + 61_000);
  assert.equal(due.lastAt, 0, "nothing has run yet");
  // An oversized catch-up on a fresh schedule states a state word, not a past Next.
  const never = zaicodeScheduleMoments(job, decision("missed", null), reset + 61_000);
  assert.equal(never.lastAt, 0);
  assert.equal(never.nextAt, null);
  assert.equal(never.lastMissed, true);
});

test("T-481: a done/invalid occurrence is consumed, not re-shown as Next", () => {
  const done = zaicodeScheduleMoments(job, decision("done", reset - 60_000), reset + 61_000);
  assert.equal(done.lastAt, reset - 60_000);
  assert.equal(done.nextAt, null, "a one-shot that already fired is not Next again");
  const invalid = zaicodeScheduleMoments(job, decision("invalid", null), reset + 61_000);
  assert.equal(invalid.lastAt, 0);
  assert.equal(invalid.nextAt, null);
});
