import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNeedsWakeup,
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { applyDirectorCleanConclusion } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";

const NOW = "2026-12-03T04:30:00.000Z";
const PROJECT = "Repo";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
const AUTOPILOT_ID = "ap-late-verification";

function directorConfig(): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/stub-supervisor",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: [{ ...WORKSPACE, watching: true, acceptanceCriteria: "" }],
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

/** The remediation round: found defects on rev-0, delegated the repair. */
function remediatedIteration(iteration: number, sourceIdentity: string): ZaicodeAuditAutopilotIteration {
  return {
    ...cleanIteration(iteration, sourceIdentity),
    findingIds: ["core|F-001"],
    remediationJobIds: ["job-1"],
    remediationApplied: true,
    outcome: "findings",
    outcomeCode: "REMEDIATION_DELEGATED",
  };
}

/**
 * The E-11065 failure shape: the review converged (two clean passes, state
 * CLEAN_VERIFIED) but the trusted verification receipt had not landed yet, so
 * the canonical conclusion parked the project REMEDIATION_UNVERIFIED.
 */
function parkedCampaign(): { campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject } {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: AUTOPILOT_ID,
    operatorActionId: "op-late-verification",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE],
    now: NOW,
  });
  const project = campaign.projects[0]!;
  project.state = "CLEAN_VERIFIED";
  project.iteration = 3;
  project.consecutiveClean = 2;
  project.iterations.push(
    remediatedIteration(1, "sha256:rev-0"),
    cleanIteration(2, "sha256:rev-1"),
    cleanIteration(3, "sha256:rev-1"),
  );
  return { campaign, project };
}

function makeHarness(rootDir: string) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => rootDir });
  const generatedAudits: string[] = [];
  let lateReceipt: ZaicodeDirectorVerificationReceipt | null = null;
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
    readVerificationEvidence: async () => lateReceipt,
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
    }) as never,
    postDirectorSessionMessage: async (message) => ({
      queued: true,
      admissionState: "ADMITTED" as const,
      pendingInputId: message.inputId,
      authoritativeCommandId: `cmd-${message.inputId}`,
    }),
    generateDirectorText: async () => ({
      text: JSON.stringify({ action: "REQUEST_FULL_A3", rationale: "Audit everything again.", evidenceRefs: [] }),
    }),
  });
  return {
    store,
    service,
    generatedAudits,
    setSourceRev: (rev: string) => { sourceRev = rev; },
    landReceipt: (receipt: ZaicodeDirectorVerificationReceipt, files: Record<string, object>) => {
      lateReceipt = receipt;
      const receiptsRoot = join(rootDir, AUTOPILOT_ID, "receipts");
      mkdirSync(receiptsRoot, { recursive: true });
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(receiptsRoot, `${name}.json`), JSON.stringify(body, null, 2));
      }
    },
  };
}

/** The trusted execution receipts the Host runner lands beside the campaign. */
function trustedReceiptFiles(sourceIdentity: string, buildRef: string, testRef: string) {
  return {
    [buildRef]: {
      kind: "BUILD",
      workspacePath: WORKSPACE.workspacePath,
      sourceIdentity,
      exitCode: 0,
      command: "pnpm -r build",
      startedAt: NOW,
      finishedAt: NOW,
    },
    [testRef]: {
      kind: "TEST_EXECUTION",
      workspacePath: WORKSPACE.workspacePath,
      sourceIdentity,
      exitCode: 0,
      command: "pnpm -r test",
      startedAt: NOW,
      finishedAt: NOW,
    },
  };
}

