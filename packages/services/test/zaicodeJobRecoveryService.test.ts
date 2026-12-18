import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ZaicodeJob } from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";
import { readZaicodePersistedRunStop } from "../src/zaicode/zaicodePersistedRunStop.js";
import type { ZaicodeJobExecutionRequest } from "../src/zaicode/zaicodeJobs.js";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";

const MIN = 60_000;

/**
 * The queue's recovery owner with a fake runtime: every run is recorded with the session it was
 * told to continue and the strategy its job carried. Gates and the project revision are fakes
 * the test moves.
 */
async function harness(options: {
  gates?: () => Record<string, boolean> | null;
  readPersistedRunStop?: (sessionId: string, inputId: string) => boolean;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-recovery-"));
  const db = join(dir, "tasks-index.sqlite");
  const agentRepo = new ZaicodeAgentRepo(db, 500);
  const agents = new ZaicodeAgentService({ repo: agentRepo });
  const repo = new ZaicodeJobRepo(db, 500);
  const state = { now: 1_760_000_000_000, revision: "aaaaaaaaa1" as string | null, measured: 0 };
  const runs: Array<{ continueSessionId?: string; strategy?: string; recovering?: boolean; runId: string }> = [];
  let session = 0;
  const service = new ZaicodeJobService({
    repo,
    getAgent: (id) => agents.get(id),
    getExecutor: () => async (request: ZaicodeJobExecutionRequest) => {
      runs.push({
        continueSessionId: request.continueSessionId,
        strategy: request.job.recovery?.strategy,
        recovering: request.recovering,
        runId: request.job.runId!,
      });
      return { sessionId: request.continueSessionId ?? `session-${++session}` };
    },
    ...(options.gates
      ? {
          measureGates: async () => {
            state.measured += 1;
            return options.gates!();
          },
        }
      : {}),
    readWorkspaceRevision: async () => state.revision,
    readPersistedRunStop: options.readPersistedRunStop,
    now: () => state.now,
  });
  await service.ensureReady();
  await service.setAutoRun(false);
  const agent = await agents.create({ name: "Worker", role: "implementer", instructions: "Work.", enabled: true });
  const job = await service.create({
    workspaceKey: "ws", workspacePath: dir, agentId: agent.id, title: "Long task", instructions: "Do the long task.",
  });
  await service.setAutoRun(true);
  /** The current run works `ranMs`, then its worker crashes. */
  const crash = async (ranMs: number) => {
    const current = (await service.get(job.id))!;
    assert.equal(current.status, "running");
    state.now += ranMs;
    await service.reportRunOutcome({
      jobId: job.id, runId: current.runId!, attempt: current.attempt, outcome: "failed", error: "worker_crashed",
    });
  };
  /** Let the heartbeat run until the job is running again or `limitMs` passed. */
  const recover = async (limitMs = 30 * MIN) => {
    for (let waited = 0; waited <= limitMs; waited += 15_000) {
      await service.reconcileStaleRuns();
      // A gate measurement settles on its own promise; give it a turn.
      await new Promise((resolve) => setImmediate(resolve));
      await service.reconcileStaleRuns();
      if ((await service.get(job.id))?.status === "running") return true;
      state.now += 15_000;
    }
    return false;
  };
  return {
    service, state, runs, jobId: job.id,
    crash, recover,
    get: async (): Promise<ZaicodeJob> => (await service.get(job.id))!,
    dispose: async () => {
      service.dispose();
      agentRepo.close();
      repo.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("recovery honors only a persisted stop for the interrupted attempt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-recovered-stop-"));
  const path = join(dir, "sessions.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE session_entry (session_id TEXT, type TEXT, data TEXT)");
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const h = await harness({ readPersistedRunStop: (sessionId, inputId) =>
    readZaicodePersistedRunStop(path, sessionId, inputId) });
  t.after(() => h.dispose());
  const first = await h.get();
  const save = db.prepare("INSERT INTO session_entry VALUES (?, 'runtime/foreground_turn', ?)");
  save.run(first.sessionId!, JSON.stringify({ inputId: "old-attempt", outcome: "stopped" }));
  assert.equal(readZaicodePersistedRunStop(path, first.sessionId!, first.runId!), false);
  save.run(first.sessionId!, JSON.stringify({ inputId: first.runId, operatorStopApplied: true }));
  await h.crash(MIN);
  await h.service.reconcileStaleRuns();
  assert.equal((await h.get()).status, "cancelled");
  assert.equal(h.runs.length, 1);
});

test("recovered success cannot complete a job when its original trusted gate is missing", async (t) => {
  let gateResults: Record<string, boolean> = { "unit#123456abcdef": false };
  const h = await harness({ gates: () => gateResults });
  t.after(() => h.dispose());
  const first = await h.get();
  await h.crash(MIN);
  assert.ok(await h.recover());
  const second = await h.get();
  assert.equal(second.attempt, first.attempt + 1);
  assert.equal(second.sessionId, first.sessionId);
  gateResults = { "unit#abcdef123456": true };
  const outcome = await h.service.reportRunOutcome({
    jobId: h.jobId, runId: second.runId!, attempt: second.attempt, outcome: "succeeded",
  });
  assert.equal(outcome?.status, "blocked");
  assert.match(outcome?.error ?? "", /unverified_completion.*trusted gates fail: unit/);
  const stale = await h.service.reportRunOutcome({
    jobId: h.jobId, runId: first.runId!, attempt: first.attempt, outcome: "succeeded",
  });
  assert.notEqual(stale?.status, "completed");
  assert.equal((await h.get()).status, "blocked");
});

test("T52: a worker that dies after ten minutes, again and again, changes strategy and is parked, not retried forever", async () => {
  const h = await harness();
  try {
    assert.equal(h.runs.length, 1);
    for (let failure = 1; failure <= 3; failure++) {
      await h.crash(10 * MIN);
      assert.equal(await h.recover(), true, `recovery after failure ${failure}`);
    }
    // 1: resumes its session; 2: resumes with the failure evidence; 3: a fresh worker, new session.
    assert.deepEqual(
      h.runs.map((run) => [run.continueSessionId ?? null, run.strategy ?? null, run.recovering ?? false]),
      [
        [null, null, false],
        ["session-1", "resume", true],
        ["session-1", "evidence", true],
        [null, "fresh", true],
      ],
    );
    await h.crash(10 * MIN);
    assert.equal(await h.recover(24 * 60 * MIN), false, "a spent ladder is not retried, however long it waits");
    const parked = await h.get();
    assert.equal(parked.status, "blocked");
    assert.match(parked.error!, /^no_progress: 4 runs in a row stopped without verified progress/);
    assert.equal(parked.recovery?.parked?.revision, "aaaaaaaaa1");
    assert.equal(h.runs.length, 4);
    // Another agent commits: the project changed, so a new attempt is no identical retry.
    h.state.revision = "bbbbbbbbb2";
    assert.equal(await h.recover(), true);
    const reopened = h.runs.at(-1)!;
    assert.equal(reopened.strategy, "evidence");
    assert.equal(reopened.continueSessionId, "session-2");
    assert.equal((await h.get()).recovery?.failures.length, 4);
  } finally { await h.dispose(); }
});

test("T52: trusted gates measured by the host after each crash restart the ladder only when they improve", async () => {
  let gates: Record<string, boolean> = { build: true, unit: false };
  const h = await harness({ gates: () => gates });
  try {
    await h.crash(10 * MIN);
    assert.equal(await h.recover(), true);
    await h.crash(10 * MIN);
    assert.equal(await h.recover(), true);
    assert.equal(h.runs.at(-1)!.strategy, "evidence");
    // The run fixed the unit tests before its worker died: verified progress.
    gates = { build: true, unit: true };
    await h.crash(10 * MIN);
    assert.equal(await h.recover(), true);
    const job = await h.get();
    assert.equal(h.runs.at(-1)!.strategy, "resume");
    assert.deepEqual(job.recovery?.progress?.evidence, ["trusted gates now pass: unit"]);
    assert.equal(h.state.measured, 3, "one host measurement per stopped run");
  } finally { await h.dispose(); }
});

test("T52: Resume after a park gives the job a new ladder and keeps its failure history", async () => {
  const h = await harness();
  try {
    h.state.revision = null;
    for (let failure = 1; failure <= 3; failure++) {
      await h.crash(5_000);
      assert.equal(await h.recover(), true);
    }
    await h.crash(5_000);
    assert.equal(await h.recover(60 * MIN), false);
    // Without a revision nothing can show a change: only the operator's Resume reopens it.
    const resumed = await h.service.resume(h.jobId);
    assert.equal(resumed?.recovery?.stall, 0);
    assert.equal(resumed?.recovery?.failures.length, 4);
    assert.equal(resumed?.recovery?.parked, undefined);
  } finally { await h.dispose(); }
});

test("T52: migration 0012 adds the ledger to an existing queue once, and a damaged ledger never hides its job", async () => {
  const h = await harness();
  try {
    const dbPath = join((await h.get()).workspacePath, "tasks-index.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("ALTER TABLE zaicode_jobs DROP COLUMN recovery_json");
      db.exec("DELETE FROM tasks_schema_migration WHERE id = '0012_zaicode_job_recovery'");
      runTasksDatabaseMigrations(db);
      runTasksDatabaseMigrations(db);
      const columns = db.prepare("PRAGMA table_info(zaicode_jobs)").all() as Array<{ name: string }>;
      assert.equal(columns.filter((column) => column.name === "recovery_json").length, 1);
      assert.ok(db.prepare("SELECT id FROM tasks_schema_migration WHERE id = '0012_zaicode_job_recovery'").get());
      db.prepare("UPDATE zaicode_jobs SET recovery_json = '{not json' WHERE job_id = ?").run(h.jobId);
    } finally { db.close(); }
    const job = await h.get();
    assert.equal(job.title, "Long task");
    assert.equal(job.recovery, undefined);
  } finally { await h.dispose(); }
});

test("T52: a helper task completed during a run restarts the ladder once; the same task done again does not", async () => {
  const h = await harness();
  try {
    const dbPath = join((await h.get()).workspacePath, "tasks-index.sqlite");
    /** A delegated child of the job, completed now. */
    const helper = async (title: string, instructions: string) => {
      const child = await h.service.create({
        workspaceKey: "ws", workspacePath: (await h.get()).workspacePath, agentId: (await h.get()).agentId,
        title, instructions, parentJobId: h.jobId, status: "draft",
      });
      const db = new DatabaseSync(dbPath);
      try {
        db.prepare("UPDATE zaicode_jobs SET status = 'completed', finished_at = ? WHERE job_id = ?").run(h.state.now, child.id);
      } finally { db.close(); }
    };
    await h.crash(5_000);
    assert.equal(await h.recover(), true);
    assert.equal((await h.get()).recovery?.stall, 1);
    await helper("Parser test", "Cover the empty input.");
    await h.crash(5_000);
    assert.equal(await h.recover(), true);
    let job = await h.get();
    assert.equal(job.recovery?.stall, 1, "new completed helper work is progress");
    assert.deepEqual(job.recovery?.progress?.evidence, ["1 new delegated task(s) completed"]);
    // The worker hands out the same task again and it completes again: no new work.
    await helper("parser test", "Cover  the empty input.");
    await h.crash(5_000);
    assert.equal(await h.recover(), true);
    job = await h.get();
    assert.equal(job.recovery?.stall, 2);
    assert.equal(job.recovery?.strategy, "evidence");
    assert.equal(job.recovery?.delegated?.length, 1);
  } finally { await h.dispose(); }
});
