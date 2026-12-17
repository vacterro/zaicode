import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";

/**
 * T32: a watching Director never moved its project. It queued a read-only
 * review, and with the queue's own autopilot off ("Autopilot: off") nothing
 * ever started that job -- the Director watched a queued job forever. The
 * operator's Director start is the job's Run: its owner starts it.
 */

// ---------------------------------------------------------------------------
// Queue level: dispatchForOwner
// ---------------------------------------------------------------------------

async function jobHarness() {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t32-jobs-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  const started: string[] = [];
  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => async ({ job }) => {
      started.push(job.id);
      return { sessionId: `session-${job.id}` };
    },
  });
  await jobService.ensureReady();
  await jobService.setAutoRun(false);
  const agent = await agentService.create({
    name: "Auditor",
    role: "auditor",
    instructions: "Inspect.",
    enabled: true,
  });
  const create = (workspaceKey = "ws-1") =>
    jobService.create({
      workspaceKey,
      workspacePath: `C:\\zaicode\\${workspaceKey}`,
      agentId: agent.id,
      title: "DIRECT REVIEW",
      auditMetadata: { campaignId: "director", waveId: "core", attempt: 1, directorMirror: true },
      instructions: "Review.",
    });
  return {
    jobService,
    started,
    create,
    dispose: async () => {
      jobService.dispose();
      agentRepo.close();
      jobRepo.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("T32: with the queue autopilot off, the owner starts its queued job", async () => {
  const h = await jobHarness();
  try {
    const job = await h.create();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await h.jobService.get(job.id))?.status, "queued", "Autopilot: off leaves it queued");
    const after = await h.jobService.dispatchForOwner(job.id);
    assert.equal(after?.status, "running");
    assert.deepEqual(h.started, [job.id]);
    const again = await h.jobService.dispatchForOwner(job.id);
    assert.equal(again?.status, "running", "a repeat is single-flight");
    assert.deepEqual(h.started, [job.id], "no second execution");
  } finally {
    await h.dispose();
  }
});

test("T32: a project the operator switched off still waits, and other queued jobs are untouched", async () => {
  const h = await jobHarness();
  try {
    const off = await h.create("ws-off");
    const other = await h.create("ws-1");
    await h.jobService.setWorkspaceDisabled("ws-off", true);
    assert.equal((await h.jobService.dispatchForOwner(off.id))?.status, "queued");
    assert.deepEqual(h.started, []);
    assert.equal((await h.jobService.get(other.id))?.status, "queued", "only the named job may start");
  } finally {
    await h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Director level
// ---------------------------------------------------------------------------

const AT = "2026-12-01T09:00:00.000Z";
const SOURCE = "sha256:rev-1";
const PROJECT = { workspaceKey: "ws-t32", workspacePath: "/repo/t32", projectName: "T32" };

function directorConfig(): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "openai/director-supervisor-v1",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "2.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: "high",
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [{ ...PROJECT, watching: true, acceptanceCriteria: "" }],
    budgets: {
      auditDepth: "quick",
      maxConcurrency: 2,
      maxIterations: null,
      maxModelCalls: 50,
      unlimitedModelCalls: false,
      costCeiling: null,
    },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
}

interface FakeJob {
  status: string;
}

function directorHarness(input: {
  jobs: Record<string, FakeJob>;
  startable: boolean;
  source?: string;
  campaignWaves?: ZaicodeAuditCampaign["waves"];
}) {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t32-director-"));
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => rootDir });
  const startCalls: string[] = [];
  const cancelCalls: string[] = [];
  const jobs: ZaicodeAuditAutopilotDeps["jobs"] = {
    async get(jobId) {
      const job = input.jobs[jobId];
      return job ? { status: job.status } : null;
    },
    async dispatchForOwner(jobId) {
      startCalls.push(jobId);
      const job = input.jobs[jobId];
      if (!job) return null;
      if (input.startable && job.status === "queued") job.status = "running";
      return { status: job.status };
    },
    async cancel(jobId) {
      cancelCalls.push(jobId);
      const job = input.jobs[jobId];
      if (!job) return null;
      job.status = "cancelled";
      return { status: job.status };
    },
  };
  const running = (campaignId: string) =>
    ({ campaignId, status: "running", waves: input.campaignWaves ?? [] }) as unknown as ZaicodeAuditCampaign;
  const service = new ZaicodeAuditAutopilotService({
    store,
    readDirectorPreferences: async () => directorConfig(),
    now: () => new Date(AT),
    audit: {
      async settle() {},
      async generate() {
        throw new Error("no new audit in this test");
      },
      async work(campaignId) {
        return running(campaignId);
      },
      async getCampaign(campaignId) {
        return running(campaignId);
      },
      async cancel(campaignId) {
        return running(campaignId);
      },
      async retry(campaignId) {
        return running(campaignId);
      },
      async fixWithSaipen(campaignId) {
        return running(campaignId);
      },
      async readReport() {
        return null;
      },
      async readDirectReviewReport() {
        return null;
      },
      async readDirectReviewRecord() {
        return null;
      },
      async sourceIdentityOf() {
        return input.source ?? SOURCE;
      },
    },
    jobs,
    readGrant: async () => ({ granted: false, detail: "no standing grant" }),
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: "working",
      sourceIdentity,
      detail: "working",
      at,
    }),
    generateDirectorText: async () => ({ text: "{}" }),
  });
  const seed = (mutate: (campaign: ZaicodeAuditAutopilotCampaign) => void) => {
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: "ap-t32",
      operatorActionId: "op-t32",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig(),
      projects: [PROJECT],
      now: AT,
    });
    mutate(campaign);
    store.save(campaign);
  };
  return {
    service,
    seed,
    startCalls,
    cancelCalls,
    dispose: () => rmSync(rootDir, { recursive: true, force: true }),
  };
}