test("R1. SAIHANDOFF-14 §15: a late trusted receipt recovers a REMEDIATION_UNVERIFIED park without any model call", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-late-verif-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign, project } = parkedCampaign();
  // The receipt has not landed yet: the canonical conclusion must park the
  // converged project instead of certifying unverified work.
  const parked = applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  assert.equal(parked?.conclusionStatus, "VERIFICATION_PENDING");
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.stop?.code, "REMEDIATION_UNVERIFIED");
  assert.equal(project.directorStopReason, "VERIFICATION_PENDING");
  assert.equal(campaign.directorStopReason, "VERIFICATION_PENDING");
  h.store.save(campaign);

  // The trusted verification arrives AFTER the conclusion was evaluated.
  h.landReceipt(
    {
      sourceIdentity: "sha256:rev-1",
      workType: "IMPLEMENTATION_WORK",
      testsPassed: true,
      testReceiptRef: "test-late",
      buildMatches: true,
      buildReceiptRef: "build-late",
      ticketTerminal: null,
      ticketId: null,
      provenance: ["driver: late trusted verification"],
    },
    trustedReceiptFiles("sha256:rev-1", "build-late", "test-late"),
  );

  const step = await h.service.step(AUTOPILOT_ID);
  const recovered = (await h.service.load(AUTOPILOT_ID))!;
  const recoveredProject = recovered.projects[0]!;
  assert.equal(recoveredProject.state, "CLEAN_VERIFIED", "the parked review recovered automatically");
  assert.equal(recoveredProject.stop, null);
  assert.equal(recoveredProject.directorStopReason, null);
  assert.equal(recoveredProject.directorConclusionStatus, "CLEAN_VERIFIED");
  assert.equal(recovered.directorStopReason ?? null, null, "the campaign-level stop reason cleared with the park");
  assert.ok(
    step?.decisions.some((decision) => decision.code === "LATE_VERIFICATION_RECOVERED"),
    "the recovery is a typed decision, not silent state repair",
  );
  assert.equal(h.generatedAudits.length, 0, "recovery re-judged durable facts; no audit was dispatched");
});

test("R2. SAIHANDOFF-14 §15: without a receipt the park holds across ticks without spinning work", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-late-verif-hold-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign, project } = parkedCampaign();
  applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  assert.equal(project.state, "BLOCKED");
  h.store.save(campaign);

  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  const held = (await h.service.load(AUTOPILOT_ID))!;
  const heldProject = held.projects[0]!;
  assert.equal(heldProject.state, "BLOCKED", "no receipt means no recovery");
  assert.equal(heldProject.stop?.code, "REMEDIATION_UNVERIFIED");
  assert.equal(h.generatedAudits.length, 0, "a parked project dispatches nothing");
});

test("R3. SAIHANDOFF-14 §15: a receipt bound to a different source generation never lifts the park", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-late-verif-stale-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeTempHarnessWithStaleReceipt(rootDir);
  await h.service.step(AUTOPILOT_ID);
  const held = (await h.service.load(AUTOPILOT_ID))!;
  const heldProject = held.projects[0]!;
  assert.equal(heldProject.state, "BLOCKED", "a stale receipt is not verification for the audited source");
  assert.equal(heldProject.stop?.code, "REMEDIATION_UNVERIFIED");
  assert.equal(h.generatedAudits.length, 0);
});

function makeTempHarnessWithStaleReceipt(rootDir: string) {
  const h = makeHarness(rootDir);
  const { campaign, project } = parkedCampaign();
  applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, null, "sha256:rev-1");
  h.store.save(campaign);
  // The receipt describes a DIFFERENT generation than the one the review audited.
  h.landReceipt(
    {
      sourceIdentity: "sha256:rev-2",
      workType: "IMPLEMENTATION_WORK",
      testsPassed: true,
      testReceiptRef: "test-stale",
      buildMatches: true,
      buildReceiptRef: "build-stale",
      ticketTerminal: null,
      ticketId: null,
      provenance: ["driver: receipt for another generation"],
    },
    trustedReceiptFiles("sha256:rev-2", "build-stale", "test-stale"),
  );
  return h;
}

test("R4. SAIHANDOFF-14 §15: scheduling wakes a REMEDIATION_UNVERIFIED park, even inside a provider cooldown", () => {
  const { campaign, project } = parkedCampaign();
  project.state = "BLOCKED";
  project.stop = {
    by: "blocked",
    code: "REMEDIATION_UNVERIFIED",
    reason: "VERIFICATION_PENDING: receipts missing",
    at: NOW,
  };
  assert.equal(zaicodeAuditAutopilotNeedsWakeup(campaign, NOW), true);

  // Provider cooldown must not hide a zero-model-call recovery.
  campaign.missionPolicy = { nextEligibleAt: "2026-12-03T05:30:00.000Z" };
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, NOW),
    true,
    "late-verification recovery reads durable receipts and spends no model calls",
  );

  // Explicit stops and detached projects still never wake.
  campaign.missionPolicy = undefined;
  campaign.state = "STOPPED";
  assert.equal(zaicodeAuditAutopilotNeedsWakeup(campaign, NOW), false);
  campaign.state = "RUNNING";
  project.autopilotEnabled = false;
  assert.equal(zaicodeAuditAutopilotNeedsWakeup(campaign, NOW), false);
});

