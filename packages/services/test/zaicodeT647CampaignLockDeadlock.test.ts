import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { DeadlineExceededError, withDeadline } from "../src/zaicode/asyncDeadline.js";

// T-647 / SAIHANDOFF-33 §3,§7: step() runs inside the store's per-campaign
// queue and used to await the PUBLIC retryRejectedAudit(), which re-acquires
// the SAME non-reentrant lock. A campaign with one BLOCKED/AUDIT_INCOMPLETE
// project therefore wedged itself and a WAITING_EXECUTOR sibling was never
// observed. This fixture uses the REAL store and the REAL service: no fake
// withCampaign, so the nesting is the production one.

const AT = "2026-11-26T00:00:00.000Z";
const WAITING_WORKSPACE = "wk-a";
const BLOCKED_WORKSPACE = "wk-b";

interface Harness {
  service: ZaicodeAuditAutopilotService;
  store: ReturnType<typeof createZaicodeAuditAutopilotStore>;
  root: string;
  autopilotId: string;
  observedLayers: string[];
  retries: string[];
}

function seedProject(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
): ZaicodeAuditAutopilotProject {
  const project = campaign.projects.find((entry) => entry.workspaceKey === workspaceKey);
  assert.ok(project, `fixture project ${workspaceKey} exists`);
  return project;
}

function createHarness(
  options: { retryDelayMs?: number; retryTimeoutMs?: number } = {},
): Harness {
  const root = mkdtempSync(join(tmpdir(), "zcode-t647-"));
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => root });
  const observedLayers: string[] = [];
  const retries: string[] = [];
  let auditStatus = "blocked";

  const deps = {
    store,
    audit: {
      settle: async () => undefined,
      sourceIdentityOf: async () => "src-1",
      getCampaign: async (campaignId: string) => ({
        campaignId,
        status: auditStatus,
        runId: "run-b",
        waves: auditStatus === "blocked" ? [{ waveId: "core", rejectReason: "fixture rejection" }] : [],
      }),
      retry: async (campaignId: string) => {
        retries.push(campaignId);
        if (options.retryDelayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs));
        }
        auditStatus = "running";
        return { status: "running" };
      },
      readReport: async () => null,
      work: async () => undefined,
      generate: async () => null,
      cancel: async () => null,
    },
    jobs: { get: async () => null },
    readGrant: async () => ({ granted: false, detail: "fixture has no grant" }),
    readLayer: async (_path: string, layerRel: string, sourceIdentity: string, at: string) => {
      observedLayers.push(layerRel);
      return { phase: "working" as const, sourceIdentity, detail: "executor owns the layer", at };
    },
    now: () => new Date(AT),
    retryTimeoutMs: options.retryTimeoutMs ?? 60_000,
    logger: undefined,
  } as unknown as ZaicodeAuditAutopilotDeps;

  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "auto-lock",
    operatorActionId: "operator-start",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: WAITING_WORKSPACE, workspacePath: "/repo-a", projectName: "ProjectA" },
      { workspaceKey: BLOCKED_WORKSPACE, workspacePath: "/repo-b", projectName: "ProjectB" },
    ],
    now: AT,
  });

  const waiting = seedProject(campaign, WAITING_WORKSPACE);
  waiting.state = "WAITING_EXECUTOR";
  waiting.iteration = 1;
  waiting.executorWait = {
    iteration: 1,
    layerRel: "SAIHANDOFF-executor.md",
    layerSha256: "0".repeat(64),
    workRef: "T-1",
    auditedSourceIdentity: "src-0",
    since: AT,
    lastCheckAt: AT,
    checks: 0,
    unanswered: 0,
  };

  const blocked = seedProject(campaign, BLOCKED_WORKSPACE);
  blocked.state = "BLOCKED";
  blocked.iteration = 1;
  blocked.campaignId = "audit-b";
  blocked.runId = "run-b";
  blocked.sourceIdentity = "src-0";
  blocked.stop = { by: "blocked", code: "AUDIT_INCOMPLETE", reason: "fixture rejection", at: AT };
  blocked.iterations = [
    {
      iteration: 1,
      campaignId: "audit-b",
      runId: "run-b",
      sourceIdentity: "src-0",
      completedSourceIdentity: "src-0",
      startedAt: AT,
      completedAt: AT,
      waveArtifacts: {},
      combinedSha256: null,
      findingIds: [],
      remediationJobIds: [],
      remediationApplied: false,
      outcome: "failed",
      outcomeCode: "AUDIT_INCOMPLETE",
      failure: "rejected",
    },
  ];
  store.save(campaign);

  return {
    service: new ZaicodeAuditAutopilotService(deps),
    store,
    root,
    autopilotId: campaign.autopilotId,
    observedLayers,
    retries,
  };
}

