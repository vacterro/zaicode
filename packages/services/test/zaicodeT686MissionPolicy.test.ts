import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotAdmitIteration,
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorOneshotRecord,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";

import { directorStopForCampaign } from "../src/zaicode/zaicodeDirectorRuntime.js";
import { createInitialDirectorBudget } from "../src/zaicode/zaicodeDirectorBudget.js";

/**
 * SAIHANDOFF-12 §10 (T-686): AUDIT 1x is ONE requested verification/remediation
 * mission that may contain multiple necessary iterations. The campaign's
 * declared policy must be the enforced policy: a standalone one-shot campaign
 * is UNTIL_CLEAN (no iteration cap, no bypass branch), its spend stays bounded
 * by the operator's model-call and cost limits, a genuine operator BOUNDED
 * campaign still stops at its declared bound, and a converged one-shot
 * campaign releases its workspace ownership instead of watching forever.
 */

const NOW = "2026-12-03T12:00:00.000Z";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };

function directorConfig(): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/mission-director",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
    projects: [{ ...WORKSPACE, watching: true, acceptanceCriteria: "AC-1" }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, maxModelCalls: 60, costCeiling: 5 },
    triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
  };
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

function queuedRecord(id: string, executorSessionId = "sess-1"): ZaicodeDirectorOneshotRecord {
  return {
    id,
    operatorActionId: `op-${id}`,
    ...WORKSPACE,
    executorSessionId,
    requestedMode: "BOUNDED",
    requestedMaxIterations: 1,
    enqueuedAt: NOW,
    state: "QUEUED",
    campaignId: null,
    absorbedBy: null,
    attempts: 0,
    lastAdmissionReason: null,
    settledAt: null,
    settleReason: null,
    cancelRequestedAt: null,
  };
}

async function enqueue(h: ReturnType<typeof makeHarness>, record: ZaicodeDirectorOneshotRecord): Promise<void> {
  await h.store.updateDirectorOneshots((records) => ({
    result: null,
    records: [...records.filter((entry) => entry.id !== record.id), record],
  }));
}

async function recordOf(h: ReturnType<typeof makeHarness>, id: string) {
  const records = await h.service.listDirectorOneshots();
  return records.find((entry) => entry.id === id)!;
}

/** Seed a converged campaign (and its settled request when one-shot bound). */
async function seedConvergedStandalone(
  h: ReturnType<typeof makeHarness>,
  autopilotId: string,
  recordId: string,
  options: { oneshot?: boolean } = {},
): Promise<void> {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId, operatorActionId: `op-${recordId}`, mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE], now: NOW,
  });
  if (options.oneshot !== false) campaign.directorOneshotId = recordId;
  const project = campaign.projects[0]!;
  project.lastExecutorSessionId = "sess-1";
  project.state = "CLEAN_VERIFIED";
  project.consecutiveClean = 2;
  project.iterations = [1, 2].map((index) => ({
    iteration: index,
    campaignId: `ac-seed-${index}`,
    runId: `run-seed-${index}`,
    sourceIdentity: "sha256:rev-A",
    completedSourceIdentity: "sha256:rev-A",
    startedAt: NOW,
    completedAt: NOW,
    waveArtifacts: {},
    combinedSha256: `combined-seed-${index}`,
    findingIds: [],
    remediationJobIds: [],
    remediationApplied: false,
    outcome: "clean" as const,
    outcomeCode: null,
    failure: null,
  }));
  project.iteration = 2;
  campaign.state = "CLEAN_VERIFIED";
  h.store.save(campaign);
  if (options.oneshot !== false) {
    await h.store.updateDirectorOneshots((records) => ({
      result: null,
      records: [...records.filter((entry) => entry.id !== recordId), {
        ...queuedRecord(recordId),
        state: "SETTLED" as const,
        campaignId: autopilotId,
        settledAt: NOW,
        settleReason: "seeded verified",
        settlement: {
          classification: "VERIFIED" as const,
          requestId: recordId,
          coveringRequestId: recordId,
          campaignId: autopilotId,
          executorSessionId: "sess-1",
          executorTurnId: "turn-1",
          acceptanceCriteria: "AC-1",
          verificationScope: null,
          sourceIdentity: "sha256:rev-A",
          runId: "run-seed-2",
          evidenceDigest: `combined-seed-2`,
          conclusionEventId: null,
        },
      }],
    }));
  }
}