/** A RUNNING project whose executor has not reported yet. */
function runningCampaign(): { campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject } {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: AUTOPILOT_ID,
    operatorActionId: "op-late-verification",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE],
    now: NOW,
  });
  const project = campaign.projects[0]!;
  project.state = "RUNNING";
  return { campaign, project };
}

function executorHandback(overrides: Partial<Parameters<ZaicodeAuditAutopilotService["admitDirectorLifecycle"]>[1]> = {}) {
  return {
    eventId: "hb-1",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK" as const,
    workspaceKey: WORKSPACE.workspaceKey,
    campaignId: AUTOPILOT_ID,
    sourceIdentity: "sha256:rev-1",
    outcome: "succeeded",
    executorSessionId: "sess-exec",
    executorReplyFinal: true,
    executorReplyId: "reply-1",
    executorReplySummary: "Implemented multiply(a, b) in calc.js.",
    goalSummary: "implement multiply",
    evidence: ["executorToolReceipt Write calc.js"],
    ...overrides,
  };
}

test("H1. SAIHANDOFF-14 §15: a failed executor terminal never overwrites a recorded successful handback identity", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-failed-terminal-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  const success = await h.service.admitDirectorLifecycle(AUTOPILOT_ID, executorHandback());
  assert.equal(success.admitted, true);
  let stored = (await h.service.load(AUTOPILOT_ID))!;
  let storedProject = stored.projects[0]!;
  assert.equal(storedProject.lastExecutorHandbackId, "hb-1");
  assert.equal(storedProject.lastExecutorSessionId, "sess-exec");
  assert.equal(storedProject.lastExecutorReplySummary, "Implemented multiply(a, b) in calc.js.");

  // The same executor session later ends with a FAILED terminal fact.
  const failed = await h.service.admitDirectorLifecycle(AUTOPILOT_ID, executorHandback({
    eventId: "hb-2",
    outcome: "failed",
    executorReplyId: null,
    executorReplySummary: null,
    executorReplyFinal: false,
    evidence: ["executor turn failed: model_error"],
  }));
  assert.equal(failed.admitted, true, "the failed terminal is still a durable lifecycle fact");
  stored = (await h.service.load(AUTOPILOT_ID))!;
  storedProject = stored.projects[0]!;
  assert.equal(storedProject.lastExecutorHandbackId, "hb-1", "the successful handback identity survives");
  assert.equal(storedProject.lastExecutorHandbackAt, NOW);
  assert.equal(storedProject.lastExecutorReplySummary, "Implemented multiply(a, b) in calc.js.");
  assert.ok(
    stored.directorEvents?.some((record) => record.id === "hb-2"),
    "the failure stays visible as an admitted event",
  );
});

test("H2. SAIHANDOFF-14 §15: with no handback recorded yet, a failed terminal still lands as the executor fact", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-failed-terminal-first-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  const failed = await h.service.admitDirectorLifecycle(AUTOPILOT_ID, executorHandback({
    eventId: "hb-failed-first",
    outcome: "failed",
    executorReplyId: null,
    executorReplySummary: null,
    executorReplyFinal: false,
    evidence: ["executor turn failed: model_error"],
  }));
  assert.equal(failed.admitted, true);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const storedProject = stored.projects[0]!;
  assert.equal(storedProject.lastExecutorHandbackId, "hb-failed-first", "the Director must see the executor failed");
  assert.equal(storedProject.lastExecutorSessionId, "sess-exec");
});

test("H3. SAIHANDOFF-14 §15: a later successful completion replaces a failed terminal identity", async (t) => {
  const rootDir = makeTempDir("zaicode-t686-failed-terminal-recover-");
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  await h.service.admitDirectorLifecycle(AUTOPILOT_ID, executorHandback({
    eventId: "hb-failed-first",
    outcome: "failed",
    executorReplyId: null,
    executorReplySummary: null,
    executorReplyFinal: false,
    evidence: ["executor turn failed: model_error"],
  }));
  const success = await h.service.admitDirectorLifecycle(AUTOPILOT_ID, executorHandback({
    eventId: "hb-recovered",
    outcome: "succeeded",
  }));
  assert.equal(success.admitted, true);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const storedProject = stored.projects[0]!;
  assert.equal(storedProject.lastExecutorHandbackId, "hb-recovered");
  assert.equal(storedProject.lastExecutorReplySummary, "Implemented multiply(a, b) in calc.js.");
  assert.equal(storedProject.lastExecutorReplyFinal, true);
});
