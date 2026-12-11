import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveZaicodeReviewerPolicy } from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { ZaicodeAuditLoopService } from "../src/zaicode/zaicodeAuditLoopService.js";
import { ZaicodeAuditService } from "../src/zaicode/zaicodeAuditService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";
import type { ZaicodeJob, ZaicodeJobExecutor } from "../src/zaicode/zaicodeJobs.js";

async function createRevOffHarness(options?: {
  autoCompleteAuditJobs?: boolean;
  onJobExecute?: (job: ZaicodeJob) => void;
}) {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t752-revoff-"));
  const workspace = join(dir, "repo");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "index.ts"), "export const v = 1;\n", "utf8");

  const dbPath = join(dir, "jobs.sqlite");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);

  const executedJobTitles: string[] = [];
  let jobServiceRef: ZaicodeJobService | null = null;
  const executor: ZaicodeJobExecutor = async ({ job }) => {
    executedJobTitles.push(job.title);
    options?.onJobExecute?.(job);
    const isSeed = job.title === "Primary Executor Task";
    if (isSeed || options?.autoCompleteAuditJobs === true) {
      setTimeout(() => {
        void jobServiceRef
          ?.reportRunOutcome({
            jobId: job.id,
            runId: job.runId ?? "",
            attempt: job.attempt,
            outcome: "succeeded",
            resultSummary: "done",
          })
          .catch(() => undefined);
      }, 0);
    }
    return { sessionId: `sess-${job.id}` };
  };

  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => executor,
  });
  jobServiceRef = jobService;
  await jobService.ensureReady();
  await jobService.setAutoRun(true);

  const implementer = await agentService.create({
    name: "Implementer",
    role: "implementer",
    instructions: "Implement features",
    model: "test/model",
  });
  const auditor = await agentService.create({
    name: "Auditor",
    role: "auditor",
    instructions: "Audit read-only",
    model: "test/model",
  });

  const audits = new ZaicodeAuditService({
    jobService,
    agentService,
    rootDir: () => join(dir, "audits"),
  });

  const loops = new ZaicodeAuditLoopService({
    jobService,
    agentService,
    rootDir: () => join(dir, "loops"),
    runGates: async () => [{ command: "node -e process.exit(0)", exitCode: 0 }],
    resolveProjectReviewerMode: async (workspaceKey) =>
      resolveZaicodeReviewerPolicy(await audits.getState(), workspaceKey).mode,
  });
  await loops.setEnabled(true);
  audits.setReviewerDisabledListener((workspaceKey) => loops.cancelAutomaticRuns(workspaceKey));
  audits.setAuditLoopDispatchFilter((job) => loops.canDispatchJob(job));

  const seedJob = await jobService.create({
    workspaceKey: "ws-revoff",
    workspacePath: workspace,
    agentId: implementer.id,
    title: "Primary Executor Task",
    instructions: "Do primary work",
  });
  await new Promise((resolve) => setTimeout(resolve, 120));

  return {
    dir,
    workspace,
    implementer,
    auditor,
    jobService,
    audits,
    loops,
    seedJob,
    executedJobTitles,
    cleanup: async () => {
      jobRepo.close();
      agentRepo.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

test("T-752 B1: setProjectAutoSettings(reviewerMode: off) cancels running automatic A3 campaign and active AuditLoop run", async () => {
  const h = await createRevOffHarness();
  try {
    // 1. Start an automatic A3 campaign (smartRunId set)
    await h.audits.setSmartMode(true);
    const runId = (await h.audits.getState()).runId ?? "smart-run-1";
    const autoCampaign = await h.audits.start(
      { workspaceKey: "ws-revoff", workspacePath: h.workspace, projectName: "revoff" },
      runId,
    );
    assert.ok(autoCampaign);
    assert.equal(autoCampaign.status, "running");

    // 2. Also admit and dispatch an automatic AuditLoop run on a second workspace key
    const loopSeedJob = await h.jobService.create({
      workspaceKey: "ws-revoff-loop",
      workspacePath: h.workspace,
      agentId: h.implementer.id,
      title: "Primary Executor Task",
      instructions: "Do primary work",
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const autoLoop = await h.loops.admit({
      workspaceKey: "ws-revoff-loop",
      workspacePath: h.workspace,
      projectName: "revoff-loop",
      executor: { agentId: h.implementer.id, jobId: loopSeedJob.id, sessionId: null },
      taskId: "T-752",
      goalId: null,
      terminalDisposition: "job succeeded",
      authorityRef: null,
      autoAudits: true,
    });
    assert.equal(autoLoop.ok, true);
    if (!autoLoop.ok) return;
    await h.loops.advance(autoLoop.run.loopId);
    const beforeLoop = await h.loops.getRun(autoLoop.run.loopId);
    assert.equal(beforeLoop?.state, "REVIEWING");
    const reviewJobId = beforeLoop?.pending?.jobId;
    assert.ok(reviewJobId, "review job should have been dispatched");

    // 3. Turn REV OFF via setProjectAutoSettings (not only setReviewerMode)
    await h.audits.setProjectAutoSettings("ws-revoff", { reviewerMode: "off" });
    await h.audits.setProjectAutoSettings("ws-revoff-loop", { reviewerMode: "off" });

    const afterCampaign = await h.audits.getCampaign(autoCampaign.campaignId);
    assert.equal(afterCampaign?.status, "cancelled");
    const afterLoop = await h.loops.getRun(autoLoop.run.loopId);
    assert.equal(afterLoop?.state, "DISABLED");
    assert.equal(afterLoop?.blocker?.code, "REVIEWER_DISABLED");
    const reviewJob = await h.jobService.get(reviewJobId);
    assert.equal(reviewJob?.status, "cancelled", "underlying reviewer job must be cancelled");
  } finally {
    await h.cleanup();
  }
});

test("T-752 B2: REV OFF refuses enqueueWave/retry on automatic A3 campaign while Director/manual campaigns and primary jobs keep running", async () => {
  const h = await createRevOffHarness();
  try {
    await h.audits.setSmartMode(true);
    const runId = (await h.audits.getState()).runId ?? "smart-run-2";
    const plannedAuto = await h.audits.generate(
      { workspaceKey: "ws-revoff", workspacePath: h.workspace, projectName: "revoff" },
      runId,
    );
    assert.ok(plannedAuto);

    await h.audits.setReviewerMode("off", "ws-revoff");

    // Calling work() on a smartRunId campaign while REV is OFF must refuse enqueueWave
    const afterWork = await h.audits.work(plannedAuto.campaignId);
    assert.equal(afterWork?.status, "cancelled");
    assert.equal(afterWork?.waves[0]?.jobId, null, "REV OFF must not enqueue automatic wave job");

    // Manual/Director campaign (no smartRunId) MUST still work!
    const manualCampaign = await h.audits.start({
      workspaceKey: "ws-revoff",
      workspacePath: h.workspace,
      projectName: "revoff",
    });
    assert.ok(manualCampaign);
    assert.equal(manualCampaign.status, "running");
    assert.ok(manualCampaign.waves[0]?.jobId, "manual/Director campaign must still enqueue wave");

    // Manual on-demand auditNow loop MUST still be admitted and dispatchable!
    const manualLoop = await h.loops.auditNow({
      workspaceKey: "ws-revoff",
      workspacePath: h.workspace,
      projectName: "revoff",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-752-manual",
      goalId: null,
      terminalDisposition: "operator requested",
      authorityRef: "operator",
      autoAudits: false,
    });
    assert.equal(manualLoop.ok, true);
  } finally {
    await h.cleanup();
  }
});

test("T-752 B3: Host dispatch filter refuses queued automatic Reviewer jobs when REV flips OFF before execution", async () => {
  const h = await createRevOffHarness();
  try {
    await h.jobService.setAutoRun(false);
    const admitted = await h.loops.admit({
      workspaceKey: "ws-revoff",
      workspacePath: h.workspace,
      projectName: "revoff",
      executor: { agentId: h.implementer.id, jobId: h.seedJob.id, sessionId: null },
      taskId: "T-752-filter",
      goalId: null,
      terminalDisposition: "job succeeded",
      authorityRef: null,
      autoAudits: true,
    });
    assert.equal(admitted.ok, true);
    if (!admitted.ok) return;
    await h.loops.advance(admitted.run.loopId);
    const run = await h.loops.getRun(admitted.run.loopId);
    const jobId = run?.pending?.jobId;
    assert.ok(jobId);

    const jobBefore = await h.jobService.get(jobId);
    assert.ok(jobBefore);
    assert.equal(await h.loops.canDispatchJob(jobBefore), true);

    await h.audits.setReviewerMode("off", "ws-revoff");
    assert.equal(await h.loops.canDispatchJob(jobBefore), false, "REV OFF must refuse dispatch of queued auto review job");
  } finally {
    await h.cleanup();
  }
});