/** Close the project's open iteration the way a completed clean audit would. */
function closeOpenIteration(campaign: ZaicodeAuditAutopilotCampaign, outcome: "clean" | "findings" = "clean"): void {
  const project = campaign.projects[0]!;
  const open = project.iterations.at(-1)!;
  open.outcome = outcome;
  open.completedAt = NOW;
  open.completedSourceIdentity = open.sourceIdentity;
  open.combinedSha256 = `combined-${open.iteration}`;
  project.campaignId = null;
  project.runId = null;
}


test("M1. SAIHANDOFF-12 §10: standalone admission declares the enforced mission policy", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "t686-mission-policy-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);
  await enqueue(h, queuedRecord("director-oneshot-mp1"));

  const outcome = await h.service.admitDirectorOneshots({ immediateRecordId: "director-oneshot-mp1" });
  assert.equal(outcome.admitted, 1, `the request is admitted (${JSON.stringify(outcome)})`);

  const record = await recordOf(h, "director-oneshot-mp1");
  assert.equal(record.state, "ADMITTED");
  const campaign = h.store.load(record.campaignId!)!;
  assert.equal(campaign.directorOneshotId, record.id, "the campaign is bound to this request");
  assert.equal(campaign.mode, "UNTIL_CLEAN", "the campaign declares mission semantics");
  assert.equal(campaign.maxIterations, null, "no contradictory iteration bound is declared");
  assert.equal(campaign.directorConfig!.mode, "UNTIL_CLEAN");
  assert.equal(campaign.directorConfig!.budgets.maxIterations, null);
  assert.equal(campaign.directorConfig!.budgets.unlimitedModelCalls, false, "spend stays bounded");
  assert.equal(campaign.directorBudget!.modelCallLimit, 60, "the operator's model-call limit is the mission budget");
  assert.equal(campaign.directorBudget!.unlimitedModelCalls, undefined);
});

test("M2. SAIHANDOFF-12 §10: the mission admits the iterations it needs without any bypass branch", async () => {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-mp2", operatorActionId: "op-mp2", mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE], now: NOW,
  });
  campaign.directorOneshotId = "director-oneshot-mp2";
  const admit = () => zaicodeAuditAutopilotAdmitIteration(campaign, {
    workspaceKey: WORKSPACE.workspaceKey,
    campaignId: `ac-${campaign.projects[0]!.iterations.length + 1}`,
    runId: `run-${campaign.projects[0]!.iterations.length + 1}`,
    sourceIdentity: "sha256:rev-A", at: NOW,
  });

  for (const expectedIteration of [1, 2, 3]) {
    const result = admit();
    assert.equal(result.admitted, true, `iteration ${expectedIteration} admits (${result.reason})`);
    assert.equal(result.iteration, expectedIteration);
    closeOpenIteration(campaign);
  }
});

test("M3. SAIHANDOFF-12 §10: a genuine operator BOUNDED campaign still stops at its declared bound", async () => {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-mp3", operatorActionId: "op-mp3", mode: "BOUNDED", maxIterations: 2,
    directorConfig: directorConfig(),
    projects: [WORKSPACE], now: NOW,
  });
  const admit = () => zaicodeAuditAutopilotAdmitIteration(campaign, {
    workspaceKey: WORKSPACE.workspaceKey,
    campaignId: `ac-${campaign.projects[0]!.iterations.length + 1}`,
    runId: `run-${campaign.projects[0]!.iterations.length + 1}`,
    sourceIdentity: "sha256:rev-A", at: NOW,
  });

  assert.equal(admit().admitted, true, "iteration 1 admits");
  closeOpenIteration(campaign);
  assert.equal(admit().admitted, true, "iteration 2 admits");
  closeOpenIteration(campaign);

  const refused = admit();
  assert.equal(refused.admitted, false, "the declared bound is enforced with no special case");
  assert.equal(refused.code, "ITERATION_LIMIT");
  assert.equal(campaign.projects[0]!.state, "STOPPED");
  assert.equal(campaign.projects[0]!.stop!.code, "ITERATION_LIMIT");
});

