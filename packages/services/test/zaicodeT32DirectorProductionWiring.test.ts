import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign, type ZaicodeDirectorConfig } from "@zcode/shared";
import { ZaicodeAgentRepo } from "../src/zaicode/zaicodeAgentRepo.js";
import { ZaicodeAgentService } from "../src/zaicode/zaicodeAgentService.js";
import { createZaicodeAuditAutopilot } from "../src/zaicode/zaicodeAuditAutopilotRuntime.js";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import { ZaicodeAuditService } from "../src/zaicode/zaicodeAuditService.js";
import { directorDirectReviewAdmitted } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";
import { ZaicodeJobRepo } from "../src/zaicode/zaicodeJobRepo.js";
import { ZaicodeJobService } from "../src/zaicode/zaicodeJobService.js";

/**
 * T32, live finding of 2026-12-17: the Director's start of its own queued review
 * passed every test with a hand-made jobs port and did nothing in the product,
 * because the production binding never forwarded it. This runs the composition
 * the Host builds (node.ts): real queue, real audit service, real binding.
 */

const AUTOPILOT_ID = "ap-t32-wiring";
const MODEL = "provider/stub-supervisor";

function directorConfig(project: { workspaceKey: string; workspacePath: string; projectName: string }): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: MODEL,
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "2.0.0" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: [{ ...project, watching: true, acceptanceCriteria: "" }],
    budgets: {
      auditDepth: "quick",
      maxConcurrency: 2,
      maxIterations: null,
      maxModelCalls: 50,
      unlimitedModelCalls: false,
      costCeiling: null,
    },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
}

test("T32: with the queue autopilot off, the Host's own composition starts the Director's review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-t32-wiring-"));
  const workspacePath = join(dir, "project");
  mkdirSync(join(workspacePath, "logs"), { recursive: true });
  writeFileSync(join(workspacePath, "calc.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(workspacePath, ".gitignore"), "/logs/\n");
  const project = { workspaceKey: "ws-t32-wiring", workspacePath, projectName: "T32 wiring" };
  const dbPath = join(dir, "tasks-index.sqlite");
  const agentRepo = new ZaicodeAgentRepo(dbPath, 500);
  const agentService = new ZaicodeAgentService({ repo: agentRepo });
  const jobRepo = new ZaicodeJobRepo(dbPath, 500);
  const started: string[] = [];
  const jobService = new ZaicodeJobService({
    repo: jobRepo,
    getAgent: (agentId) => agentService.get(agentId),
    getExecutor: () => async ({ job }) => {
      started.push(job.title);
      return { sessionId: `session-${job.id}` };
    },
  });
  try {
    await jobService.ensureReady();
    await jobService.setAutoRun(false);
    const store = createZaicodeAuditAutopilotStore({ rootDir: () => join(dir, "autopilots") });
    const audits = new ZaicodeAuditService({
      jobService,
      agentService,
      rootDir: () => join(dir, "audits"),
      directReviewAdmission: ({ autopilotId, workspaceKey, reviewId }) =>
        directorDirectReviewAdmitted(store.load(autopilotId), workspaceKey, reviewId),
    });
    let consults = 0;
    const autopilot = createZaicodeAuditAutopilot({
      audits,
      jobs: jobService,
      store,
      sourceIdentityOf: (path, signal, options) => audits.sourceIdentityOf(path, signal, options),
      generateDirectorText: async () => {
        consults += 1;
        return {
          text: JSON.stringify(
            consults === 1
              ? {
                  action: "REQUEST_FOCUSED_VERIFICATION",
                  rationale: "verify the add operator",
                  evidenceRefs: ["executor reported add implemented"],
                  verificationScope: "the add() operator in calc.js",
                }
              : { action: "OBSERVE_EXECUTOR", rationale: "wait", evidenceRefs: [] },
          ),
        };
      },
    });
    const now = new Date().toISOString();
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: AUTOPILOT_ID,
      operatorActionId: "op-t32-wiring",
      mode: "UNTIL_CLEAN",
      directorConfig: directorConfig(project),
      projects: [project],
      now,
    });
    const entry = campaign.projects[0]!;
    entry.state = "RUNNING";
    entry.lastExecutorSessionId = "sess-exec";
    entry.bindingReconciliationStatus = {
      status: "BOUND_ACTIVE", sessionId: "sess-exec", previousSessionId: null, reason: "bound in test", at: now,
    };
    store.save(campaign);

    for (let pass = 0; pass < 6 && started.length === 0; pass += 1) {
      // The project keeps writing its ignored log while the Director watches it.
      writeFileSync(join(workspacePath, "logs", "run.log"), `pass ${pass}\n`);
      await autopilot.step(AUTOPILOT_ID);
      const queued = (await jobService.list({ workspaceKey: project.workspaceKey })).jobs.length;
      assert.equal(started.length, queued, "a review starts in the pass that queued it");
    }

    const { jobs } = await jobService.list({ workspaceKey: project.workspaceKey });
    const seen = JSON.stringify({ jobs: jobs.map(({ title, status }) => ({ title, status })), project: store.load(AUTOPILOT_ID)?.projects[0] }, null, 1);
    assert.equal(started.length, 1, `the review job never started: ${seen}`);
    assert.match(started[0]!, /^DIRECT REVIEW — T32 wiring/);
    assert.equal(jobs.filter((job) => job.auditMetadata?.waveId === "direct").length, 1, "one review, none withdrawn");
    assert.equal(jobs[0]!.status, "running");
    assert.equal(await jobService.getAutoRun(), false, "the operator's Autopilot: off is untouched");
  } finally {
    jobService.dispose();
    agentRepo.close();
    jobRepo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