test("T647: step reaches rejected-audit recovery without re-entering the campaign lock", async (t) => {
  const h = createHarness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));

  let result: Awaited<ReturnType<ZaicodeAuditAutopilotService["step"]>>;
  try {
    result = await withDeadline(h.service.step(h.autopilotId), 2_000, "fixture step");
  } catch (error) {
    assert.ok(
      !(error instanceof DeadlineExceededError),
      "step must settle: the recovery path may not queue behind the lock it already holds",
    );
    throw error;
  }

  // 1. The rejected-project recovery path was reached and actually retried.
  assert.deepEqual(h.retries, ["audit-b"], "the blocked project's audit was retried exactly once");
  // 2. No deadlock: reaching here is the proof.
  // 3. The WAITING_EXECUTOR sibling received its observation.
  assert.deepEqual(h.observedLayers, ["SAIHANDOFF-executor.md"], "the sibling layer was observed");
  // 4. The blocked project was recovered rather than left behind.
  const afterStep = h.store.load(h.autopilotId);
  assert.ok(afterStep, "campaign remains readable");
  const blockedAfter = afterStep.projects.find((entry) => entry.workspaceKey === BLOCKED_WORKSPACE)!;
  assert.equal(blockedAfter.state, "RUNNING", "the recovered project was re-opened");
  assert.equal(blockedAfter.stop, null, "the recovered project's stop was cleared");
  assert.deepEqual(result?.actions?.some((action) => /ProjectB/.test(action)), true);

  // 5./6. The campaign is still mutable and the next step executes.
  const paused = await withDeadline(h.service.pause(h.autopilotId), 2_000, "fixture pause");
  assert.equal(paused?.state, "PAUSED", "pause can still take the campaign lock");
  const resumed = await withDeadline(h.service.resume(h.autopilotId), 2_000, "fixture resume");
  assert.equal(resumed?.state, "RUNNING", "resume can still take the campaign lock");
  const second = await withDeadline(h.service.step(h.autopilotId), 2_000, "fixture second step");
  assert.ok(second, "a second step on the same campaign settles");

  // 7. Stop remains functional after the recovered tick.
  const stopped = await withDeadline(h.service.stop(h.autopilotId, "fixture stop"), 2_000, "fixture stop");
  assert.equal(stopped?.state, "STOPPED", "stop can still take the campaign lock");
});

test("T647: a retry whose caller stopped waiting is not launched a second time", async (t) => {
  const h = createHarness({ retryDelayMs: 300, retryTimeoutMs: 10 });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));

  const first = await withDeadline(
    h.service.retryRejectedAudit(h.autopilotId, BLOCKED_WORKSPACE),
    1_000,
    "fixture first retry",
  );
  assert.equal(first.recovered, false);
  assert.match(first.reason, /did not answer/);
  assert.match(first.reason, /settlement will be reconciled/, "the refusal names the unresolved operation");

  // The caller's deadline ended only its WAIT. A second caller observes the
  // same in-flight operation instead of putting a second mutation on the audit.
  const second = await withDeadline(
    h.service.retryRejectedAudit(h.autopilotId, BLOCKED_WORKSPACE),
    1_000,
    "fixture second retry",
  );
  assert.equal(second.recovered, false);
  assert.equal(h.retries.length, 1, "exactly one audit.retry was dispatched");
});

test("T647: a late audit retry is reconciled without a second mutating dispatch", async (t) => {
  const h = createHarness({ retryDelayMs: 40, retryTimeoutMs: 10 });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));

  const first = await withDeadline(
    h.service.retryRejectedAudit(h.autopilotId, BLOCKED_WORKSPACE),
    1_000,
    "fixture late retry",
  );
  assert.equal(first.recovered, false);

  // The operation settles after its caller gave up; the audit's own durable
  // status is the reconciliation evidence.
  await new Promise((resolve) => setTimeout(resolve, 80));
  const reconciled = await withDeadline(
    h.service.retryRejectedAudit(h.autopilotId, BLOCKED_WORKSPACE),
    1_000,
    "fixture reconciled retry",
  );
  assert.equal(reconciled.recovered, true, "the late success re-opened the project");
  assert.match(reconciled.reason, /already running/);
  assert.equal(h.retries.length, 1, "no second retry was dispatched after the late success");
  const project = h.store.load(h.autopilotId)?.projects.find(
    (entry) => entry.workspaceKey === BLOCKED_WORKSPACE,
  );
  assert.equal(project?.state, "RUNNING");
});

test("T647: concurrent steps join one in-flight pass instead of queueing", async (t) => {
  const h = createHarness({ retryDelayMs: 300, retryTimeoutMs: 10 });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));

  const first = h.service.step(h.autopilotId);
  const second = h.service.step(h.autopilotId);
  assert.equal(first, second, "the second caller joins the running pass");
  await withDeadline(first, 2_000, "fixture coalesced step");
  assert.equal(h.retries.length, 1, "one retry for one in-flight pass");
  assert.deepEqual(h.observedLayers, ["SAIHANDOFF-executor.md"], "the sibling was still observed");
});
