import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotGrant,
  type ZaicodeAuditAutopilotProject,
} from "@zcode/shared";
import {
  zaicodeA3ProjectSummary,
} from "../src/zaicode/zaicodeAuditAutopilotView.js";

const NOW = "2026-10-25T12:00:00.000Z";

function makeGrant(over: Partial<ZaicodeAuditAutopilotGrant> = {}): ZaicodeAuditAutopilotGrant {
  return {
    authoritySource: "E-6774",
    scope: "continuous_maintenance",
    goalIngress: "goal-0123456789abcdef",
    issuedAt: NOW,
    ...over,
  };
}

function makeProject(over: Partial<ZaicodeAuditAutopilotProject> = {}): ZaicodeAuditAutopilotProject {
  return {
    workspaceKey: "wk-1",
    workspacePath: "/repos/proj1",
    projectName: "proj1",
    state: "RUNNING",
    iteration: 0,
    campaignId: null,
    runId: null,
    sourceIdentity: null,
    executorWait: null,
    consecutiveClean: 0,
    lastOpenFindingFingerprint: null,
    repeatedFindingStreak: 0,
    iterations: [],
    findings: [],
    stop: null,
    ...over,
  };
}

function makeCampaign(over: Partial<ZaicodeAuditAutopilotCampaign> = {}): ZaicodeAuditAutopilotCampaign {
  return {
    schemaVersion: ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
    autopilotId: "ap-single-toggle-1",
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    maxIterations: null,
    cleanIterationsRequired: 2,
    state: "RUNNING",
    projects: [makeProject()],
    grants: {},
    createdAt: NOW,
    updatedAt: NOW,
    stop: null,
    ...over,
  };
}

test("Brick D01: default unstarted project shows INTENT: OFF and EFFECTIVE STATUS: DISABLED", () => {
  const summary = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", []);
  assert.equal(summary.intent, "OFF");
  assert.equal(summary.effectiveStatus, "DISABLED");
  assert.equal(summary.effectiveStatusLabel, "DISABLED");
  assert.equal(summary.authority, "None");
  assert.equal(summary.campaignId, null);
  assert.equal(summary.currentIteration, "none");
  assert.equal(summary.projectName, "proj1");
  assert.equal(summary.workspacePath, "/repos/proj1");
  assert.equal(summary.blocker, null);
  assert.match(summary.nextAction, /Toggle A3 Autopilot ON/);
});

test("Brick D02: A3 ON without SAIPEN grant shows WAITING_AUTHORIZATION (never false RUNNING)", () => {
  const c = makeCampaign({
    projects: [makeProject({ autopilotEnabled: true, state: "WAITING_AUTHORIZATION" })],
    grants: {},
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", [c]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "WAITING_AUTHORIZATION");
  assert.equal(summary.effectiveStatusLabel, "waiting for authorization");
  assert.equal(summary.authority, "None (WAITING_AUTHORIZATION)");
  assert.equal(summary.campaignId, "ap-single-toggle-1");
  assert.match(summary.blocker!, /T-424 authority dependency/);
  assert.match(summary.nextAction, /Supply operator persistent grant/);
  assert.notEqual(summary.effectiveStatus, "RUNNING", "Must never claim RUNNING without authority");
});

test("Brick D03: A3 ON with valid SAIPEN grant advances to RUNNING", () => {
  const c = makeCampaign({
    projects: [makeProject({ autopilotEnabled: true, state: "RUNNING", iteration: 1, campaignId: "ap-single-toggle-1" })],
    grants: {
      "wk-1": makeGrant({ authoritySource: "E-6774", scope: "continuous_maintenance" }),
    },
  });
  const summary = zaicodeA3ProjectSummary(
    "wk-1",
    "/repos/proj1",
    [c],
    [{ campaignId: "ap-single-toggle-1", live: { jobId: "job-wave-1" } }],
  );
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "RUNNING");
  assert.equal(summary.effectiveStatusLabel, "running");
  assert.equal(summary.currentIteration, "iteration 1");
  assert.match(summary.authority, /E-6774 \(continuous_maintenance\)/);
  assert.match(summary.currentStage, /Running Quick3 \(job-wave-1\)/);
  assert.equal(summary.blocker, null);
});

test("Brick D04: Global emergency Stop wins over A3 ON intent", () => {
  const c = makeCampaign({
    state: "STOPPED",
    projects: [makeProject({ autopilotEnabled: true, state: "STOPPED" })],
    grants: { "wk-1": makeGrant() },
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", [c]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "STOPPED");
  assert.equal(summary.effectiveStatusLabel, "stopped");
  assert.equal(summary.nextAction, "None (campaign stopped)");
});

test("Brick D05: Manual project Pause wins over A3 ON intent", () => {
  const c = makeCampaign({
    state: "PAUSED",
    projects: [makeProject({ autopilotEnabled: true, state: "PAUSED" })],
    grants: { "wk-1": makeGrant() },
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", [c]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "PAUSED");
  assert.equal(summary.effectiveStatusLabel, "paused");
  assert.match(summary.nextAction, /Resume campaign/);
});

test("Brick D06: Project isolation — toggle on project 1 does not enable project 2", () => {
  const c = makeCampaign({
    projects: [
      makeProject({ workspaceKey: "wk-1", workspacePath: "/repos/proj1", autopilotEnabled: true }),
      makeProject({ workspaceKey: "wk-2", workspacePath: "/repos/proj2", autopilotEnabled: false }),
    ],
    grants: { "wk-1": makeGrant() },
  });
  const s1 = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", [c]);
  const s2 = zaicodeA3ProjectSummary("wk-2", "/repos/proj2", [c]);

  assert.equal(s1.intent, "ON");
  assert.equal(s1.effectiveStatus, "RUNNING");

  assert.equal(s2.intent, "OFF");
  assert.equal(s2.effectiveStatus, "DISABLED");
  assert.equal(s2.authority, "None");
});

test("Brick D07: Waiting for SAIPEN remediation displays stage and executor wait", () => {
  const c = makeCampaign({
    projects: [
      makeProject({
        autopilotEnabled: true,
        state: "WAITING_EXECUTOR",
        iteration: 1,
        executorWait: {
          layerRel: "audit/WAVE-3-COMBINED-001.md",
          operationId: "op-1",
          checks: 2,
          lastCheckedAt: NOW,
          workRef: "T-450",
        },
      }),
    ],
    grants: { "wk-1": makeGrant() },
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", [c]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "WAITING_EXECUTOR");
  assert.equal(summary.effectiveStatusLabel, "waiting for the SAIPEN executor");
  assert.match(summary.currentStage, /Waiting for SAIPEN remediation/);
  assert.match(summary.nextAction, /Observe SAIPEN remediation worker progress/);
});

test("Brick D08: Quiescent state reflects clean convergence resting quiet", () => {
  const c = makeCampaign({
    projects: [
      makeProject({
        autopilotEnabled: true,
        state: "QUIESCENT",
        iteration: 2,
        consecutiveClean: 2,
      }),
    ],
    grants: { "wk-1": makeGrant() },
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repos/proj1", [c]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "QUIESCENT");
  assert.equal(summary.effectiveStatusLabel, "quiescent");
  assert.match(summary.currentStage, /Quiescent \(converged clean\)/);
  assert.match(summary.nextAction, /Resting quiet/);
});
