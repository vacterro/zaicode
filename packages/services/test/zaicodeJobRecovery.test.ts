import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeJob, ZaicodeJobRecovery } from "@zcode/shared";
import {
  absorbZaicodeRun,
  describeZaicodeRecoverySpent,
  isZaicodeJobAutoRecoverable,
  isZaicodeRecoverySpent,
  zaicodeDelegatedTaskSignature,
  zaicodeFailureSignature,
  type ZaicodeRunEvidence,
} from "../src/zaicode/zaicodeJobRecovery.js";
import { zaicodeGateKey } from "../src/zaicode/zaicodeAuditGates.js";

const NOW = 1_760_000_000_000;
const MIN = 60_000;
const NONE: ZaicodeRunEvidence = { gates: null, completedChildren: [] };

let runs = 0;
/** A run of a job that stopped `age` ms ago after running `ran` ms, with the ledger so far. */
function stopped(error: string, age: number, recovery?: ZaicodeJobRecovery, ran = 10 * MIN): ZaicodeJob {
  runs += 1;
  return {
    status: "blocked",
    attempt: runs,
    runId: `run-${runs}`,
    sessionId: "session-1",
    error,
    startedAt: NOW - age - ran,
    updatedAt: NOW - age,
    ...(recovery ? { recovery } : {}),
  } as unknown as ZaicodeJob;
}

/** Absorb a run, then put the result on the row the way the service does. */
function absorbed(job: ZaicodeJob, evidence = NONE): ZaicodeJob {
  return { ...job, recovery: absorbZaicodeRun(job, evidence, NOW) };
}

test("T52: a worker that fails after more than two minutes without progress changes strategy, run time is no evidence", () => {
  const crash = "recoverable: worker_crashed";
  const strategies: string[] = [];
  let recovery: ZaicodeJobRecovery | undefined;
  for (let i = 0; i < 4; i++) {
    // Every run works for 10 minutes and dies the same way: the ladder climbs regardless.
    const job = absorbed(stopped(crash, 0, recovery, 10 * MIN));
    recovery = job.recovery!;
    strategies.push(recovery.strategy);
  }
  assert.deepEqual(strategies, ["resume", "evidence", "fresh", "fresh"]);
  assert.equal(recovery!.stall, 4);
  assert.equal(isZaicodeRecoverySpent(recovery), true);
  assert.match(describeZaicodeRecoverySpent(recovery!), /^no_progress: 4 runs in a row .*the same failure 4 time/);
  // Five seconds or five hours per run: the same ledger, because elapsed time proves nothing.
  const short = absorbed(stopped(crash, 0, undefined, 5_000)).recovery!;
  const long = absorbed(stopped(crash, 0, undefined, 5 * 60 * MIN)).recovery!;
  assert.deepEqual({ ...short, runId: "", failures: [] }, { ...long, runId: "", failures: [] });
});

test("T52: a stalled job backs off as the ladder climbs instead of resetting to the base delay", () => {
  const crash = "recoverable: worker_crashed";
  let recovery: ZaicodeJobRecovery | undefined;
  const delays: number[] = [];
  for (let i = 0; i < 3; i++) {
    const job = absorbed(stopped(crash, 0, recovery));
    recovery = job.recovery!;
    let waited = 0;
    while (!isZaicodeJobAutoRecoverable({ ...job, updatedAt: NOW - waited }, NOW)) waited += 5_000;
    delays.push(waited);
  }
  assert.deepEqual(delays, [30_000, 60_000, 120_000]);
  // A spent ladder never goes back to the queue on its own, however long it waits.
  const spent = absorbed(stopped(crash, 0, recovery));
  assert.equal(isZaicodeJobAutoRecoverable({ ...spent, updatedAt: NOW - 86_400_000 }, NOW), false);
});

