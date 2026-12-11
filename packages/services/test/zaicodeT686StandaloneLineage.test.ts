import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorOneshotRecord,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";

import { applyDirectorCleanConclusion, reopenProjectForDirectorReview } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";
import { evaluateDirectorCriteria } from "../src/zaicode/zaicodeDirectorEvidenceTrust.js";

/**
 * SAIHANDOFF-7 §4 (T-686): a standalone AUDIT 1x request is admitted against
 * one source, but its own authorized repair legitimately moves that source.
 * Settlement must follow the repair lineage to the actual verified final
 * source; an unrelated edit, a missing initial fingerprint or a changed policy
 * must never be laundered into VERIFIED.
 */

const NOW = "2026-12-02T12:00:00.000Z";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };

function directorConfig(): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/mission-director",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: [{ ...WORKSPACE, watching: true, acceptanceCriteria: "AC-1" }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: 5 },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
}

/** The admission-time verification scope, computed the same way the service does. */
function scopeOf(config: ZaicodeDirectorConfig): string {
  return createHash("sha256").update(JSON.stringify([
    config.projects.find((project) => project.workspaceKey === WORKSPACE.workspaceKey)?.acceptanceCriteria,
    config.budgets.auditDepth, config.policy, config.modelId, config.modelPolicy,
  ])).digest("hex");
}