function seedQueuedReview(campaign: ZaicodeAuditAutopilotCampaign): void {
  campaign.projects[0]!.directorDirectReview = {
    reviewId: "direct-t32",
    jobId: "job-review",
    scope: "baseline review",
    sourceIdentity: SOURCE,
    startedAt: AT,
  };
}

test("T32: a watching Director starts the review it queued instead of waiting on it", async () => {
  const h = directorHarness({ jobs: { "job-review": { status: "queued" } }, startable: true });
  try {
    h.seed(seedQueuedReview);
    const result = await h.service.step("ap-t32");
    assert.deepEqual(h.startCalls, ["job-review"], "pre-fix: never started, the Director only watched");
    assert.ok(result?.actions.some((action) => action.includes("waiting for the DIRECT REVIEW")));
    const after = await h.service.load("ap-t32");
    assert.equal(after?.projects[0]?.directorDirectReview?.jobId, "job-review", "the review stays in flight");
  } finally {
    h.dispose();
  }
});

test("T32: a review the queue cannot admit yet stays in flight and is retried next tick", async () => {
  const h = directorHarness({ jobs: { "job-review": { status: "queued" } }, startable: false });
  try {
    h.seed(seedQueuedReview);
    const result = await h.service.step("ap-t32");
    assert.deepEqual(h.startCalls, ["job-review"]);
    assert.deepEqual(h.cancelCalls, [], "an unchanged source is no reason to withdraw it");
    assert.ok(result?.actions.some((action) => action.includes("the Director starts it as soon as the queue admits it")));
    assert.ok((await h.service.load("ap-t32"))?.projects[0]?.directorDirectReview);
  } finally {
    h.dispose();
  }
});

test("T32: a queued review of a source that has since changed is withdrawn, not watched forever", async () => {
  const h = directorHarness({
    jobs: { "job-review": { status: "queued" } },
    startable: false,
    source: "sha256:rev-2",
  });
  try {
    h.seed(seedQueuedReview);
    await h.service.step("ap-t32");
    assert.deepEqual(h.cancelCalls, ["job-review"]);
    const project = (await h.service.load("ap-t32"))?.projects[0];
    assert.equal(project?.directorDirectReview ?? null, null, "the review no longer owns the tick");
    assert.match(project?.lastDirectReviewOutcome?.detail ?? "", /source changed before the queued DIRECT REVIEW could start/);
  } finally {
    h.dispose();
  }
});

test("T32: an audit wave the autopilot queued is started while it waits on the campaign", async () => {
  const h = directorHarness({
    jobs: { "job-wave": { status: "queued" }, "job-done": { status: "completed" } },
    startable: true,
    campaignWaves: [
      { waveId: "core", status: "complete", jobId: "job-done", reportFile: null, resultSha256: null, completedAt: AT },
      { waveId: "deep", status: "running", jobId: "job-wave", reportFile: null, resultSha256: null, completedAt: null },
    ] as ZaicodeAuditCampaign["waves"],
  });
  try {
    h.seed((campaign) => {
      const project = campaign.projects[0]!;
      project.campaignId = "ac-t32";
      project.iteration = 1;
    });
    await h.service.step("ap-t32");
    assert.deepEqual(h.startCalls, ["job-wave"], "only the queued running wave is started");
  } finally {
    h.dispose();
  }
});
