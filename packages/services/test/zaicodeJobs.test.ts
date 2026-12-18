import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ZaicodeAgentDefinition, ZaicodeJob, ZaicodeJobCreateInput } from "@zcode/shared";
import { ZAICODE_JOB_HEARTBEAT_STALE_MS } from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";
import type { ZaicodeJobExecutor } from "../src/zaicode/zaicodeJobs.js";
import { runTasksDatabaseMigrations } from "../src/session/tasksDatabase/migrations.js";
import { ZAICODE_SCHEMA } from "../src/session/tasksDatabase/zaicode-v4.js";

interface Harness {
  dir: string;
  dbPath: string;
  agentService: ZaicodeAgentService;
  jobService: ZaicodeJobService;
  jobRepo: ZaicodeJobRepo;
  executorCalls: string[];
  dispose: () => Promise<void>;
}

async function createHarness(options?: {
  executor?: ZaicodeJobExecutor;
  now?: () => number;
  autoRun?: boolean;
}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-test-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  const executorCalls: string[] = [];
  const executor: ZaicodeJobExecutor =
    options?.executor ??
    (async ({ job }) => {
      executorCalls.push(job.id);
      return { sessionId: `session-${job.id}` };
    });
  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => executor,
    ...(options?.now ? { now: options.now } : {}),
  });
  await jobService.ensureReady();
  // 既有用例验证手动派发语义；自动驾驶由专门用例开启。
  await jobService.setAutoRun(options?.autoRun ?? false);
  return {
    dir,
    dbPath,
    agentService,
    jobService,
    jobRepo,
    executorCalls,
    dispose: async () => {
      jobService.dispose();
      agentRepo.close();
      jobRepo.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function workspaceOf() {
  return {
    workspaceKey: "ws-key-1",
    workspacePath: "C:\\zaicode\\workspace",
  };
}

async function seedAgent(
  harness: Harness,
  overrides: Partial<ZaicodeAgentDefinition> = {},
): Promise<ZaicodeAgentDefinition> {
  return harness.agentService.create({
    name: overrides.name ?? "Test Agent",
    role: overrides.role ?? "implementer",
    instructions: overrides.instructions ?? "Do the work.",
    enabled: overrides.enabled ?? true,
  });
}

async function createJob(
  harness: Harness,
  agentId: string,
  overrides: Partial<ZaicodeJobCreateInput> = {},
): Promise<ZaicodeJob> {
  return harness.jobService.create({
    ...workspaceOf(harness),
    agentId,
    title: overrides.title ?? "Test job",
    instructions: overrides.instructions ?? "Perform the test job.",
    ...overrides,
  });
}

test("ZAICODE agent definitions: CRUD, stable id, malformed rows become diagnostics", async () => {
  const harness = await createHarness();
  try {
    const agent = await seedAgent(harness, { name: "Coordinator", role: "coordinator" });
    assert.match(agent.id, /^zaicode-agent:/);
    const renamed = await harness.agentService.update(agent.id, { name: "Coordinator v2" });
    assert.equal(renamed?.id, agent.id);
    assert.equal(renamed?.name, "Coordinator v2");
    const copy = await harness.agentService.duplicate(agent.id);
    assert.equal(copy?.name, "Coordinator v2 (copy)");
    assert.notEqual(copy?.id, agent.id);

    const fromTemplate = await harness.agentService.createFromTemplate("zaicode-template:auditor");
    assert.equal(fromTemplate.role, "auditor");
    assert.equal(fromTemplate.templateId, "zaicode-template:auditor");

    // 直接写入损坏行：列表必须给出诊断而不是静默丢弃。
    const db = new DatabaseSync(harness.dbPath);
    db.prepare(
      `INSERT INTO zaicode_agents (agent_id, name, role, instructions, enabled, tool_policy_json, created_at, updated_at)
       VALUES ('broken-agent', '', 'not-a-role', '', 1, '{', 1, 1)`,
    ).run();
    db.close();
    const listed = await harness.agentService.list();
    assert.equal(listed.agents.length, 3);
    assert.equal(listed.diagnostics.length, 1);
    assert.equal(listed.diagnostics[0]?.agentId, "broken-agent");
    assert.equal(listed.diagnostics[0]?.code, "invalid-definition");

    assert.equal(await harness.agentService.remove(agent.id), true);
    assert.equal(await harness.agentService.get(agent.id), null);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE agent tool policy: omitted patch preserves policy and explicit patches can change or clear it", async () => {
  const harness = await createHarness();
  try {
    const agent = await harness.agentService.create({
      name: "Restricted Agent",
      role: "implementer",
      instructions: "Do the work.",
      toolPolicy: {
        allowedTools: ["ReadFile"],
        disallowedTools: ["Bash"],
      },
    });

    const renamed = await harness.agentService.update(agent.id, { name: "Renamed Agent" });
    assert.deepEqual(renamed?.toolPolicy, agent.toolPolicy);

    const intentionallyChanged = await harness.agentService.update(agent.id, {
      toolPolicy: {
        allowedTools: ["Glob"],
        disallowedTools: ["Network"],
        permissionMode: "plan",
      },
    });
    assert.deepEqual(intentionallyChanged?.toolPolicy, {
      allowedTools: ["Glob"],
      disallowedTools: ["Network"],
      permissionMode: "plan",
    });

    const intentionallyCleared = await harness.agentService.update(agent.id, { toolPolicy: {} });
    assert.deepEqual(intentionallyCleared?.toolPolicy, {});
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: dispatch is single-flight and terminal writes are idempotent", async () => {
  const harness = await createHarness();
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    assert.equal(job.status, "queued");

    const running = await harness.jobService.dispatch(job.id);
    assert.equal(running?.status, "running");
    assert.equal(harness.executorCalls.length, 1);

    // 重复派发：不产生第二次执行。
    const again = await harness.jobService.dispatch(job.id);
    assert.equal(again?.status, "running");
    assert.equal(harness.executorCalls.length, 1);

    const runId = running?.runId ?? "";
    const attempt = running?.attempt ?? 0;
    const completed = await harness.jobService.reportRunOutcome({
      jobId: job.id,
      runId,
      attempt,
      outcome: "succeeded",
      resultSummary: "done",
    });
    assert.equal(completed?.status, "completed");
    assert.equal(completed?.resultSummary, "done");

    // 幂等：重复完成写入不改状态。
    const duplicate = await harness.jobService.reportRunOutcome({
      jobId: job.id,
      runId,
      attempt,
      outcome: "failed",
      error: "late duplicate",
    });
    assert.equal(duplicate?.status, "completed");
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE audit session ownership survives job completion", async () => {
  const harness = await createHarness();
  try {
    const agent = await seedAgent(harness);
    const audit = await createJob(harness, agent.id, {
      auditMetadata: { campaignId: "audit-a", waveId: "core", attempt: 1 },
    });
    const running = await harness.jobService.dispatch(audit.id);
    assert.ok(running?.runId && running.sessionId);
    await harness.jobService.reportRunOutcome({
      jobId: audit.id, runId: running.runId, attempt: running.attempt, outcome: "succeeded",
    });
    const ordinary = await createJob(harness, agent.id);
    const ordinaryRun = await harness.jobService.dispatch(ordinary.id);
    assert.ok(ordinaryRun?.sessionId);
    assert.deepEqual(harness.jobRepo.auditSessionIds(audit.workspaceKey, [running.sessionId, ordinaryRun.sessionId]), new Set([running.sessionId]));
    assert.equal(harness.jobRepo.auditSessionIds("other-workspace", [running.sessionId]).size, 0);
    assert.equal(harness.jobRepo.auditSessionIds(audit.workspaceKey, []).size, 0);
  } finally {
    await harness.dispose();
  }
});

test("Director mirror jobs serialize within a workspace and keep ownership on retry", async () => {
  const harness = await createHarness();
  try {
    await harness.jobService.setMaxConcurrency(4);
    const agent = await seedAgent(harness);
    const auditMetadata = { campaignId: "audit-a", waveId: "core", attempt: 1, directorMirror: true } as const;
    const first = await createJob(harness, agent.id, { auditMetadata });
    const second = await createJob(harness, agent.id, { auditMetadata: { ...auditMetadata, campaignId: "audit-b" } });
    const sibling = await createJob(harness, agent.id, { workspaceKey: "sibling", auditMetadata });
    const runs = await Promise.all([first, second].map((job) => harness.jobService.dispatch(job.id)));
    const active = runs.find((job) => job?.status === "running");
    const queued = runs.find((job) => job?.status === "queued");
    assert.ok(active?.runId && queued);
    assert.equal((await harness.jobService.dispatch(sibling.id))?.status, "running");
    await harness.jobService.reportRunOutcome({ jobId: active.id, runId: active.runId, attempt: active.attempt, outcome: "failed" });
    assert.equal((await harness.jobService.dispatch(queued.id))?.status, "running");
    assert.deepEqual((await harness.jobService.retry(active.id)).auditMetadata, active.auditMetadata);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: stale completion cannot overwrite a newer retry", async () => {
  const harness = await createHarness();
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    const running = await harness.jobService.dispatch(job.id);
    assert.equal(running?.status, "running");
    const staleRunId = running?.runId ?? "";
    const staleAttempt = running?.attempt ?? 0;
    await harness.jobService.reportRunOutcome({
      jobId: job.id,
      runId: staleRunId,
      attempt: staleAttempt,
      outcome: "failed",
      error: "first attempt failed",
    });

    const retry = await harness.jobService.retry(job.id);
    assert.equal(retry.status, "queued");
    assert.equal(retry.retryOfJobId, job.id);
    const retryRunning = await harness.jobService.dispatch(retry.id);
    assert.equal(retryRunning?.status, "running");

    // 旧 run 的完成到达：必须被拒绝，不覆盖新重试的 running。
    const staleWrite = await harness.jobService.reportRunOutcome({
      jobId: retry.id,
      runId: staleRunId,
      attempt: staleAttempt,
      outcome: "succeeded",
    });
    assert.equal(staleWrite?.status, "running");

    const original = await harness.jobService.get(job.id);
    assert.equal(original?.status, "failed");
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: cancel is idempotent and stops the running session", async () => {
  let stopCalls = 0;
  const harness = await createHarness({
    executor: async ({ job }) => ({
      sessionId: `session-${job.id}`,
      stop: async () => {
        stopCalls += 1;
      },
    }),
  });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    await harness.jobService.dispatch(job.id);
    const cancelled = await harness.jobService.cancel(job.id);
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(stopCalls, 1);
    const cancelledAgain = await harness.jobService.cancel(job.id);
    assert.equal(cancelledAgain?.status, "cancelled");
    assert.equal(stopCalls, 1);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: restart reconciliation blocks stale running jobs and resume requeues them", async () => {
  let now = 1_000_000;
  const harness = await createHarness({ now: () => now });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    await harness.jobRepo.claimForDispatch({ jobId: job.id, runId: "orphan", hostId: "dead-host", now });

    // 心跳过期（进程死亡）：回收为 blocked，绝不静默变成 completed。
    now += ZAICODE_JOB_HEARTBEAT_STALE_MS + 1;
    const reclaimed = await harness.jobService.reconcileStaleRuns();
    assert.equal(reclaimed, 1);
    const blocked = await harness.jobService.get(job.id);
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.error, "interrupted_by_restart");

    const resumed = await harness.jobService.resume(job.id);
    assert.equal(resumed?.status, "queued");
    const redispatch = await harness.jobService.dispatch(job.id);
    assert.equal(redispatch?.status, "running");
    assert.equal(redispatch?.attempt, 2);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: concurrency gate is storage-backed and configurable", async () => {
  const harness = await createHarness();
  try {
    const agent = await seedAgent(harness);
    const first = await createJob(harness, agent.id, { title: "first" });
    const second = await createJob(harness, agent.id, { title: "second" });

    assert.equal(await harness.jobService.getMaxConcurrency(), 1);
    const pumped = await harness.jobService.pump(workspaceOf().workspaceKey);
    assert.equal(pumped.length, 1);
    assert.equal(await harness.jobRepo.countRunning(workspaceOf().workspaceKey), 1);

    const running = await harness.jobService.get(pumped[0]?.id ?? "");
    await harness.jobService.reportRunOutcome({
      jobId: running?.id ?? "",
      runId: running?.runId ?? "",
      attempt: running?.attempt ?? 0,
      outcome: "succeeded",
    });
    const pumpedAgain = await harness.jobService.pump(workspaceOf().workspaceKey);
    assert.equal(pumpedAgain.length, 1);
    assert.equal(pumpedAgain[0]?.id, second.id);
    assert.notEqual(pumpedAgain[0]?.id, first.id);

    // Per-workspace setting is a ceiling; adaptive dispatch may run fewer jobs from live host capacity.
    assert.equal(await harness.jobService.setMaxConcurrency(8), 8);
    assert.equal(await harness.jobService.getMaxConcurrency(), 8);
    assert.equal(await harness.jobService.setMaxConcurrency(99), 16);
    assert.equal(await harness.jobService.getMaxConcurrency(), 16);
    assert.equal(await harness.jobService.setMaxConcurrency(0), 1);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: disabled or missing agent blocks dispatch with a reason", async () => {
  const harness = await createHarness();
  try {
    const agent = await seedAgent(harness, { enabled: false });
    const job = await createJob(harness, agent.id);
    const blocked = await harness.jobService.dispatch(job.id);
    assert.equal(blocked?.status, "blocked");
    assert.match(blocked?.error ?? "", /agent_disabled/);

    const orphan = await createJob(harness, "zaicode-agent:missing");
    const orphanBlocked = await harness.jobService.dispatch(orphan.id);
    assert.equal(orphanBlocked?.status, "blocked");
    assert.match(orphanBlocked?.error ?? "", /agent_missing/);

    // 恢复：重新启用 agent 后可继续派发。
    await harness.agentService.update(agent.id, { enabled: true });
    const resumed = await harness.jobService.resume(job.id);
    assert.equal(resumed?.status, "queued");
    const dispatched = await harness.jobService.dispatch(job.id);
    assert.equal(dispatched?.status, "running");
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: bounded orchestration probe delegates one child through the real path", async () => {
  const harness = await createHarness();
  try {
    const coordinator = await seedAgent(harness, { name: "Coordinator", role: "coordinator" });
    const implementer = await seedAgent(harness, { name: "Implementer", role: "implementer" });
    const parent = await createJob(harness, coordinator.id, {
      title: "operator task",
      delegation: { targetAgentId: implementer.id, instructions: "Implement the child task." },
    });
    const running = await harness.jobService.dispatch(parent.id);
    assert.equal(running?.status, "running");
    await harness.jobService.reportRunOutcome({
      jobId: parent.id,
      runId: running?.runId ?? "",
      attempt: running?.attempt ?? 0,
      outcome: "succeeded",
    });
    // 委托子任务经真实队列路径创建并自动派发到目标 agent。
    await new Promise((resolve) => setTimeout(resolve, 50));
    const jobs = await harness.jobService.list({ workspaceKey: workspaceOf().workspaceKey });
    const child = jobs.jobs.find((job) => job.parentJobId === parent.id);
    assert.ok(child, "child job must exist");
    assert.equal(child?.agentId, implementer.id);
    assert.equal(child?.status, "running");

    // 深度恒为 1：子任务即使带 delegation 也不会再派生。
    const grandchild = await harness.jobService.create({
      ...workspaceOf(harness),
      agentId: coordinator.id,
      title: "grandchild attempt",
      instructions: "should not delegate",
      parentJobId: child?.id,
      delegation: { targetAgentId: implementer.id, instructions: "nested" },
    });
    assert.equal(grandchild.delegation, undefined);
    // 完成该子任务：delegation 已被丢弃，队列不得再派生任何下一层任务。
    const childDone = await harness.jobService.get(child?.id ?? "");
    await harness.jobService.reportRunOutcome({
      jobId: childDone?.id ?? "",
      runId: childDone?.runId ?? "",
      attempt: childDone?.attempt ?? 0,
      outcome: "succeeded",
    });
    const grandchildRunning = await harness.jobService.dispatch(grandchild.id);
    assert.equal(grandchildRunning?.status, "running");
    await harness.jobService.reportRunOutcome({
      jobId: grandchild.id,
      runId: grandchildRunning?.runId ?? "",
      attempt: grandchildRunning?.attempt ?? 0,
      outcome: "succeeded",
    });
    const afterAll = await harness.jobService.list({ workspaceKey: workspaceOf().workspaceKey });
    assert.equal(afterAll.jobs.filter((job) => job.parentJobId === grandchild.id).length, 0);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: malformed persisted rows are reported, not executed", async () => {
  const harness = await createHarness();
  try {
    const db = new DatabaseSync(harness.dbPath);
    db.prepare(
      `INSERT INTO zaicode_jobs (job_id, workspace_key, workspace_path, agent_id, title, instructions, status, priority, sort_order, created_at, updated_at, attempt)
       VALUES ('broken-job', 'ws', 'C:\\ws', 'agent', '', '', 'nonsense', 0, 0, 1, 1, 0)`,
    ).run();
    db.close();
    const listed = await harness.jobService.list();
    assert.equal(listed.jobs.length, 0);
    assert.equal(listed.diagnostics.length, 1);
    assert.equal(listed.diagnostics[0]?.jobId, "broken-job");
    // 派发损坏行：找不到合法任务，明确报错而不是猜测语义。
    await assert.rejects(() => harness.jobService.dispatch("broken-job"), /任务不存在/);
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: jobs are isolated per workspace and executor failures are terminal", async () => {
  const harness = await createHarness({
    executor: async ({ job }) => {
      if (job.title === "explode") throw new Error("executor exploded");
      return { sessionId: `session-${job.id}` };
    },
  });
  try {
    const agent = await seedAgent(harness);
    const first = await createJob(harness, agent.id, { title: "first" });
    await harness.jobService.create({
      workspaceKey: "ws-key-2",
      workspacePath: "C:\\zaicode\\other",
      agentId: agent.id,
      title: "foreign",
      instructions: "must stay in its own workspace",
    });
    const pumped = await harness.jobService.pump("ws-key-1");
    assert.equal(pumped.length, 1);
    assert.equal(pumped[0]?.id, first.id);
    const foreignJobs = await harness.jobService.list({ workspaceKey: "ws-key-2" });
    assert.equal(foreignJobs.jobs[0]?.status, "queued");

    const exploding = await createJob(harness, agent.id, {
      title: "explode",
      workspaceKey: "ws-key-3",
    });
    const failed = await harness.jobService.dispatch(exploding.id);
    assert.equal(failed?.status, "failed");
    assert.match(failed?.error ?? "", /dispatch_failed: executor exploded/);
  } finally {
    await harness.dispose();
  }
});

test("cancellation before the executor responds stops its late session exactly once", async () => {
  let resolveStarted!: (value: { sessionId: string; stop: () => Promise<void> }) => void;
  let entered!: () => void;
  const starting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let stops = 0;
  const harness = await createHarness({
    executor: async () => {
      entered();
      return new Promise((resolve) => {
        resolveStarted = resolve;
      });
    },
  });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    const dispatch = harness.jobService.dispatch(job.id);
    await starting;
    assert.equal((await harness.jobService.cancel(job.id))?.status, "cancelled");
    resolveStarted({
      sessionId: "late-session",
      stop: async () => {
        stops += 1;
      },
    });
    assert.equal((await dispatch)?.status, "cancelled");
    assert.equal(stops, 1);
    assert.equal((await harness.jobService.get(job.id))?.sessionId, undefined);
  } finally {
    await harness.dispose();
  }
});

test("a failed runtime stop is reported and the same cancel can retry it", async () => {
  let stops = 0;
  const harness = await createHarness({
    executor: async () => ({
      sessionId: "session",
      stop: async () => {
        stops += 1;
        if (stops === 1) throw new Error("stop transport unavailable");
      },
    }),
  });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    await harness.jobService.dispatch(job.id);
    await assert.rejects(harness.jobService.cancel(job.id), /stop transport unavailable/);
    assert.match((await harness.jobService.get(job.id))?.error ?? "", /^cancel_stop_failed:/);
    await assert.rejects(harness.jobService.retry(job.id), /Retry cancellation/);
    await assert.rejects(harness.jobService.remove(job.id), /Retry cancellation/);
    assert.ok(await harness.jobService.get(job.id), "a failed stop remains available for retry");
    assert.equal((await harness.jobService.cancel(job.id))?.status, "cancelled");
    assert.equal((await harness.jobService.get(job.id))?.error, undefined);
    assert.equal(stops, 2);
  } finally {
    await harness.dispose();
  }
});

test("a new attempt cannot start while cancellation is still waiting for the runtime", async () => {
  let release!: () => void;
  let entered!: () => void;
  const stopping = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = await createHarness({
    executor: async () => ({
      sessionId: "session",
      stop: async () => {
        entered();
        await gate;
      },
    }),
  });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    await harness.jobService.dispatch(job.id);
    const cancel = harness.jobService.cancel(job.id);
    await stopping;
    try {
      await assert.rejects(harness.jobService.retry(job.id), /Retry cancellation/);
    } finally {
      release();
      await cancel;
    }
    assert.equal((await harness.jobService.retry(job.id)).retryOfJobId, job.id);
  } finally {
    release();
    await harness.dispose();
  }
});

test("ZAICODE job queue: autopilot starts queued work and refills freed slots", async () => {
  const harness = await createHarness({ autoRun: true });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  try {
    assert.equal(await harness.jobService.getAutoRun(), true);
    const agent = await seedAgent(harness);
    const first = await createJob(harness, agent.id, { title: "first" });
    const second = await createJob(harness, agent.id, { title: "second" });
    await settle();
    assert.equal((await harness.jobService.get(first.id))?.status, "running");
    assert.equal((await harness.jobService.get(second.id))?.status, "queued");

    const running = await harness.jobService.get(first.id);
    await harness.jobService.reportRunOutcome({
      jobId: first.id,
      runId: running!.runId!,
      attempt: running!.attempt,
      outcome: "succeeded",
    });
    await settle();
    assert.equal((await harness.jobService.get(second.id))?.status, "running");

    await harness.jobService.setAutoRun(false);
    const third = await createJob(harness, agent.id, { title: "third" });
    await settle();
    assert.equal((await harness.jobService.get(third.id))?.status, "queued");
  } finally {
    await harness.dispose();
  }
});

test("T-767: a freed global slot starts a queued job in ANOTHER workspace", async () => {
  const harness = await createHarness({ autoRun: true });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  try {
    await harness.jobService.setGlobalConcurrency(1);
    const agent = await seedAgent(harness);
    const first = await createJob(harness, agent.id, { title: "first" });
    const second = await createJob(harness, agent.id, {
      title: "second",
      workspaceKey: "ws-key-2",
      workspacePath: "C:\\zaicode\\workspace-2",
    });
    await settle();
    assert.equal((await harness.jobService.get(first.id))?.status, "running");
    assert.equal((await harness.jobService.get(second.id))?.status, "queued");
    const running = await harness.jobService.get(first.id);
    await harness.jobService.reportRunOutcome({
      jobId: first.id,
      runId: running!.runId!,
      attempt: running!.attempt,
      outcome: "succeeded",
    });
    await settle();
    assert.equal(
      (await harness.jobService.get(second.id))?.status,
      "running",
      "the freed global slot reached the other workspace's queue",
    );
  } finally {
    await harness.dispose();
  }
});

test("T-240: service heartbeat preserves a quiet six-hour worker and cannot revive its terminal result", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 5_000_000;
  const harness = await createHarness({ now: () => now });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    const running = await harness.jobService.dispatch(job.id);
    assert.equal(running?.status, "running");
    const startedAt = running!.startedAt;
    now += 6 * 60 * 60 * 1000;
    // 真正触发 service 注册的周期入口；不手动替它写 heartbeat 或调用 reaper。
    t.mock.timers.tick(30_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const alive = await harness.jobRepo.get(job.id);
    assert.equal(alive?.status, "running");
    assert.equal(alive?.startedAt, startedAt);
    assert.equal(alive?.heartbeatAt, now);
    await harness.jobService.reportRunOutcome({
      jobId: job.id, runId: running!.runId!, attempt: running!.attempt, outcome: "succeeded",
    });
    now += ZAICODE_JOB_HEARTBEAT_STALE_MS + 1;
    t.mock.timers.tick(60_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await harness.jobRepo.get(job.id))?.status, "completed");
    assert.equal(await harness.jobService.reconcileStaleRuns(), 0);
  } finally {
    await harness.dispose();
    t.mock.timers.reset();
  }
});

test("T-240: fresh orphan from a dead host is recovered by the periodic reaper after fast restart", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 5_000_000;
  const harness = await createHarness({ now: () => now });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    // 上一个 host 没来得及释放，但租约仍新鲜；当前 host 不能伪造旧主人的心跳。
    await harness.jobRepo.claimForDispatch({ jobId: job.id, runId: "dead-host-run", hostId: "dead-host", now });
    now += 1_000;
    assert.equal(await harness.jobService.reconcileStaleRuns(), 0);
    assert.equal((await harness.jobRepo.get(job.id))?.status, "running");
    now += ZAICODE_JOB_HEARTBEAT_STALE_MS + 1;
    t.mock.timers.tick(30_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const recovered = await harness.jobRepo.get(job.id);
    assert.equal(recovered?.status, "blocked");
    assert.equal(recovered?.error, "interrupted_by_restart");
    assert.equal(recovered?.hostId, undefined);
    assert.equal(recovered?.heartbeatAt, undefined);
    assert.equal(await harness.jobService.reconcileStaleRuns(), 0);
    assert.equal(harness.executorCalls.length, 0, "reconciliation never launches replacement work");
  } finally {
    await harness.dispose();
    t.mock.timers.reset();
  }
});

test("ZAICODE job queue: graceful shutdown releases this host's lease as recoverable, never as a result (SRC-161:W2-001)", async () => {
  let now = 5_000_000;
  const harness = await createHarness({ now: () => now });
  try {
    const agent = await seedAgent(harness);
    const job = await createJob(harness, agent.id);
    const running = await harness.jobService.dispatch(job.id);
    assert.equal(running?.status, "running");
    assert.ok(running?.hostId, "a running row records its lease owner");

    // Shutdown: the terminal-event owner stops before the runtime dies, so no outcome is ever
    // written. The lease must not be left for the next start to trust.
    harness.jobService.dispose();
    const released = await harness.jobRepo.get(job.id);
    assert.equal(released?.status, "blocked", "recoverable, not a manufactured verdict");
    assert.equal(released?.error, "interrupted_by_shutdown");
    assert.equal(released?.hostId, undefined, "the lease is given up, not kept");
    assert.notEqual(released?.status, "completed");
    assert.notEqual(released?.status, "failed");

    // T-252：真正重启是新 service/host；复用已 dispose 实例会让旧 await 续体复活心跳与 SQLite。
    const restarted = new ZaicodeJobService({
      repo: harness.jobRepo,
      getAgent: (id) => harness.agentService.get(id),
      getExecutor: () => async () => ({ sessionId: "restarted-session" }),
      now: () => now,
    });
    try {
      await restarted.ensureReady();
      const resumed = await restarted.resume(job.id);
      assert.equal(resumed?.status, "queued");
      const redispatch = await restarted.dispatch(job.id);
      assert.equal(redispatch?.status, "running");
      assert.equal(redispatch?.attempt, 2);
      assert.notEqual(redispatch?.hostId, running?.hostId);
    } finally {
      restarted.dispose();
    }
  } finally {
    await harness.dispose();
  }
});

test("ZAICODE job queue: shutdown releases only its own leases; a foreign stale lease is reclaimed by staleness (SRC-161:W2-001)", async () => {
  let now = 5_000_000;
  const harness = await createHarness({ now: () => now });
  try {
    const agent = await seedAgent(harness);
    const mine = await createJob(harness, agent.id, { title: "mine" });
    const theirs = await createJob(harness, agent.id, { title: "theirs" });
    const runningMine = await harness.jobService.dispatch(mine.id);
    assert.equal(runningMine?.status, "running");

    // Another host (a previous process, or a second window) holds this lease and its heartbeat
    // is already stale.
    const staleAt = now - ZAICODE_JOB_HEARTBEAT_STALE_MS - 1;
    const claimed = await harness.jobRepo.claimForDispatch({
      jobId: theirs.id,
      runId: "foreign-run",
      hostId: "foreign-host",
      now: staleAt,
    });
    assert.equal(claimed?.status, "running");

    harness.jobService.dispose();
    const afterShutdownMine = await harness.jobRepo.get(mine.id);
    const afterShutdownTheirs = await harness.jobRepo.get(theirs.id);
    assert.equal(afterShutdownMine?.error, "interrupted_by_shutdown");
    assert.equal(
      afterShutdownTheirs?.status,
      "running",
      "another host's lease is not ours to break",
    );

    // Red control for the release predicate: the same UPDATE scoped to a host that owns
    // nothing must change nothing.
    assert.equal(
      harness.jobRepo.releaseRunningForHost("no-such-host", now, "interrupted_by_shutdown"),
      0,
    );
    assert.equal((await harness.jobRepo.get(theirs.id))?.status, "running");

    // Staleness — the path the periodic reaper runs — is what recovers the foreign lease, and it
    // reports a different truth than our own shutdown.
    assert.equal(harness.jobRepo.reclaimStaleRunning(now, ZAICODE_JOB_HEARTBEAT_STALE_MS), 1);
    const reclaimed = await harness.jobRepo.get(theirs.id);
    assert.equal(reclaimed?.status, "blocked");
    assert.equal(reclaimed?.error, "interrupted_by_restart");
  } finally {
    await harness.dispose();
  }
});

/**
 * T-243 / SRC-160:R003 — the delegating-run column arrives over a queue table that
 * already holds rows, which is the only path that matters for an install that has
 * been running: the fresh-database case would hide a broken upgrade. The legacy row
 * keeps its data and simply has no delegating run.
 */
test("T-243: the delegating-run column and its index arrive by migration over an existing queue", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-delegation-migration-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(ZAICODE_SCHEMA);
    db.prepare(
      `INSERT INTO zaicode_jobs (
        job_id, workspace_key, workspace_path, agent_id, title, instructions, status,
        priority, sort_order, created_at, updated_at, attempt, parent_job_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "legacy-child",
      "ws",
      "C:\\ws",
      "agent-1",
      "Legacy helper",
      "Do it.",
      "completed",
      0,
      0,
      10,
      11,
      0,
      "legacy-parent",
    );

    runTasksDatabaseMigrations(db);

    const columns = db.prepare("PRAGMA table_info(zaicode_jobs)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "delegated_from_run_id"));
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='zaicode_jobs'")
      .all() as Array<{ name: string }>;
    assert.ok(indexes.some((index) => index.name === "idx_zaicode_jobs_delegation"));
    const ledger = db
      .prepare("SELECT id FROM tasks_schema_migration WHERE id = '0008_zaicode_delegation'")
      .get();
    assert.ok(ledger, "the migration is recorded, so the ALTER is never replayed");
    const row = db
      .prepare("SELECT delegated_from_run_id FROM zaicode_jobs WHERE job_id = 'legacy-child'")
      .get() as { delegated_from_run_id: string | null };
    assert.equal(
      row.delegated_from_run_id,
      null,
      "a pre-T-243 child keeps its data and has no delegating run",
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("T52: recover repeated provider failures on the same row and session even after four runs", async () => {
  let now = Date.now();
  const sessions: Array<string | undefined> = [];
  const h = await createHarness({ now: () => now, executor: async ({ continueSessionId }) => {
    sessions.push(continueSessionId);
    return { sessionId: "original" };
  } });
  try {
    const job = await createJob(h, (await seedAgent(h)).id);
    const service = h.jobService;
    await service.setAutoRun(true);
    for (let attempt = 1; attempt <= 6; attempt++) {
      const current = await service.get(job.id);
      assert.equal(current?.attempt, attempt);
      const blocked = await service.reportRunOutcome({
        jobId: job.id, attempt, runId: current!.runId!, outcome: "failed", error: "503 Service Unavailable",
      });
      assert.equal(blocked?.status, "blocked");
      await service.reconcileStaleRuns();
      assert.equal(sessions.length, attempt);
      now += 86_400_000;
      await Promise.all([service.reconcileStaleRuns(), service.reconcileStaleRuns()]);
      assert.equal(sessions.length, attempt + 1);
      assert.equal(sessions.at(-1), "original");
    }
    await service.cancel(job.id);
    await service.reconcileStaleRuns();
    assert.equal((await service.get(job.id))?.status, "cancelled");
  } finally { await h.dispose(); }
});

test("T52: route holds do not claim a run or starve unrelated work beyond the first page", async () => {
  let held = true;
  const executor: ZaicodeJobExecutor = async ({ job }) => ({ sessionId: job.id });
  executor.routeHold = async ({ job }) => held && job.title === "spent"
    ? { until: Date.now() + 60_000, reason: "quota" } : null;
  const h = await createHarness({ executor });
  try {
    const agent = await seedAgent(h);
    const jobs = [];
    for (let i = 0; i < 6; i++) jobs.push(await createJob(h, agent.id, { title: "spent" }));
    const independent = await createJob(h, agent.id);
    await h.jobService.setAutoRun(true);
    assert.equal((await h.jobService.get(jobs[0]!.id))?.attempt, 0);
    assert.equal((await h.jobService.get(independent.id))?.status, "running");
    held = false;
    await h.jobService.cancel(independent.id);
    await h.jobService.reconcileStaleRuns();
    assert.equal((await h.jobService.get(jobs[0]!.id))?.status, "running");
  } finally { await h.dispose(); }
});

test("T52: shutdown recovery resumes once in the old session and skips Director jobs", async () => {
  const h = await createHarness();
  const resumed: Array<string | undefined> = [];
  const restarted = new ZaicodeJobService({
    repo: h.jobRepo,
    getAgent: id => h.agentService.get(id),
    getExecutor: () => async ({ continueSessionId }) => {
      resumed.push(continueSessionId);
      return { sessionId: continueSessionId! };
    },
  });
  try {
    const agent = await seedAgent(h);
    const ordinary = await createJob(h, agent.id);
    const director = await createJob(h, agent.id, {
      auditMetadata: { campaignId: "director", waveId: "core", attempt: 1, directorMirror: true },
    });
    await h.jobService.setMaxConcurrency(3);
    assert.equal((await h.jobService.dispatchForOwner(ordinary.id))?.status, "queued");
    await h.jobService.setAutoRun(true);
    assert.equal((await h.jobService.get(director.id))?.status, "queued");
    await h.jobService.dispatchForOwner(director.id);
    h.jobService.dispose();
    await restarted.ensureReady();
    assert.deepEqual(resumed, ["session-" + ordinary.id]);
    assert.equal((await restarted.get(director.id))?.status, "blocked");
  } finally { restarted.dispose(); await h.dispose(); }
});

test("T52: paused retries, worker crash, quota cooldown, failed retry and operator cancellation", async () => {
  let now = Date.now();
  let calls = 0;
  const h = await createHarness({ now: () => now, executor: async () => {
    if (++calls === 2) throw new Error("insufficient_quota");
    return { sessionId: "initial" };
  } });
  try {
    const job = await createJob(h, (await seedAgent(h)).id);
    const service = h.jobService;
    const run = await service.dispatch(job.id);
    await service.reportRunOutcome({ jobId: job.id, attempt: 1, runId: run!.runId!,
      outcome: "failed", error: "worker_crashed" });
    now += 60_000;
    await service.reconcileStaleRuns();
    assert.equal(calls, 1);
    await service.setWorkspaceDisabled(job.workspaceKey, true);
    await service.setAutoRun(true);
    await service.reconcileStaleRuns();
    assert.equal(calls, 1);
    await service.setWorkspaceDisabled(job.workspaceKey, false);
    await service.reconcileStaleRuns();
    const blocked = await service.get(job.id);
    assert.equal(blocked?.status, "blocked");
    assert.equal(blocked?.sessionId, "initial");
    assert.match(blocked!.error!, /insufficient_quota/);
    now += 120_000;
    await service.reconcileStaleRuns();
    assert.equal(calls, 2);
    await service.cancel(job.id);
    now += 86_400_000;
    assert.equal(h.jobRepo.requeueInterrupted(blocked!, now), false);
    await service.reconcileStaleRuns();
    assert.equal(calls, 2);
  } finally { await h.dispose(); }
});

test("T52: a clock jump before the next heartbeat does not duplicate this host's live work", async () => {
  let now = Date.now();
  const h = await createHarness({ now: () => now });
  try {
    const job = await createJob(h, (await seedAgent(h)).id);
    await h.jobService.setAutoRun(true);
    const original = await h.jobService.get(job.id);
    now += 3_600_000;
    assert.equal(await h.jobService.reconcileStaleRuns(), 0);
    assert.equal((await h.jobService.get(job.id))?.runId, original?.runId);
    assert.deepEqual(h.executorCalls, [job.id]);
  } finally { await h.dispose(); }
});