function makeHarness(rootDir: string) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => rootDir });
  const sourceRev = { value: "sha256:rev-A" };
  const service = new ZaicodeAuditAutopilotService({
    store,
    now: () => new Date(NOW),
    readDirectorPreferences: async () => directorConfig(),
    audit: {
      async settle() {},
      async generate(project) {
        return {
          campaignId: `ac-${project.workspaceKey}`,
          runId: "run-wake",
          status: "running",
          postAuditPolicy: "REPORTS_ONLY",
          sourceIdentity: sourceRev.value,
          waves: [],
        } as never;
      },
      async work(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async getCampaign(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async cancel(campaignId) { return { campaignId, status: "cancelled", waves: [] } as never; },
      async retry(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async fixWithSaipen(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async readReport() { return null; },
      async sourceIdentityOf() { return sourceRev.value; },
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
    generateDirectorText: async () => ({
      text: JSON.stringify({ action: "OBSERVE_EXECUTOR", rationale: "Watch the executor.", evidenceRefs: [] }),
    }),
  } satisfies ZaicodeAuditAutopilotDeps);
  return { store, service, setSourceRev: (rev: string) => { sourceRev.value = rev; } };
}

interface IterationSpec {
  source: string;
  closedAt: string;
  outcome: "clean" | "findings" | "failed";
  repaired?: boolean;
  runId?: string;
}

/** Script the campaign's durable iteration history exactly as the service would persist it. */
function scriptIterations(
  campaign: ZaicodeAuditAutopilotCampaign,
  specs: readonly IterationSpec[],
): ZaicodeAuditAutopilotProject {
  const project = campaign.projects[0]!;
  project.iterations = specs.map((spec, index) => ({
    iteration: index + 1,
    campaignId: `audit-${index + 1}`,
    runId: spec.runId ?? `run-${index + 1}`,
    sourceIdentity: spec.source,
    completedSourceIdentity: spec.closedAt,
    startedAt: NOW,
    completedAt: NOW,
    waveArtifacts: {},
    combinedSha256: `combined-${index + 1}`,
    findingIds: spec.outcome === "findings" ? [`finding-${index + 1}`] : [],
    remediationJobIds: spec.repaired ? [`job-${index + 1}`] : [],
    remediationApplied: spec.repaired === true,
    outcome: spec.outcome,
    outcomeCode: null,
    failure: null,
  }));
  project.iteration = specs.length;
  project.findings = specs.some((spec) => spec.outcome === "findings")
    ? [{
      id: "finding-1",
      severity: "P1",
      title: "broken behavior",
      evidence: ["repro"],
      affectedFiles: ["a.ts"],
      reproduction: ["run it"],
      resolved: true,
      firstSeenAt: NOW,
    } as never]
    : [];
  project.campaignId = null;
  project.runId = null;
  project.sourceIdentity = null;
  project.executorWait = null;
  campaign.state = "QUIESCENT";
  return project;
}

function oneshotRecord(overrides: Partial<ZaicodeDirectorOneshotRecord> = {}): ZaicodeDirectorOneshotRecord {
  return {
    id: "director-oneshot-standalone",
    operatorActionId: "op-standalone",
    ...WORKSPACE,
    executorSessionId: "sess-1",
    requestedMode: "BOUNDED",
    requestedMaxIterations: 1,
    enqueuedAt: NOW,
    state: "ADMITTED",
    campaignId: "ap-standalone",
    absorbedBy: null,
    attempts: 1,
    lastAdmissionReason: null,
    settledAt: null,
    settleReason: null,
    cancelRequestedAt: null,
    standaloneSourceIdentity: "sha256:rev-A",
    verificationScope: scopeOf(directorConfig()),
    executorTurnId: "turn-1",
    ...overrides,
  };
}

/** Seed one standalone campaign + its durable request, without the admission wake. */
async function seedStandalone(
  h: ReturnType<typeof makeHarness>,
  record: ZaicodeDirectorOneshotRecord = oneshotRecord(),
): Promise<{ campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject }> {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-standalone",
    operatorActionId: record.operatorActionId,
    mode: "BOUNDED",
    maxIterations: 1,
    directorConfig: { ...directorConfig(), mode: "BOUNDED", budgets: { ...directorConfig().budgets, maxIterations: 1 } },
    projects: [WORKSPACE],
    now: NOW,
  });
  campaign.directorOneshotId = record.id;
  h.store.save(campaign);
  await h.store.updateDirectorOneshots((records) => ({
    result: null,
    records: [...records.filter((entry) => entry.id !== record.id), record],
  }));
  return { campaign, project: campaign.projects[0]! };
}

function certify(h: ReturnType<typeof makeHarness>, source: string): void {
  const campaign = h.store.load("ap-standalone")!;
  const project = campaign.projects[0]!;
  const trust = {
    sourceIdentity: "VERIFIED", tests: "VERIFIED", build: "VERIFIED",
    packagedAcceptance: "NOT_APPLICABLE", ticketTerminal: "UNAVAILABLE",
    criteria: evaluateDirectorCriteria(["AC-1"], ["AC-1"]), notes: [],
  } as const;
  const record = applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, trust, source);
  assert.equal(record?.state, "CLEAN_VERIFIED");
  h.store.save(campaign);
}

async function settle(h: ReturnType<typeof makeHarness>) {
  return h.service.admitDirectorOneshots({});
}

async function recordOf(h: ReturnType<typeof makeHarness>, id = "director-oneshot-standalone") {
  return h.service.listDirectorOneshots().then((records) => records.find((entry) => entry.id === id)!);
}

test("S1. SAIHANDOFF-7 §4: no defects -- the request settles VERIFIED on the admission source", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s1-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign, project } = await seedStandalone(h);
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-A");
  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.state, "SETTLED");
  assert.equal(done.settlement?.classification, "VERIFIED");
  assert.equal(done.settlement?.sourceIdentity, "sha256:rev-A");
  assert.equal(done.settlement?.requestId, done.id, "the original operator request identity survives");
  assert.equal(project.iterations.at(-1)?.outcome, "clean");
});

test("S2. SAIHANDOFF-7 §4: one authorized repair -- settlement covers the repaired verified source", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s2-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h);
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-B");
  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.state, "SETTLED");
  assert.equal(done.settlement?.classification, "VERIFIED", "authorized repair must not leave the request INCOMPLETE");
  assert.equal(done.settlement?.sourceIdentity, "sha256:rev-B", "the actual verified final source is recorded");
  assert.ok(done.settlement?.evidenceDigest, "source-bound evidence is retained");
});

test("S3. SAIHANDOFF-7 §4: two authorized repairs -- the whole lineage is followed", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s3-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h);
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-C", outcome: "findings", repaired: true },
    { source: "sha256:rev-C", closedAt: "sha256:rev-C", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-C", closedAt: "sha256:rev-C", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-C");
  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.settlement?.classification, "VERIFIED");
  assert.equal(done.settlement?.sourceIdentity, "sha256:rev-C");
});

test("S4. SAIHANDOFF-7 §4: an unrelated source change never satisfies the request", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s4-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h);
  // An external edit moved the tree between iterations: no repair hop owns the
  // transition, so the later clean passes must not cover this request.
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: false },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-B");
  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.state, "SETTLED");
  assert.equal(done.settlement?.classification, "INCOMPLETE", "drifted source must never be certified");
});