test("T52: only verified progress restarts the ladder: gates whose passing set grew, completed delegated work", () => {
  const crash = "recoverable: worker_crashed";
  const first = absorbed(stopped(crash, 0), { gates: { build: true, unit: false }, completedChildren: [] });
  const second = absorbed(stopped(crash, 0, first.recovery), { gates: { build: true, unit: false }, completedChildren: [] });
  assert.equal(second.recovery!.stall, 2);
  assert.equal(second.recovery!.strategy, "evidence");
  // The failing unit tests pass now and nothing that passed broke: progress, the ladder restarts.
  const third = absorbed(stopped(crash, 0, second.recovery), { gates: { build: true, unit: true }, completedChildren: [] });
  assert.equal(third.recovery!.stall, 1);
  assert.equal(third.recovery!.strategy, "resume");
  assert.deepEqual(third.recovery!.progress?.evidence, ["trusted gates now pass: unit"]);
  // Fixing one gate while breaking another, by turns, is no progress.
  let swap = absorbed(stopped(crash, 0), { gates: { a: true, b: false }, completedChildren: [] });
  for (let i = 0; i < 3; i++) {
    const gates = i % 2 === 0 ? { a: false, b: true } : { a: true, b: false };
    swap = absorbed(stopped(crash, 0, swap.recovery), { gates, completedChildren: [] });
  }
  assert.equal(swap.recovery!.stall, 4);
  assert.equal(swap.recovery!.progress, undefined);
  // A helper that completed its part during the run is verified independent work.
  const helped = absorbed(stopped(crash, 0, second.recovery), { gates: null, completedChildren: ["c1", "c2"] });
  assert.equal(helped.recovery!.stall, 1);
  assert.deepEqual(helped.recovery!.progress?.evidence, ["2 new delegated task(s) completed"]);
});

