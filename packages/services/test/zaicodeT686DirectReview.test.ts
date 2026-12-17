import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotRecordDirectReviewCleanPass,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import { buildCleanConclusion, directorVerificationCycleKey } from "../src/zaicode/zaicodeDirectorConclusion.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { createDirectorMissionPolicy } from "../src/zaicode/zaicodeDirectorMission.js";
import { loadDirectorHandoffArtifact } from "../src/zaicode/zaicodeDirectorHandoff.js";
import { readDirectorMissionGrant } from "../src/zaicode/zaicodeDirectorMissionGrant.js";

const NOW = "2026-12-03T10:00:00.000Z";
const PROJECT = "Repo";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT };
const AUTOPILOT_ID = "ap-direct-review";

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

function directReviewReport(reviewId: string, valid: boolean, ticket = "CORE-1"): string {
  const lines = [
    `# DIRECT REVIEW`,
    ``,
    `- Project: ${PROJECT} (/repo)`,
    `- Run id: ${reviewId}`,
    `- Focused scope: the add() operator`,
    ``,
    `## ${ticket}`,
    `- EVIDENCE: calc.js:1 ${ticket === "CORE-1" ? "add() returns a - b" : "divide() lacks a zero guard"}`,
    `- DEFECT: ${ticket === "CORE-1" ? "add() subtracts" : "divide(1, 0) returns Infinity"}`,
    `- REPAIR: ${ticket === "CORE-1" ? "return a + b" : "throw RangeError when b === 0"}`,
    `- VERIFY: run the regression`,
    ``,
    `CORE_DONE_WHEN: the operator is verified fixed.`,
  ];
  if (valid) lines.push(`STATUS: AUDIT_CORE: COMPLETE`);
  return lines.join("\n");
}

function cleanDirectReviewReport(reviewId: string): string {
  return [
    `# DIRECT REVIEW`,
    ``,
    `- Project: ${PROJECT} (/repo)`,
    `- Run id: ${reviewId}`,
    `- Focused scope: the add() operator`,
    ``,
    `NO VERIFIED CORE DEFECTS.`,
    ``,
    `CORE_DONE_WHEN: the operator is verified fixed.`,
    `STATUS: AUDIT_CORE: COMPLETE`,
  ].join("\n");
}