test("S5. SAIHANDOFF-7 §4: an unavailable initial fingerprint cannot be verified", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s5-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h, oneshotRecord({ standaloneSourceIdentity: "unknown" }));
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-A");
  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.settlement?.classification, "INCOMPLETE");
  assert.equal(done.settlement?.sourceIdentity, null);
});

test("S6. SAIHANDOFF-7 §4: a changed policy scope supersedes the request instead of verifying it", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s6-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h, oneshotRecord({ verificationScope: "old-policy-scope" }));
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-A");
  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.settlement?.classification, "SUPERSEDED");
});

test("S7. SAIHANDOFF-7 §4: the repair lineage survives a Host restart", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s7-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const first = makeHarness(rootDir);
  const { campaign } = await seedStandalone(first);
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-2" },
  ]);
  first.store.save(campaign);
  certify(first, "sha256:rev-B");

  // A different Host generation reads only durable state.
  const restarted = makeHarness(rootDir);
  assert.equal((await settle(restarted)).settled, 1);
  const done = await recordOf(restarted);
  assert.equal(done.settlement?.classification, "VERIFIED");
  assert.equal(done.settlement?.sourceIdentity, "sha256:rev-B");
});

test("S8. SAIHANDOFF-7 §4: a linked follower shares only the cover's actual verified lineage", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s8-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const cover = oneshotRecord();
  const { campaign } = await seedStandalone(h, cover);
  const scope = scopeOf(directorConfig());
  const follower = oneshotRecord({
    id: "director-oneshot-follower",
    operatorActionId: "op-follower",
    state: "QUEUED",
    campaignId: null,
    standaloneSourceIdentity: null,
    eligibleAt: NOW,
    verificationScope: scope,
    absorbedBy: {
      campaignId: "ap-standalone",
      recordId: cover.id,
      reason: "linked to the compatible in-flight verification for this session and turn",
    },
  });
  await h.store.updateDirectorOneshots((records) => ({ result: null, records: [...records, follower] }));
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-B");
  assert.equal((await settle(h)).settled, 2, "cover and follower settle from the same actual outcome");
  const doneCover = await recordOf(h, cover.id);
  const doneFollower = await recordOf(h, follower.id);
  assert.equal(doneCover.settlement?.classification, "VERIFIED");
  assert.equal(doneFollower.settlement?.classification, "VERIFIED");
  assert.equal(doneFollower.settlement?.sourceIdentity, "sha256:rev-B");
  assert.equal(doneFollower.settlement?.coveringRequestId, cover.id, "success stays tied to the actual cover");
  assert.equal(doneFollower.settlement?.requestId, follower.id, "each request keeps its own identity");
});

test("S9. SAIHANDOFF-7 §4: a stopped cover releases its follower without inheriting success", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s9-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const cover = oneshotRecord();
  const { campaign } = await seedStandalone(h, cover);
  const follower = oneshotRecord({
    id: "director-oneshot-follower",
    operatorActionId: "op-follower",
    state: "QUEUED",
    campaignId: null,
    standaloneSourceIdentity: null,
    eligibleAt: NOW,
    absorbedBy: { campaignId: "ap-standalone", recordId: cover.id, reason: "pending coverage" },
  });
  await h.store.updateDirectorOneshots((records) => ({ result: null, records: [...records, follower] }));
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-A", closedAt: "sha256:rev-A", outcome: "clean", runId: "clean-2" },
  ]);
  campaign.state = "STOPPED";
  h.store.save(campaign);
  await settle(h);
  const doneCover = await recordOf(h, cover.id);
  assert.equal(doneCover.state, "SETTLED");
  assert.notEqual(doneCover.settlement?.classification, "VERIFIED", "a stopped campaign cannot certify");
  const released = await recordOf(h, follower.id);
  assert.equal(released.state, "ADMITTED", "the follower receives its own verification intent");
  assert.equal(released.absorbedBy, null, "the dead link is fully severed");
  assert.notEqual(released.campaignId, cover.campaignId, "the follower never inherits the dead cover");
});