test("T52: a gate the worker rewrote, a test broken and fixed again, or the same helper task twice prove nothing", () => {
  const crash = "recoverable: worker_crashed";
  const real = zaicodeGateKey({ id: "unit", command: "pnpm", args: ["test"] });
  const faked = zaicodeGateKey({ id: "unit", command: "cmd", args: ["/c", "exit 0"] });
  assert.match(real, /^unit#[0-9a-f]{12}$/);
  assert.notEqual(real, faked);
  const base = absorbed(stopped(crash, 0), { gates: { [real]: false }, completedChildren: [] });
  // The worker replaced the failing test command by `exit 0`: the real gate is gone, nothing improved.
  const rewritten = absorbed(stopped(crash, 0, base.recovery), { gates: { [faked]: true }, completedChildren: [] });
  assert.equal(rewritten.recovery!.progress, undefined);
  assert.equal(rewritten.recovery!.stall, 2);
  // Breaking a passing gate and fixing it again, by turns, never resets the ladder.
  let flip = absorbed(stopped(crash, 0), { gates: { [real]: true, lint: false }, completedChildren: [] });
  for (let i = 0; i < 4; i++) {
    const gates = { [real]: i % 2 === 1, lint: false };
    flip = absorbed(stopped(crash, 0, flip.recovery), { gates, completedChildren: [] });
  }
  assert.equal(flip.recovery!.progress, undefined);
  assert.equal(isZaicodeRecoverySpent(flip.recovery), true);
  // A gate added after the baseline does not count either.
  const added = absorbed(stopped(crash, 0, base.recovery), { gates: { [real]: false, extra: true }, completedChildren: [] });
  assert.equal(added.recovery!.progress, undefined);
  // The real fix counts once and shows the gate's name.
  const fixed = absorbed(stopped(crash, 0, base.recovery), { gates: { [real]: true }, completedChildren: [] });
  assert.deepEqual(fixed.recovery!.progress?.evidence, ["trusted gates now pass: unit"]);
  // The same delegated task completed again in a later run is not new work.
  const task = { title: "Write the parser test", instructions: "Cover  the empty input." };
  const sig = zaicodeDelegatedTaskSignature(task);
  assert.equal(sig, zaicodeDelegatedTaskSignature({ title: "write the parser test", instructions: "Cover the empty input." }));
  const once = absorbed(stopped(crash, 0, base.recovery), { gates: null, completedChildren: [sig, sig] });
  assert.deepEqual(once.recovery!.progress?.evidence, ["1 new delegated task(s) completed"]);
  const again = absorbed(stopped(crash, 0, once.recovery), { gates: null, completedChildren: [sig] });
  assert.equal(again.recovery!.progress?.runId, once.recovery!.progress?.runId, "no new progress");
  assert.equal(again.recovery!.stall, 2);
});

test("T52: an app shutdown is nobody's failure; an app death and provider stops have their own rules", () => {
  const crash = "recoverable: worker_crashed";
  const twice = absorbed(stopped(crash, 0, absorbed(stopped(crash, 0)).recovery));
  const shutdown = absorbed(stopped("interrupted_by_shutdown", 0, twice.recovery));
  assert.equal(shutdown.recovery!.stall, 2);
  assert.equal(shutdown.recovery!.failures.length, 2);
  assert.equal(isZaicodeJobAutoRecoverable(shutdown, NOW), true);
  // The first death of the app under a run resumes at once; a second one waits.
  const died = absorbed(stopped("interrupted_by_restart", 0));
  assert.equal(isZaicodeJobAutoRecoverable(died, NOW), true);
  const diedAgain = absorbed(stopped("interrupted_by_restart", 0, died.recovery));
  assert.equal(isZaicodeJobAutoRecoverable(diedAgain, NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable({ ...diedAgain, updatedAt: NOW - 30_000 }, NOW), true);
  // Provider stops never change the approach; they wait by their own streak, quota ten times longer.
  let outage: ZaicodeJob = absorbed(stopped("recoverable: HTTP 503 upstream", 0));
  for (let i = 0; i < 5; i++) outage = absorbed(stopped("recoverable: HTTP 503 upstream", 0, outage.recovery));
  assert.equal(outage.recovery!.stall, 0);
  assert.equal(outage.recovery!.strategy, "resume");
  assert.equal(isZaicodeJobAutoRecoverable({ ...outage, updatedAt: NOW - 239_000 }, NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable({ ...outage, updatedAt: NOW - 240_000 }, NOW), true);
  const quota = absorbed(stopped("recoverable: HTTP 429 insufficient_quota", 0));
  assert.equal(isZaicodeJobAutoRecoverable({ ...quota, updatedAt: NOW - 299_000 }, NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable({ ...quota, updatedAt: NOW - 300_000 }, NOW), true);
});

test("T52: a stop is absorbed once, decided only after it, and never for a Director job or a terminal error", () => {
  const job = stopped("recoverable: worker_crashed", 3_600_000);
  assert.equal(isZaicodeJobAutoRecoverable(job, NOW), false, "not absorbed yet");
  const once = absorbed(job);
  assert.equal(absorbZaicodeRun(once, NONE, NOW), once.recovery, "the same run is not counted twice");
  assert.equal(isZaicodeJobAutoRecoverable(once, NOW), true);
  const director = { ...once, auditMetadata: { campaignId: "director", waveId: "core", attempt: 1, directorMirror: true } };
  assert.equal(isZaicodeJobAutoRecoverable(director as ZaicodeJob, NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(absorbed(stopped("validation failure", 86_400_000)), NOW), false);
  assert.equal(isZaicodeJobAutoRecoverable(absorbed(stopped("no_progress: spent", 86_400_000)), NOW), false);
});

test("T52: equal failures have equal signatures whatever ids, times and counters they carry", () => {
  assert.equal(
    zaicodeFailureSignature("recoverable: worker_crashed: session 3f2a9c1e-0b1d-4c2a-9e8f-1234567890ab at 2026-12-18T01:02:03.456Z pid 48213"),
    zaicodeFailureSignature("worker_crashed: session 7d1e0000-aaaa-4bbb-8ccc-0987654321ff at 2026-12-18T05:06:07.000Z pid 1172"),
  );
  assert.notEqual(zaicodeFailureSignature("HTTP 503 upstream"), zaicodeFailureSignature("HTTP 500 upstream"));
});