function makeHarness(rootDir: string, options: {
  jobStatus: () => string;
  report: string | null | ((reviewId: string, index: number) => string | null);
  sources?: string[];
  observedSource?: () => string;
  decisions?: string[];
  cancelJob?: (jobId: string) => void;
  loseAdmissionResponse?: boolean;
  /** T-784: a workspace with no SAIPEN repair grant (STATE DONE/none). */
  grant?: boolean;
  /** SAIHANDOFF XXIX §4: a project with no bound executor; the Host create route is installed. */
  createExecutor?: boolean;
  /** T43: the real grant reader, a moving clock and the Host's activity answer. */
  readGrant?: ZaicodeAuditAutopilotDeps["readGrant"];
  now?: () => string;
  executorActive?: () => boolean;
}) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => rootDir });
  const generatedAudits: string[] = [];
  const directReviews: Array<{ reviewId: string; scope: string; directive: string | null; modelId: string }> = [];
  const deliveredMessages: string[] = [];
  const deliveredInputs: string[] = [];
  let reviewCounter = 0;
  const service = new ZaicodeAuditAutopilotService({
    store,
    now: () => new Date(options.now?.() ?? NOW),
    audit: {
      async settle() {},
      async generate(project) {
        generatedAudits.push(project.workspaceKey);
        return {
          campaignId: `ac-${generatedAudits.length}`,
          runId: `run-${generatedAudits.length}`,
          status: "running",
          postAuditPolicy: "REPORTS_ONLY",
          sourceIdentity: "sha256:rev-1",
          waves: [],
        } as never;
      },
      async work(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async getCampaign(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async cancel(campaignId) { return { campaignId, status: "cancelled", waves: [] } as never; },
      async retry(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async fixWithSaipen(campaignId) { return { campaignId, status: "running", waves: [] } as never; },
      async readReport() { return null; },
      async sourceIdentityOf() { return options.observedSource?.() ?? "sha256:rev-1"; },
      async dispatchDirectReview(input) {
        reviewCounter += 1;
        directReviews.push(input);
        if (options.loseAdmissionResponse && reviewCounter === 1) throw new Error("queue ACK lost");
        return { reviewId: input.reviewId, jobId: `job-direct-${reviewCounter}` };
      },
      async readDirectReviewReport(reviewId) {
        if (options.report === null) return null;
        const index = directReviews.findIndex((entry) => entry.reviewId === reviewId);
        if (typeof options.report === "function") return options.report(reviewId, index);
        return options.report === "clean"
          ? cleanDirectReviewReport(reviewId)
          : directReviewReport(reviewId, options.report === "valid");
      },
      async readDirectReviewRecord(reviewId) {
        const index = directReviews.findIndex((entry) => entry.reviewId === reviewId);
        if (index < 0) return null;
        return {
          reviewId,
          jobId: `job-direct-${index + 1}`,
          autopilotId: AUTOPILOT_ID,
          scope: directReviews[index]!.scope,
          sourceIdentity: options.sources?.[index] ?? "sha256:rev-1",
        };
      },
    },
    jobs: {
      async get(_jobId: string) { return { status: options.jobStatus(), filesRead: ["calc.js"] }; },
      async cancel(jobId) { options.cancelJob?.(jobId); return { status: "cancelled" }; },
    },
    ...(options.executorActive
      ? {
          readDirectorExecutorActivity: async (_path: string, sessionId: string | null) => ({
            active: options.executorActive!(), sessionId, turnId: null,
          }) as never,
        }
      : {}),
    readGrant: options.readGrant ?? (async () => options.grant === false
      ? { granted: false, detail: "no repair", grant: null }
      : {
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
    ...(options.createExecutor
      ? {
          resolveDirectorSession: async () => ({
            status: "CREATE_ELIGIBLE" as const,
            reason: "no admissible working session in this workspace",
            workspaceIdentity: "wk",
          }),
          createDirectorExecutorSession: async () => ({
            created: true as const,
            sessionId: "sess-created",
            resolutionSource: "created_executor_session" as const,
          }),
        }
      : {}),
    postDirectorSessionMessage: async (message) => {
      deliveredMessages.push((message as { text?: string }).text ?? "");
      deliveredInputs.push(message.inputId);
      return {
        queued: true,
        admissionState: "ADMITTED" as const,
        pendingInputId: message.inputId,
        authoritativeCommandId: `cmd-${message.inputId}`,
      };
    },
    // The frozen clock never advances the consult cooldown, so the supervisor
    // would re-propose forever. The test owns the decision sequence; after the
    // last scripted proposal the supervisor waits on the executor.
    generateDirectorText: (() => {
      let consultCount = 0;
      const decisions = options.decisions ?? [
        JSON.stringify({
          action: "REQUEST_FOCUSED_VERIFICATION",
          rationale: "verify the add operator repair",
          evidenceRefs: ["executor reported multiply implemented"],
          verificationScope: "the add() operator in calc.js",
        }),
      ];
      return async () => {
        consultCount += 1;
        const decision = decisions[consultCount - 1];
        return decision
          ? { text: decision }
          : { text: JSON.stringify({ action: "OBSERVE_EXECUTOR", rationale: "wait for the executor", evidenceRefs: [] }) };
      };
    })(),
  });
  return { store, service, generatedAudits, directReviews, deliveredMessages, deliveredInputs };
}

function runningCampaign(): { campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject } {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: AUTOPILOT_ID,
    operatorActionId: "op-direct-review",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE],
    now: NOW,
  });
  const project = campaign.projects[0]!;
  project.state = "RUNNING";
  project.lastExecutorSessionId = "sess-exec";
  project.bindingReconciliationStatus = {
    status: "BOUND_ACTIVE", sessionId: "sess-exec", previousSessionId: null,
    reason: "bound in test", at: NOW,
  };
  return { campaign, project };
}

test("D1. SAIHANDOFF-14 §4: REQUEST_FOCUSED_VERIFICATION dispatches ONE direct review and opens no A3 campaign", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d1-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "running", report: null });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  // First tick queues the supervisory consult; second applies the decision.
  await h.service.step(AUTOPILOT_ID);
  const step2 = await h.service.step(AUTOPILOT_ID);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const project = stored.projects[0]!;
  assert.ok(project.directorDirectReview, "the direct review is durably in flight");
  assert.equal(project.directorDirectReview!.jobId, "job-direct-1");
  assert.equal(h.directReviews.length, 1, "exactly one investigation dispatched");
  assert.match(h.directReviews[0]!.scope, /add\(\) operator/);
  assert.equal(h.directReviews[0]!.modelId, "provider/stub-supervisor");
  assert.equal(h.generatedAudits.length, 0, "no A3 campaign was generated");
  assert.ok(step2?.actions.some((action) => action.includes("DIRECT REVIEW")));
  const step3 = await h.service.step(AUTOPILOT_ID);
  assert.ok(step3?.actions.some((action) => action.includes("waiting for the DIRECT REVIEW")));
  assert.equal(h.generatedAudits.length, 0, "still no A3 campaign while the review runs");
});

test("T-784: a read-only REQUEST_FOCUSED_VERIFICATION dispatches without a repair grant", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t784-readonly-grant-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, {
    jobStatus: () => "running",
    report: null,
    grant: false,
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  // First tick queues the supervisory consult; second applies the decision.
  await h.service.step(AUTOPILOT_ID);
  const step2 = await h.service.step(AUTOPILOT_ID);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const project = stored.projects[0]!;
  assert.ok(
    project.directorDirectReview,
    "a read-only direct review must not wait for a repair grant",
  );
  assert.equal(h.directReviews.length, 1, "the focused review was dispatched");
  assert.equal(project.directorLifecycle?.stage, "FOCUSED_REVIEW");
  assert.ok(step2?.actions.some((action) => action.includes("DIRECT REVIEW")));
});

test("T-784: a clean read-only DIRECT REVIEW settles without a repair grant", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t784-readonly-settle-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: "clean",
    grant: false,
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  // consult -> dispatch -> settle the completed clean review.
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);

  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const project = stored.projects[0]!;
  assert.equal(
    project.consecutiveClean,
    1,
    "a clean read-only review is verification evidence without a repair grant",
  );
  assert.notEqual(
    project.lastDirectReviewOutcome?.detail,
    "the DIRECT REVIEW could not verify current mission authority",
  );
});