test("S10. SAIHANDOFF-7 §4: real admission captures the standalone source identity durably", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s10-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const queued = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-real-admission", ...WORKSPACE, executorSessionId: "sess-1",
  });
  const admitted = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  assert.equal(admitted.admitted, 1);
  const record = await recordOf(h, queued.id);
  assert.equal(record.state, "ADMITTED");
  assert.ok(record.campaignId);
  assert.equal(record.standaloneSourceIdentity, "sha256:rev-A", "the admission fingerprint is durable");
  assert.equal(record.verificationScope, scopeOf({ ...directorConfig(), mode: "BOUNDED", budgets: { ...directorConfig().budgets, maxIterations: 1 }, projects: [{ ...WORKSPACE, watching: true, acceptanceCriteria: "AC-1" }] }));
});

test("S11. SAIHANDOFF-12 §9: a review reopen fences convergence, never the repair lineage", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s11-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h);
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-2" },
  ]);
  h.store.save(campaign);
  certify(h, "sha256:rev-B");

  // A transient settle failure let new operator work reopen the mission before
  // the request settled: the reopen fences the mission's convergence evidence,
  // and the new cycle converges on its own source.
  const reopened = h.store.load("ap-standalone")!;
  const reopenedProject = reopened.projects[0]!;
  reopenProjectForDirectorReview(reopened, reopenedProject, NOW);
  for (const [index, runId] of ["clean-3", "clean-4"].entries()) {
    reopenedProject.iterations.push({
      iteration: 4 + index,
      campaignId: `audit-${4 + index}`,
      runId,
      sourceIdentity: "sha256:rev-C",
      completedSourceIdentity: "sha256:rev-C",
      startedAt: NOW, completedAt: NOW,
      waveArtifacts: {}, combinedSha256: `combined-${4 + index}`,
      findingIds: [], remediationJobIds: [], remediationApplied: false,
      outcome: "clean", outcomeCode: null, failure: null,
    });
  }
  reopenedProject.iteration = 5;
  reopenedProject.consecutiveClean = 2;
  h.store.save(reopened);
  certify(h, "sha256:rev-C");

  // The supervisor's watching transition lands the converged campaign in
  // QUIESCENT; scriptIterations models the same state for the seeded cycles.
  const converged = h.store.load("ap-standalone")!;
  converged.projects[0]!.state = "QUIESCENT";
  converged.state = "QUIESCENT";
  h.store.save(converged);

  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.state, "SETTLED");
  assert.equal(done.settlement?.classification, "VERIFIED",
    "the request settles on its own mission's verified source");
  assert.equal(done.settlement?.sourceIdentity, "sha256:rev-B",
    "the fence never removed the mission's earned repair lineage");
});

test("S12. SAIHANDOFF-12 §9: a bare remediationApplied flag without correlation never hops", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s12-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h);
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-1" },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "clean", runId: "clean-2" },
  ]);
  // The first iteration claims a remediation was applied but carries neither
  // the remediation jobs nor the delegated-executor code that correlates the
  // transition to an authorized repair.
  const uncorrelated = campaign.projects[0]!.iterations[0]!;
  uncorrelated.remediationJobIds = [];
  uncorrelated.outcomeCode = null;
  h.store.save(campaign);
  certify(h, "sha256:rev-B");

  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.equal(done.settlement?.classification, "INCOMPLETE",
    "an unattributed transition never joins the request's lineage");
  assert.equal(done.settlement?.sourceIdentity, null);
});

test("S13. SAIHANDOFF-12 §9: a merged unrelated edit is only accepted through full re-audit", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-lineage-s13-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = await seedStandalone(h);
  // The authorized repair and a concurrent unrelated edit landed in the same
  // window, so the iteration's completed identity is the merged tree. The
  // merged bytes fail the next full audit, so no clean pass ever covers them.
  scriptIterations(campaign, [
    { source: "sha256:rev-A", closedAt: "sha256:rev-B", outcome: "findings", repaired: true },
    { source: "sha256:rev-B", closedAt: "sha256:rev-B", outcome: "findings", runId: "remerged" },
  ]);
  const project = campaign.projects[0]!;
  project.state = "NO_PROGRESS";
  campaign.state = "NO_PROGRESS";
  h.store.save(campaign);

  assert.equal((await settle(h)).settled, 1);
  const done = await recordOf(h);
  assert.notEqual(done.settlement?.classification, "VERIFIED",
    "a merged source that fails its full audit never certifies the request");
  assert.equal(done.settlement?.sourceIdentity, null);
});

