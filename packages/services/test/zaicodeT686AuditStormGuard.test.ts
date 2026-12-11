import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { applyDirectorCleanConclusion } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";

const NOW = "2026-12-02T12:00:00.000Z";
const PROJECT = "Repo";

function directorConfig(projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/stub-supervisor",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: projects.map((p) => ({ ...p, watching: true, acceptanceCriteria: "" })),
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: 5 },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanIteration(iteration: number, sourceIdentity: string): ZaicodeAuditAutopilotIteration {
  return {
    iteration,
    campaignId: `iter-camp-${iteration}`,
    runId: `iter-run-${iteration}`,
    sourceIdentity,
    completedSourceIdentity: sourceIdentity,
    startedAt: NOW,
    completedAt: NOW,
    waveArtifacts: {},
    combinedSha256: `combined-${iteration}`,
    findingIds: [],
    remediationJobIds: [],
    remediationApplied: false,
    outcome: "clean",
    outcomeCode: null,
    failure: null,
  };
}

function makeHarness(options: { rootDir: string; generateDirectorText?: ZaicodeAuditAutopilotDeps["generateDirectorText"] }) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => options.rootDir });
  const generatedAudits: string[] = [];
  let sourceRev = "sha256:rev-1";
  const service = new ZaicodeAuditAutopilotService({
    store,
    now: () => new Date(NOW),
    audit: {
      async settle() {},
      async generate(project) {
        generatedAudits.push(project.workspaceKey);
        return {
          campaignId: `ac-${generatedAudits.length}`,
          runId: `run-${generatedAudits.length}`,
          status: "running",
          postAuditPolicy: "REPORTS_ONLY",
          sourceIdentity: sourceRev,
          waves: [],
        } as never;
      },
      async work(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async getCampaign(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async cancel(campaignId) { return { campaignId, status: "cancelled", waves: [] } as never; },
      async retry(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async fixWithSaipen(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async readReport() { return null; },
      async sourceIdentityOf() { return sourceRev; },
    },
    jobs: { async get() { return null; } },
    readGrant: async () => ({
      granted: true,
      detail: "authorized",
      grant: {
        authoritySource: "E-100",
        scope: "goal_complete",
        goalIngress: "goal-0123456789abcdef",
        checkpointDue: false,
        detail: "authorized",
      },
    }),
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: "working", sourceIdentity, detail: "working", at,
    }),
    postDirectorSessionMessage: async (message) => ({
      queued: true,
      admissionState: "ADMITTED" as const,
      pendingInputId: message.inputId,
      authoritativeCommandId: `cmd-${message.inputId}`,
    }),
    generateDirectorText: options.generateDirectorText,
  });
  return {
    store,
    service,
    generatedAudits,
    setSourceRev: (rev: string) => { sourceRev = rev; },
  };
}

async function waitForCampaign(
  service: ZaicodeAuditAutopilotService,
  autopilotId: string,
  ready: (campaign: ZaicodeAuditAutopilotCampaign) => unknown,
): Promise<ZaicodeAuditAutopilotCampaign> {
  const until = Date.now() + 2_000;
  while (Date.now() < until) {
    const snapshot = await service.load(autopilotId);
    if (snapshot && ready(snapshot)) return snapshot;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`campaign ${autopilotId} did not reach the expected durable state`);
}

/** A campaign whose project carries a certified CLEAN_VERIFIED conclusion at the current source. */
function certifiedCampaign(
  rootDir: string,
  workspace: { workspaceKey: string; workspacePath: string; projectName: string },
): { campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject } {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-storm",
    operatorActionId: "op-storm",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([workspace]),
    projects: [workspace],
    now: NOW,
  });
  const project = campaign.projects[0]!;
  project.state = "RUNNING";
  project.iteration = 2;
  project.consecutiveClean = 2;
  project.iterations.push(cleanIteration(1, "sha256:rev-1"), cleanIteration(2, "sha256:rev-1"));
  return { campaign, project };
}

/** A supervising model that ALWAYS demands a full re-audit, no matter the evidence. */
const ALWAYS_FULL_A3 = async () => ({
  text: JSON.stringify({ action: "REQUEST_FULL_A3", rationale: "Audit everything again.", evidenceRefs: [] }),
});