test("D9. SAIHANDOFF XXIX §4: a Direct Review bootstraps a project with no executor through the authorized create route", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d9-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "completed", report: "valid", createExecutor: true });
  // Bootstrap baseline: no operator task, no active executor, no handback.
  const { campaign } = runningCampaign();
  const bootstrapProject = campaign.projects[0]!;
  delete (bootstrapProject as Partial<ZaicodeAuditAutopilotProject>).lastExecutorSessionId;
  delete (bootstrapProject as Partial<ZaicodeAuditAutopilotProject>).bindingReconciliationStatus;
  h.store.save(campaign);

  for (let i = 0; i < 4; i += 1) await h.service.step(AUTOPILOT_ID);

  const saved = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(saved.lastExecutorSessionId, "sess-created",
    "the verified defect created the authorized executor session instead of parking the review");
  assert.ok(saved.latestHandoffId, "the first corrective handoff was persisted");
  assert.equal(h.deliveredMessages.length >= 1, true,
    "the corrective handoff reached the Host-created executor session");
  assert.ok(h.deliveredMessages.some((message) => message.includes("CORE-1")),
    "the handoff carries the review's genuine defect");
});

test("T-768: two unproductive clean direct reviews on the same source park the project instead of looping", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-t768-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  // A clean report with NO VERIFIED_REQUIREMENT lines: verified nothing, but
  // the objective has a requirement, so it never counts as a clean pass.
  const focused = JSON.stringify({
    action: "REQUEST_FOCUSED_VERIFICATION",
    rationale: "Re-run the same focused review",
    verificationScope: "calc.js",
  });
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: "clean",
    decisions: Array(5).fill(focused),
  });
  const { campaign, project } = runningCampaign();
  project.currentGoalSummary = "Restore addition";
  h.store.save(campaign);

  for (let i = 0; i < 8; i += 1) await h.service.step(AUTOPILOT_ID);

  const saved = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(saved.state, "BLOCKED", "the unproductive loop is parked instead of spending the unlimited budget");
  assert.equal(saved.stop?.code, "AUDIT_INCOMPLETE");
  assert.equal(saved.incompleteDirectReviews, 2);
  assert.equal(saved.directorLifecycle?.stage, "BLOCKED");
  assert.equal(h.directReviews.length, 2, "no third identical review is dispatched");
});

test("D2. SAIHANDOFF-14 §4: a completed review with a valid report admits its findings and delivers the corrective handoff", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d2-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "completed", report: "valid" });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  const step3 = await h.service.step(AUTOPILOT_ID);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const project = stored.projects[0]!;
  assert.equal(project.directorDirectReview, null, "the review is settled");
  assert.ok(
    project.findings.some((finding) => finding.waveId === "direct" && finding.ticket === "CORE-1" && !finding.resolved),
    "the review's ticket entered the ledger under the direct namespace",
  );
  assert.equal(h.generatedAudits.length, 0, "the whole path ran without an A3 campaign");
  assert.ok(h.deliveredMessages.length >= 1, "the corrective handoff reached the executor session");
  assert.ok(h.deliveredMessages.some((message) => message.includes("CORE-1")), "the handoff carries the review's ticket");
  assert.ok(h.deliveredMessages[0]!.includes("sha256:rev-1"), "the handoff carries the actual reviewed source");
  // The settle may run in the consult-drain's detached follow-up step, so the
  // durable store -- not one step's action list -- is the assertion surface.
  void step3;
});

test("D3. SAIHANDOFF-14 §4: a refused report frees the supervisory loop without inventing findings", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d3-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "completed", report: "invalid" });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  const step3 = await h.service.step(AUTOPILOT_ID);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const project = stored.projects[0]!;
  assert.equal(project.directorDirectReview, null, "the review is settled");
  assert.equal(project.findings.length, 0, "an invalid report admits nothing");
  assert.equal(h.deliveredMessages.length, 0, "nothing is delivered from a refused report");
  assert.equal(h.directReviews.length, 1, "no second investigation was dispatched");
  void step3;
});

test("D4. SAIHANDOFF-14 §4: a failed review job settles truthfully and frees the decision", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d4-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "failed", report: null });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  const step3 = await h.service.step(AUTOPILOT_ID);
  const stored = (await h.service.load(AUTOPILOT_ID))!;
  const project = stored.projects[0]!;
  assert.equal(project.directorDirectReview, null, "the failed review is cleared");
  assert.equal(project.findings.length, 0);
  assert.equal(h.deliveredMessages.length, 0, "a failed review delivers nothing");
  void step3;
});