test("M4. SAIHANDOFF-12 §10: the mission is spend-bounded, never iteration-bounded", async () => {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-mp4", operatorActionId: "op-mp4", mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE], now: NOW,
  });
  campaign.directorOneshotId = "director-oneshot-mp4";
  campaign.directorBudget = createInitialDirectorBudget("UNTIL_CLEAN", null, campaign.directorConfig!);
  const project = campaign.projects[0]!;
  project.iteration = 7;
  project.consecutiveClean = 0;

  assert.equal(directorStopForCampaign(campaign), null, "a healthy deep mission has no stop reason");

  // modelCallsUsed is a derived total: committed dispatches are the durable fact.
  campaign.directorBudget!.modelDispatchesCompleted = campaign.directorBudget!.modelCallLimit;
  assert.equal(directorStopForCampaign(campaign), "MODEL_CALL_LIMIT", "the operator's spend bound still stops the mission");

  campaign.directorConfig!.budgets.costCeiling = 5;
  campaign.directorBudget = createInitialDirectorBudget("UNTIL_CLEAN", null, campaign.directorConfig!);
  campaign.directorBudget.costKnown = true;
  campaign.directorBudget.costActual = 5;
  assert.equal(directorStopForCampaign(campaign), "COST_CEILING", "the monetary ceiling still stops the mission");
});

test("M5. SAIHANDOFF-12 §10: a live one-shot mission owns its workspace", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "t686-mission-policy-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);

  await enqueue(h, queuedRecord("director-oneshot-mp5a"));
  await h.service.admitDirectorOneshots({ immediateRecordId: "director-oneshot-mp5a" });
  const firstCampaignId = (await recordOf(h, "director-oneshot-mp5a")).campaignId!;
  assert.equal(h.store.load(firstCampaignId)!.state, "RUNNING");

  // While the mission is live it owns the workspace: a same-session request
  // coalesces into it instead of starting a competing campaign.
  await enqueue(h, queuedRecord("director-oneshot-mp5b"));
  await h.service.admitDirectorOneshots({ immediateRecordId: "director-oneshot-mp5b" });
  const second = await recordOf(h, "director-oneshot-mp5b");
  assert.equal(second.state, "ADMITTED");
  assert.equal(second.campaignId, firstCampaignId, "the live mission coalesces the concurrent request");
  assert.equal(second.verification!.sourceMode, "LATEST", "the coalesced request follows the live mission's source");
});

test("M6. SAIHANDOFF-12 §10: a converged one-shot mission releases workspace ownership", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "t686-mission-policy-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir);

  // A converged standalone mission has released its workspace ownership: the
  // next request starts its own mission on the current source instead of
  // attaching to a finished one-shot campaign that would watch forever.
  await seedConvergedStandalone(h, "ap-mp6-converged", "director-oneshot-mp6a");
  await enqueue(h, queuedRecord("director-oneshot-mp6b"));
  await h.service.admitDirectorOneshots({ immediateRecordId: "director-oneshot-mp6b" });
  const fresh = await recordOf(h, "director-oneshot-mp6b");
  assert.equal(fresh.state, "ADMITTED");
  assert.notEqual(fresh.campaignId, "ap-mp6-converged", "a finished one-shot mission does not absorb new requests");
  const freshCampaign = h.store.load(fresh.campaignId!)!;
  assert.equal(freshCampaign.directorOneshotId, fresh.id);
  assert.equal(freshCampaign.mode, "UNTIL_CLEAN");
  assert.equal(freshCampaign.maxIterations, null);

  // Contrast: a converged genuine WATCHING mission (no one-shot binding) still
  // owns the workspace, so the exclusion is what releases the finished mission.
  const watchingDir = mkdtempSync(join(tmpdir(), "t686-mission-policy-"));
  t.after(() => rmSync(watchingDir, { recursive: true, force: true }));
  const watchingHarness = makeHarness(watchingDir);
  await seedConvergedStandalone(watchingHarness, "ap-mp6-watching", "director-oneshot-mp6c", { oneshot: false });
  await enqueue(watchingHarness, queuedRecord("director-oneshot-mp6d"));
  await watchingHarness.service.admitDirectorOneshots({ immediateRecordId: "director-oneshot-mp6d" });
  const watching = await watchingHarness.service.listDirectorOneshots()
    .then((records) => records.find((entry) => entry.id === "director-oneshot-mp6d")!);
  assert.equal(watching.campaignId, "ap-mp6-watching", "a converged watching mission still owns the workspace");
  assert.equal(watching.state, "ADMITTED");
});