test("S1. SAIHANDOFF-6 §3: an ALWAYS-REQUEST_FULL_A3 supervisor cannot start a clean-audit storm after certified convergence", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-storm-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const workspace = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
  const h = makeHarness({ rootDir, generateDirectorText: ALWAYS_FULL_A3 });
  const { campaign, project } = certifiedCampaign(rootDir, workspace);
  // Drive the REAL certification path so the guard's anchors are honest.
  const record = applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  assert.equal(record?.conclusionStatus, "CLEAN_VERIFIED");
  assert.equal(project.directorConclusionStatus, "CLEAN_VERIFIED");
  assert.equal(project.conclusionHandbackId, null);
  h.store.save(campaign);

  // First tick queues the supervisory consult.
  await h.service.step(campaign.autopilotId);
  const consulted = await waitForCampaign(h.service, campaign.autopilotId, (current) =>
    current.projects[0]?.lastSupervisoryDecision?.hostValidated === true);
  assert.equal(consulted.projects[0]!.lastSupervisoryDecision!.action, "REQUEST_FULL_A3");

  // Second tick applies the proposal: the Host suppresses the redundant audit
  // and rests the project in persistent watching -- the model's insistence is
  // not allowed to spend the mission budget on unchanged, verified bytes.
  await h.service.step(campaign.autopilotId);
  const guarded = (await h.service.load(campaign.autopilotId))!;
  const guardedProject = guarded.projects[0]!;
  assert.match(guardedProject.lastSupervisoryDecision?.dispatchedActionId ?? "", /^storm-guard:/);
  assert.equal(guardedProject.state, "QUIESCENT", "persistent watching does not depend on the model choosing it");
  assert.equal(guardedProject.stop?.by, "converged");
  assert.equal(guardedProject.redundantAuditProposals, 1);
  assert.equal(guarded.state, "QUIESCENT", "the mission rests in persistent watching, it is not stopped or ended");
  assert.equal(h.generatedAudits.length, 0, "no audit campaign was opened for already-verified bytes");

  // Further ticks must not consult or audit the resting project either.
  await h.service.step(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  const settled = (await h.service.load(campaign.autopilotId))!;
  assert.equal(settled.projects[0]!.state, "QUIESCENT");
  assert.equal(settled.projects[0]!.redundantAuditProposals, 1, "no repeated consult-audit loop");
  assert.equal(h.generatedAudits.length, 0, "the storm guard held across repeated ticks");
});

test("S2. SAIHANDOFF-6 §3: genuine source drift legitimately reopens verification", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-storm-drift-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const workspace = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
  const h = makeHarness({ rootDir, generateDirectorText: ALWAYS_FULL_A3 });
  const { campaign, project } = certifiedCampaign(rootDir, workspace);
  applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  h.store.save(campaign);
  h.setSourceRev("sha256:rev-2");

  await h.service.step(campaign.autopilotId);
  await waitForCampaign(h.service, campaign.autopilotId, (current) =>
    current.projects[0]?.lastSupervisoryDecision?.hostValidated === true);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.generatedAudits.length, 1, "changed bytes are new evidence and are re-audited");
});

test("S3. SAIHANDOFF-6 §3: changed acceptance criteria legitimately reopen verification", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-storm-criteria-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const workspace = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
  const h = makeHarness({ rootDir, generateDirectorText: ALWAYS_FULL_A3 });
  const { campaign, project } = certifiedCampaign(rootDir, workspace);
  applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  campaign.directorConfig!.projects[0]!.acceptanceCriteria = "New acceptance requirement";
  h.store.save(campaign);

  await h.service.step(campaign.autopilotId);
  await waitForCampaign(h.service, campaign.autopilotId, (current) =>
    current.projects[0]?.lastSupervisoryDecision?.hostValidated === true);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.generatedAudits.length, 1, "a new acceptance requirement is not a redundant audit");
});

test("S4. SAIHANDOFF-6 §3: a fresh executor handback legitimately reopens verification", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-storm-handback-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const workspace = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
  const h = makeHarness({ rootDir, generateDirectorText: ALWAYS_FULL_A3 });
  const { campaign, project } = certifiedCampaign(rootDir, workspace);
  applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  campaign.projects[0]!.lastExecutorHandbackId = "session-turn:executor:turn-9";
  h.store.save(campaign);

  await h.service.step(campaign.autopilotId);
  await waitForCampaign(h.service, campaign.autopilotId, (current) =>
    current.projects[0]?.lastSupervisoryDecision?.hostValidated === true);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.generatedAudits.length, 1, "fresh operator work must earn fresh verification");
});

test("S5. SAIHANDOFF-6 §3: without a certified conclusion the guard does not touch ordinary audits", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-storm-preconv-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const workspace = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
  const h = makeHarness({ rootDir, generateDirectorText: ALWAYS_FULL_A3 });
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-storm",
    operatorActionId: "op-storm",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([workspace]),
    projects: [workspace],
    now: NOW,
  });
  campaign.projects[0]!.state = "RUNNING";
  h.store.save(campaign);

  await h.service.step(campaign.autopilotId);
  await waitForCampaign(h.service, campaign.autopilotId, (current) =>
    current.projects[0]?.lastSupervisoryDecision?.hostValidated === true);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.generatedAudits.length, 1, "the required first clean pass proceeds unharmed");
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING");
  assert.notEqual(project.redundantAuditProposals ?? 0, 1);
});