test("D5. SAIHANDOFF-14 §14: two clean DIRECT REVIEWs on the same source converge with no A3 campaign", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d5-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const focused = JSON.stringify({
    action: "REQUEST_FOCUSED_VERIFICATION",
    rationale: "verify the operator repair",
    evidenceRefs: ["executor reported the repair"],
    verificationScope: "the add() operator in calc.js",
  });
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: "clean",
    decisions: [focused, focused],
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);

  // Round 1: consult -> dispatch -> settle one clean pass.
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  let stored = (await h.service.load(AUTOPILOT_ID))!;
  let project = stored.projects[0]!;
  assert.equal(project.consecutiveClean, 1, "the first clean direct review counts as verification evidence");
  assert.equal(project.state, "RUNNING");

  // Round 2: consult -> dispatch -> settle the second clean pass -> CONVERGED.
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  stored = (await h.service.load(AUTOPILOT_ID))!;
  project = stored.projects[0]!;
  assert.equal(project.consecutiveClean, 2);
  assert.equal(project.state, "CLEAN_VERIFIED", "§14: objective verification establishes completion");
  assert.equal(project.directorConclusionStatus, "CLEAN_VERIFIED");
  assert.ok(stored.directorEvents?.some((event) => event.conclusionStatus === "CLEAN_VERIFIED"));
  assert.equal(project.stop?.code, "CONVERGED");
  assert.equal(project.directReviewPasses?.length, 2);
  assert.equal(h.generatedAudits.length, 0, "§14.16: no full A3 campaign was required");
  assert.equal(h.deliveredMessages.length, 0, "clean reviews deliver no corrective handoff");
});

test("D6. A later Direct Review keeps an omitted finding open and treats a reused ticket number as local", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-d6-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const focused = JSON.stringify({
    action: "REQUEST_FOCUSED_VERIFICATION",
    rationale: "verify the operators",
    evidenceRefs: ["executor reported the repair"],
    verificationScope: "the add() and divide() operators in calc.js",
  });
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: (reviewId, index) => index === 0
      ? directReviewReport(reviewId, true, "CORE-1")
      : directReviewReport(reviewId, true, "CORE-2").replace("## CORE-2", "## CORE-1"),
    sources: ["sha256:rev-1", "sha256:rev-2"],
    observedSource: () => observedSource,
    decisions: [focused, focused],
  });
  const { campaign } = runningCampaign();
  let observedSource = "sha256:rev-1";
  h.store.save(campaign);

  // Round 1 files CORE-1 on rev-1 and delivers the consolidated handoff.
  for (let i = 0; i < 3; i += 1) await h.service.step(AUTOPILOT_ID);
  let stored = (await h.service.load(AUTOPILOT_ID))!;
  let project = stored.projects[0]!;
  const first = project.findings.find((f) => f.ticket === "CORE-1" && !f.resolved);
  assert.ok(first);
  assert.equal(h.deliveredMessages.length, 1);
  assert.ok(h.deliveredMessages[0]!.includes("CORE-1"));

  // Round 2 reports the residual defect under the same local ticket number.
  observedSource = "sha256:rev-2";
  assert.ok((await h.service.step(AUTOPILOT_ID))?.actions.some((action) => action.includes("corrective turn")));
  await h.service.admitDirectorLifecycle(AUTOPILOT_ID, {
    kind: "EXECUTOR_HAND_BACK",
    eventId: "handback-1",
    at: NOW,
    sourceIdentity: observedSource,
    workspaceKey: WORKSPACE.workspaceKey,
    executorSessionId: "sess-exec",
    evidence: [`executorInput ${h.deliveredInputs[0]}`],
    outcome: "completed",
  });
  const actions: string[] = [];
  for (let i = 0; i < 8 && h.deliveredMessages.length < 2; i += 1) {
    actions.push(...((await h.service.step(AUTOPILOT_ID))?.actions ?? []));
  }
  stored = (await h.service.load(AUTOPILOT_ID))!;
  project = stored.projects[0]!;
  assert.equal(project.findings.find((f) => f.id === first.id)?.resolved, false);
  assert.equal(project.findings.filter((f) => f.ticket === "CORE-1" && !f.resolved).length, 2, actions.join("\n"));
  assert.equal(project.consecutiveClean, 0, "a finding round resets the clean streak");
  assert.equal(h.deliveredMessages.length, 2);
  assert.match(h.deliveredMessages[1]!, /return a \+ b/);
  assert.match(h.deliveredMessages[1]!, /throw RangeError/);
});

test("D7. SAIHANDOFF-14 §9/§11: clean direct review passes are canonical convergence evidence, fenced by the review cycle", () => {
  const { campaign, project } = runningCampaign();
  project.findings = [];
  project.sourceIdentity = "sha256:rev-1";
  const pass = (runId: string) => ({
    runId, sourceIdentity: "sha256:rev-1", baseIndex: project.convergenceBaseIndex ?? 0, at: NOW,
    cycleKey: directorVerificationCycleKey(campaign, project), scope: "the add() operator in calc.js",
  });
  project.directReviewPasses = [
    pass("direct-a"),
    pass("direct-b"),
  ];
  const record = buildCleanConclusion(campaign, project, NOW);
  assert.ok(record, "two clean direct passes on the current source certify canonical convergence");

  // A reopened review fences the previous cycle's direct passes exactly like
  // its iterations: the certified conclusion must be re-established fresh.
  project.reviewCycle = 1;
  assert.equal(buildCleanConclusion(campaign, project, NOW), null, "the fenced passes count for nothing");
  project.directReviewPasses.push(pass("direct-c"));
  assert.equal(buildCleanConclusion(campaign, project, NOW), null, "one current-cycle pass is not enough");
  project.directReviewPasses.push(pass("direct-d"));
  assert.ok(buildCleanConclusion(campaign, project, NOW), "two current-cycle direct passes certify again");
});

