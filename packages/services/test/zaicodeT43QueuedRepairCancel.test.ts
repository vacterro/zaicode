import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign, type ZaicodeDirectorConfig } from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";

/**
 * T43: a remediation job the Director queued stands on the authority it had
 * when it was queued. OFF for the project and Pause take that authority back,
 * so the job cannot start later from the queue; a running job is left to Stop.
 */

const NOW = "2026-12-17T16:00:00.000Z";
const AUTOPILOT_ID = "ap-t43-queued-repair";
const PROJECTS = [
  { workspaceKey: "wk-a", workspacePath: "/repo-a", projectName: "A" },
  { workspaceKey: "wk-b", workspacePath: "/repo-b", projectName: "B" },
];

function directorConfig(): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/stub",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: PROJECTS.map((project) => ({ ...project, watching: true, acceptanceCriteria: "" })),
    budgets: { auditDepth: "deep", maxConcurrency: 2, maxIterations: null, costCeiling: 5 },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
}

function setup(jobStates: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "zaicode-t43-queued-repair-"));
  const jobs = new Map(Object.entries(jobStates));
  const cancelled: string[] = [];
  const deps: ZaicodeAuditAutopilotDeps = {
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    now: () => new Date(NOW),
    audit: {
      async getCampaign(campaignId: string) {
        return { campaignId, status: "complete", fixJobId: `fix-${campaignId}`, waves: [] } as never;
      },
    } as never,
    jobs: {
      async get(jobId: string) {
        const status = jobs.get(jobId);
        return status ? { status } : null;
      },
      async cancel(jobId: string) {
        cancelled.push(jobId);
        jobs.set(jobId, "cancelled");
        return { status: "cancelled" };
      },
    },
    readGrant: async () => ({ granted: false, detail: "not needed here" }),
    readLayer: async (_path, _rel, sourceIdentity, at) => ({ phase: "unknown", sourceIdentity, detail: "", at }),
  };
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: AUTOPILOT_ID,
    operatorActionId: "op-t43",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: PROJECTS,
    now: NOW,
  });
  for (const project of campaign.projects) {
    project.state = "RUNNING";
    project.campaignId = `camp-${project.projectName}`;
  }
  deps.store.save(campaign);
  return { service: new ZaicodeAuditAutopilotService(deps), jobs, cancelled, root };
}

test("T43: OFF for one project cancels that project's queued repair and nothing else", async (t) => {
  const h = setup({ "fix-camp-A": "queued", "fix-camp-B": "queued" });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  await h.service.setProjectAutopilotEnabled("wk-a", "/repo-a", "A", false, "op-off", AUTOPILOT_ID);
  assert.deepEqual(h.cancelled, ["fix-camp-A"]);
  assert.equal(h.jobs.get("fix-camp-B"), "queued", "the sibling project keeps its repair");
});

test("T43: Pause cancels queued repairs and leaves running work to Stop", async (t) => {
  const h = setup({ "fix-camp-A": "queued", "fix-camp-B": "running" });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const paused = await h.service.pause(AUTOPILOT_ID);
  assert.equal(paused?.state, "PAUSED");
  assert.deepEqual(h.cancelled, ["fix-camp-A"]);
  assert.equal(h.jobs.get("fix-camp-B"), "running");
});