test("D8. SAIHANDOFF-14 §9: a recorded direct clean pass is idempotent; an untrustworthy source records nothing", () => {
  const { campaign, project } = runningCampaign();
  project.findings = [];
  const first = zaicodeAuditAutopilotRecordDirectReviewCleanPass(campaign, {
    workspaceKey: project.workspaceKey, runId: "direct-a", sourceIdentity: "sha256:rev-1", at: NOW,
  });
  assert.equal(first.code, "DIRECT_REVIEW_CLEAN");
  assert.equal(first.dispatchNext, true);
  const replay = zaicodeAuditAutopilotRecordDirectReviewCleanPass(campaign, {
    workspaceKey: project.workspaceKey, runId: "direct-a", sourceIdentity: "sha256:rev-1", at: NOW,
  });
  assert.equal(replay.code, "ALREADY_RECORDED");
  assert.equal(replay.recorded, false);
  assert.equal(project.directReviewPasses?.length, 1, "the replay appended nothing");
  const drifted = zaicodeAuditAutopilotRecordDirectReviewCleanPass(campaign, {
    workspaceKey: project.workspaceKey, runId: "direct-b", sourceIdentity: "unknown", at: NOW,
  });
  assert.equal(drifted.code, "SOURCE_DRIFT");
  assert.equal(project.directReviewPasses?.length, 1, "an untrustworthy source records no pass");
  const second = zaicodeAuditAutopilotRecordDirectReviewCleanPass(campaign, {
    workspaceKey: project.workspaceKey, runId: "direct-c", sourceIdentity: "sha256:rev-1", at: NOW,
  });
  assert.equal(second.code, "DIRECT_REVIEW_CLEAN");
  assert.equal(project.state, "RUNNING", "only the canonical conclusion can certify a Direct Review");
});

test("a source changed during investigation cannot deliver a corrective handoff", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-drift-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let observedSource = "sha256:rev-1";
  let status = "running";
  const h = makeHarness(rootDir, { jobStatus: () => status, report: "valid", observedSource: () => observedSource });
  h.store.save(runningCampaign().campaign);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  assert.equal(h.directReviews.length, 1);

  observedSource = "sha256:rev-2";
  status = "completed";
  await h.service.step(AUTOPILOT_ID);

  const project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(project.findings.length, 0);
  assert.equal(h.deliveredMessages.length, 0);
  assert.match(project.lastDirectReviewOutcome!.detail, /could not verify its recorded source/);
});

test("an admitted Direct Review recovers a lost response from its durable job record", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-lost-response-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "completed", report: "valid", loseAdmissionResponse: true });
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  for (let i = 0; i < 3; i += 1) await h.service.step(AUTOPILOT_ID);
  assert.equal(h.directReviews.length, 1);
  assert.equal(h.generatedAudits.length, 0);
  assert.equal(h.deliveredMessages.length, 1);
});

test("Stop cancels the bound Direct Review job and fences its terminal report", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-stop-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const cancelled: string[] = [];
  let status = "running";
  const h = makeHarness(rootDir, { jobStatus: () => status, report: "valid", cancelJob: (id) => cancelled.push(id) });
  h.store.save(runningCampaign().campaign);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  await h.service.stop(AUTOPILOT_ID);
  status = "completed";
  await h.service.step(AUTOPILOT_ID);
  assert.deepEqual(cancelled, ["job-direct-1"]);
  assert.equal(h.deliveredMessages.length, 0);
  assert.equal((await h.service.load(AUTOPILOT_ID))?.state, "STOPPED");
});

test("a specialist decision dispatches its authorized distinct model in the private review lane", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-specialist-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const specialist = JSON.stringify({ action: "REQUEST_SPECIALIST_AUDIT", rationale: "verify numeric boundaries",
    verificationScope: "the division guard in calc.js" });
  const h = makeHarness(rootDir, { jobStatus: () => "running", report: null, decisions: [specialist] });
  const { campaign } = runningCampaign();
  campaign.directorConfig!.modelPolicy.specialists = { [WORKSPACE.workspaceKey]: { modelId: "provider/numerical-specialist", expertise: "numeric boundary tests" } };
  h.store.save(campaign);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  assert.equal(h.directReviews[0]?.modelId, "provider/numerical-specialist");
  assert.match(h.directReviews[0]?.directive ?? "", /numeric boundary tests/);
  assert.equal((await h.service.load(AUTOPILOT_ID))?.projects[0]?.lastSupervisoryDecision?.modelIdentity, "provider/stub-supervisor");
  assert.equal(h.generatedAudits.length, 0);
});

test("a missing-evidence decision targets the requested scope without opening A3", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-missing-proof-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const inspect = JSON.stringify({ action: "REQUEST_MISSING_EVIDENCE", rationale: "missing proof of the zero guard",
    verificationScope: "the stored division regression result" });
  const h = makeHarness(rootDir, { jobStatus: () => "running", report: null, decisions: [inspect] });
  h.store.save(runningCampaign().campaign);
  await h.service.step(AUTOPILOT_ID);
  await h.service.step(AUTOPILOT_ID);
  assert.equal(h.directReviews[0]?.scope, "the stored division regression result");
  assert.equal(h.directReviews[0]?.modelId, "provider/stub-supervisor");
  assert.equal(h.generatedAudits.length, 0);
});

test("narrow clean reports do not certify a broader objective or resolve an unexamined finding", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-scope-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const focused = JSON.stringify({ action: "REQUEST_FOCUSED_VERIFICATION", rationale: "verify add", verificationScope: "add only" });
  const h = makeHarness(rootDir, { jobStatus: () => "completed", report: "clean", decisions: [focused, focused] });
  const { campaign, project } = runningCampaign();
  project.currentGoalSummary = "Verify the addition and division operators";
  project.findings.push({ id: "divide", waveId: "direct", ticket: "CORE-2 Divide guard", firstIteration: 0,
    lastIteration: 0, attempts: 0, resolution: null, resolved: false });
  h.store.save(campaign);

  for (let i = 0; i < 6; i += 1) await h.service.step(AUTOPILOT_ID);

  const saved = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(h.directReviews.length, 2);
  assert.equal(saved.directReviewPasses?.length, 0);
  assert.equal(saved.directorConclusionStatus ?? null, null);
  assert.equal(saved.findings[0]!.resolved, false);
});

test("a source-bound explicit disposition can close a prior finding and implementation still requires trusted receipts", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-direct-trust-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const focused = JSON.stringify({ action: "REQUEST_FOCUSED_VERIFICATION", rationale: "Verify the corrected calculation", verificationScope: "calc.js" });
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: (reviewId) => cleanDirectReviewReport(reviewId).replace("STATUS: AUDIT_CORE: COMPLETE", [
      "PRIOR_FINDING prior CONFIRMED_FIXED: calc.js:1 add(a, b) now returns a + b.",
      "VERIFIED_REQUIREMENT 1: calc.js:1 returns the sum of both inputs.",
      "STATUS: AUDIT_CORE: COMPLETE",
    ].join("\n")),
    decisions: [focused, focused],
  });
  const { campaign, project } = runningCampaign();
  project.currentGoalSummary = "Restore addition";
  project.findings.push({ id: "prior", waveId: "direct", ticket: "CORE-1 Add subtracts", firstIteration: 0,
    lastIteration: 0, attempts: 1, resolution: null, resolved: false, lastSightedSource: "sha256:before",
    directEvidence: { ticket: "CORE-1 Add subtracts", ticketKey: "CORE-1", title: "Add subtracts",
      severity: "P1", fields: {}, evidence: [], affectedFiles: ["calc.js"], reproduction: [], requiredFixes: [],
      acceptanceTests: [], classification: null } });
  h.store.save(campaign);

  for (let i = 0; i < 6; i += 1) await h.service.step(AUTOPILOT_ID);

  const saved = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(saved.findings[0]!.resolved, true);
  assert.equal(saved.findings[0]!.directVerification?.sourceIdentity, "sha256:rev-1");
  assert.equal(saved.directReviewPasses?.length, 2);
  assert.equal(saved.state, "BLOCKED");
  assert.equal(saved.directorConclusionStatus, "VERIFICATION_PENDING");
});

// ---------------------------------------------------------------------------
// T43 -- DIRECTOR ON is the repair authority; a review that changes nothing is
// bounded; a silent executor session does not hold the project forever.
// ---------------------------------------------------------------------------

const REVIEW_AGAIN = JSON.stringify({
  action: "REQUEST_FOCUSED_VERIFICATION",
  rationale: "verify the operators",
  evidenceRefs: ["the last turn ended"],
  verificationScope: "the add() operator in calc.js",
});
const missionGrant: ZaicodeAuditAutopilotDeps["readGrant"] = (workspacePath, mission) =>
  readDirectorMissionGrant(workspacePath, mission, { governed: () => false });

test("T43: DIRECTOR ON alone creates the executor session and delivers one corrective handoff", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-authority-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed", report: "valid", createExecutor: true, readGrant: missionGrant,
  });
  const { campaign } = runningCampaign();
  campaign.missionPolicy = createDirectorMissionPolicy({
    authorityId: "op-direct-review", config: directorConfig(), startedAt: NOW,
  });
  const project = campaign.projects[0]! as Partial<ZaicodeAuditAutopilotProject>;
  delete project.lastExecutorSessionId;
  delete project.bindingReconciliationStatus;
  h.store.save(campaign);

  for (let i = 0; i < 8; i += 1) await h.service.step(AUTOPILOT_ID);

  const saved = (await h.service.load(AUTOPILOT_ID))!;
  assert.equal(saved.grants?.wk?.authoritySource, "DIRECTOR-ON");
  assert.equal(saved.projects[0]!.lastExecutorSessionId, "sess-created");
  assert.equal(h.deliveredMessages.length, 1, "one handoff, however often the Director ticks");
  assert.equal(h.directReviews.length, 1, "the reviewed source is not reviewed again while the session works");
});

test("T43: the first corrective decision is dispatched with the mission's own authority", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-first-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, {
    jobStatus: () => "running",
    report: null,
    readGrant: missionGrant,
    decisions: [JSON.stringify({
      action: "DISPATCH_CORRECTIVE_WORK",
      rationale: "add() subtracts",
      evidenceRefs: ["calc.js:1 returns a - b"],
      directive: "make add() return a + b",
    })],
  });
  const { campaign } = runningCampaign();
  campaign.missionPolicy = createDirectorMissionPolicy({
    authorityId: "op-direct-review", config: directorConfig(), startedAt: NOW,
  });
  h.store.save(campaign);
  for (let i = 0; i < 4; i += 1) await h.service.step(AUTOPILOT_ID);
  assert.equal(h.deliveredMessages.length, 1, "the decision reached the executor");
  assert.match(h.deliveredMessages[0]!, /return a \+ b/);
  assert.equal(h.generatedAudits.length, 0, "no audit of a tree the executor is editing");
  const waiting = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(waiting.directorCorrectiveTurn?.sessionId, "sess-exec");
  assert.equal(waiting.directorLifecycle?.stage, "WAITING_FOR_EXECUTOR");

  // Another turn of the same session (the operator's own) does not end it.
  const handback = (id: string, input: string) => h.service.admitDirectorLifecycle(AUTOPILOT_ID, {
    kind: "EXECUTOR_HAND_BACK",
    eventId: id,
    at: NOW,
    sourceIdentity: "sha256:rev-1",
    workspaceKey: "wk",
    executorSessionId: "sess-exec",
    evidence: [`executorInput ${input}`],
    outcome: "completed",
  });
  await handback("t43-operator-turn", "operator-message");
  assert.ok((await h.service.load(AUTOPILOT_ID))!.projects[0]!.directorCorrectiveTurn);
  await handback("t43-director-turn", h.deliveredInputs[0]!);
  assert.equal((await h.service.load(AUTOPILOT_ID))!.projects[0]!.directorCorrectiveTurn, null);
});

const CORRECT_ADD = JSON.stringify({
  action: "DISPATCH_CORRECTIVE_WORK",
  rationale: "add() subtracts",
  evidenceRefs: ["calc.js:1 returns a - b"],
  directive: "make add() return a + b",
});

test("T43: the Director's own corrective work on an unmoved source is bounded and reopens with a new count", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-corrective-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let now = NOW;
  const h = makeHarness(rootDir, {
    jobStatus: () => "running",
    report: null,
    now: () => now,
    decisions: Array.from({ length: 12 }, () => CORRECT_ADD),
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  let answered = 0;
  const drive = async (ticks: number) => {
    for (let i = 0; i < ticks; i += 1) {
      now = new Date(Date.parse(now) + 61_000).toISOString();
      await h.service.step(AUTOPILOT_ID);
      if (h.deliveredInputs.length <= answered) continue;
      answered += 1;
      await h.service.admitDirectorLifecycle(AUTOPILOT_ID, {
        kind: "EXECUTOR_HAND_BACK",
        eventId: `t43-corrective-${answered}`,
        at: now,
        sourceIdentity: "sha256:rev-1",
        workspaceKey: "wk",
        executorSessionId: "sess-exec",
        evidence: [`executorInput ${h.deliveredInputs[answered - 1]}`],
        outcome: "completed",
      });
    }
  };
  await drive(30);
  let project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(h.deliveredMessages.length, 3);
  assert.equal(project.state, "NO_PROGRESS", "parked until the source moves");
  assert.match(project.stop!.reason, /left the source unchanged/);
  assert.equal(h.generatedAudits.length, 0);

  // Nothing reopens it by itself on the same bytes.
  await drive(5);
  assert.equal(h.deliveredMessages.length, 3, "no fourth handoff for the unmoved source");

  // The operator's own OFF and ON for the project is the request to try again.
  const toggle = (enabled: boolean) =>
    h.service.setProjectAutopilotEnabled("wk", "/repo", PROJECT, enabled, "t43-again", AUTOPILOT_ID);
  await toggle(false);
  await toggle(true);
  project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(project.state, "RUNNING");
  await drive(30);
  project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(h.deliveredMessages.length, 6, "the re-enabled project gets a fresh count of three");
  assert.equal(project.state, "NO_PROGRESS", "and is bounded again on the same bytes");
  assert.equal(h.generatedAudits.length, 0);
});

test("T43: an idle executor that dropped the Director's work does not hold the project", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-dropped-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let now = NOW;
  const h = makeHarness(rootDir, {
    jobStatus: () => "running", report: null, now: () => now, executorActive: () => false, decisions: [CORRECT_ADD],
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  for (let i = 0; i < 3; i += 1) await h.service.step(AUTOPILOT_ID);
  assert.ok((await h.service.load(AUTOPILOT_ID))!.projects[0]!.directorCorrectiveTurn);
  now = new Date(Date.parse(now) + 31 * 60_000).toISOString();
  await h.service.step(AUTOPILOT_ID);
  assert.equal((await h.service.load(AUTOPILOT_ID))!.projects[0]!.directorCorrectiveTurn, null);
});

test("T43: a campaign without a switched-on mission delivers nothing", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-none-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness(rootDir, { jobStatus: () => "completed", report: "valid", readGrant: missionGrant });
  // runningCampaign() carries no mission policy: nobody switched a Director on.
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  for (let i = 0; i < 4; i += 1) await h.service.step(AUTOPILOT_ID);
  assert.equal(h.deliveredMessages.length, 0, "nothing is sent without authority");
  const project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(project.pendingFeedbackRetry?.lastState, "AUTHORITY_BLOCKED");
  assert.match(project.pendingFeedbackRetry!.lastError, /no Director mission is switched on/);
  assert.equal(project.directReviewDeliveryFailures, 1);
});

test("T43: a corrective handoff without authority waits for it, pays for no second review, and goes out once it stands", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-refused-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let now = NOW;
  let granted = false;
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: "valid",
    now: () => now,
    readGrant: async () =>
      granted
        ? {
            granted: true,
            detail: "authorized",
            grant: {
              authoritySource: "E-100",
              scope: "goal_complete",
              goalIngress: "goal-0123456789abcdef",
              checkpointDue: false,
              detail: "authorized",
            },
          }
        : { granted: false, detail: "no repair", grant: null },
    decisions: Array.from({ length: 12 }, () => REVIEW_AGAIN),
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  for (let i = 0; i < 30; i += 1) {
    now = new Date(Date.parse(now) + 61_000).toISOString();
    await h.service.step(AUTOPILOT_ID);
  }
  let project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(project.state, "WAITING_AUTHORIZATION", "a finding is evidence, never permission");
  assert.equal(project.directorLifecycle?.stage, "AUTHORIZATION_REQUIRED");
  assert.match(project.directorLifecycle!.detail, /no repair/);
  assert.equal(project.pendingFeedbackRetry?.lastState, "AUTHORITY_BLOCKED");
  assert.equal(h.directReviews.length, 1, "the unchanged source is not reviewed again while authority is missing");
  assert.equal(h.deliveredMessages.length, 0, "nothing is delivered without authority");

  granted = true;
  for (let i = 0; i < 6 && h.deliveredMessages.length === 0; i += 1) {
    now = new Date(Date.parse(now) + 61_000).toISOString();
    await h.service.step(AUTOPILOT_ID);
  }
  project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(h.deliveredMessages.length, 1, "the waiting handoff goes out once the permission stands");
  assert.equal(h.directReviews.length, 1, "without paying for a second review");
  assert.notEqual(project.state, "WAITING_AUTHORIZATION");
});

test("T43: three handoffs that leave the source unchanged park the project", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-unmoved-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let now = NOW;
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: "valid",
    now: () => now,
    decisions: Array.from({ length: 12 }, () => REVIEW_AGAIN),
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  let answered = 0;
  for (let i = 0; i < 60; i += 1) {
    now = new Date(Date.parse(now) + 61_000).toISOString();
    await h.service.step(AUTOPILOT_ID);
    if (h.deliveredInputs.length > answered) {
      answered += 1;
      await h.service.admitDirectorLifecycle(AUTOPILOT_ID, {
        kind: "EXECUTOR_HAND_BACK",
        eventId: `t43-handback-${answered}`,
        at: now,
        sourceIdentity: "sha256:rev-1",
        workspaceKey: "wk",
        executorSessionId: "sess-exec",
        evidence: [`executorInput ${h.deliveredInputs[answered - 1]}`],
        outcome: "completed",
      });
    }
  }
  const project = (await h.service.load(AUTOPILOT_ID))!.projects[0]!;
  assert.equal(h.deliveredMessages.length, 3, "three handoffs for one unmoved source");
  assert.equal(project.state, "NO_PROGRESS");
  assert.equal(h.directReviews.length, 3, "no fourth review of the same source");
  assert.match(project.stop!.reason, /left the source unchanged/);
});

test("T43: an executor session that went idle without answering does not hold the project", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t43-silent-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let now = NOW;
  let active = false;
  const h = makeHarness(rootDir, {
    jobStatus: () => "completed",
    report: "valid",
    now: () => now,
    executorActive: () => active,
    decisions: [REVIEW_AGAIN, REVIEW_AGAIN],
  });
  const { campaign } = runningCampaign();
  h.store.save(campaign);
  for (let i = 0; i < 4; i += 1) await h.service.step(AUTOPILOT_ID);
  assert.equal(h.deliveredMessages.length, 1);
  const handoffId = (await h.service.load(AUTOPILOT_ID))!.projects[0]!.latestHandoffId!;
  const state = () => loadDirectorHandoffArtifact(rootDir, AUTOPILOT_ID, handoffId)!.deliveryState;

  // A working session keeps the wait however long it takes.
  active = true;
  now = new Date(Date.parse(now) + 3 * 60 * 60_000).toISOString();
  await h.service.step(AUTOPILOT_ID);
  assert.notEqual(state(), "REFUSED_TERMINAL");

  // Silence counts from the last time the session was seen working, not from the handoff.
  active = false;
  await h.service.step(AUTOPILOT_ID);
  assert.notEqual(state(), "REFUSED_TERMINAL", "pre-fix: the first idle moment after hours of work ended the wait");
  now = new Date(Date.parse(now) + 29 * 60_000).toISOString();
  await h.service.step(AUTOPILOT_ID);
  assert.notEqual(state(), "REFUSED_TERMINAL", "29 idle minutes are a pause");
  now = new Date(Date.parse(now) + 60_000).toISOString();
  await h.service.step(AUTOPILOT_ID);
  assert.equal(state(), "REFUSED_TERMINAL", "30 idle minutes end the wait");
  for (let i = 0; i < 4 && h.directReviews.length < 2; i += 1) await h.service.step(AUTOPILOT_ID);
  assert.equal(h.directReviews.length, 2, "the Director decides on the current source again");
});
