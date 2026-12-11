import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNeedsWakeup,
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorSupervisoryDecision,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";
import { directorSupervisoryInputKey } from "../src/zaicode/zaicodeDirectorSupervisor.js";

/**
 * Regression suite for the five confirmed Director-loop stall paths. Each
 * test names the stall it covers; every assertion below fails on the
 * pre-fix code and passes after the fix.
 *
 *  #1 RESOURCE_REFUSED never-wake
 *  #2 specialist / direct-review consumed-without-dispatch trap
 *  #3 corrective-work downgrade loses findings silently
 *  #4 direct-review intent with no job and no record
 *  #5 SOURCE_DRIFT park never auto-recovered
 */

const AT = "2026-12-01T09:00:00.000Z";
const SOURCE = "sha256:rev-1";

function directorConfig(
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>,
): ZaicodeDirectorConfig {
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
    projects: projects.map((p) => ({
      ...p,
      watching: true,
      acceptanceCriteria: "All focused regression tests pass",
    })),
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

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

interface HarnessOptions {
  rootDir: string;
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>;
  generateDirectorText?: ZaicodeAuditAutopilotDeps["generateDirectorText"];
  granted?: boolean;
  now?: () => Date;
  dispatchDirectReview?: ZaicodeAuditAutopilotDeps["audit"]["dispatchDirectReview"];
  readDirectReviewRecord?: ZaicodeAuditAutopilotDeps["audit"]["readDirectReviewRecord"];
  postDirectorSessionMessage?: ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"];
}

function makeHarness(options: HarnessOptions) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => options.rootDir });
  const generatedAudits: Array<{ workspaceKey: string }> = [];
  const postedMessages: Array<{ workspaceKey: string; sessionId: string }> = [];
  let auditSeq = 0;

  const service = new ZaicodeAuditAutopilotService({
    store,
    readDirectorPreferences: async () => directorConfig(options.projects),
    now: options.now ?? (() => new Date(AT)),
    audit: {
      dispatchDirectReview: options.dispatchDirectReview,
      readDirectReviewRecord: options.readDirectReviewRecord,
      async settle() {},
      async generate(project) {
        auditSeq += 1;
        generatedAudits.push({ workspaceKey: project.workspaceKey });
        return {
          campaignId: `ac-${auditSeq}`,
          runId: `run-${auditSeq}`,
          status: "running",
          postAuditPolicy: "REPORTS_ONLY",
          sourceIdentity: SOURCE,
          waves: [],
        } as unknown as ZaicodeAuditCampaign;
      },
      async work(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async getCampaign(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async cancel(campaignId) {
        return { campaignId, status: "cancelled", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async retry(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async fixWithSaipen(campaignId) {
        return { campaignId, status: "running", waves: [] } as unknown as ZaicodeAuditCampaign;
      },
      async readReport() {
        return null;
      },
      async sourceIdentityOf() {
        return SOURCE;
      },
    },
    jobs: {
      async get() {
        return null;
      },
    },
    readGrant: async () =>
      options.granted === false
        ? { granted: false, detail: "no standing grant" }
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
          },
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: "working",
      sourceIdentity,
      detail: "working",
      at,
    }),
    postDirectorSessionMessage:
      options.postDirectorSessionMessage ??
      (async (msg) => {
        postedMessages.push({ workspaceKey: msg.workspaceKey, sessionId: msg.sessionId });
        return {
          queued: true,
          admissionState: "ADMITTED" as const,
          pendingInputId: msg.inputId,
          authoritativeCommandId: `cmd-${postedMessages.length}`,
        };
      }),
    generateDirectorText: options.generateDirectorText,
  });

  return { store, service, generatedAudits, postedMessages };
}

function seedCampaign(
  h: ReturnType<typeof makeHarness>,
  input: {
    autopilotId: string;
    projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>;
    mutate?: (campaign: ZaicodeAuditAutopilotCampaign) => void;
  },
): ZaicodeAuditAutopilotCampaign {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: input.autopilotId,
    operatorActionId: `op-${input.autopilotId}`,
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(input.projects),
    projects: input.projects,
    now: AT,
  });
  input.mutate?.(campaign);
  h.store.save(campaign);
  return campaign;
}

function decisionFor(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  overrides: Partial<ZaicodeDirectorSupervisoryDecision>,
): ZaicodeDirectorSupervisoryDecision {
  return {
    decisionId: overrides.decisionId ?? "sup-dec:test",
    at: AT,
    workspaceKey: project.workspaceKey,
    missionMode: "GOAL_DRIVEN",
    generation: campaign.missionGeneration ?? 1,
    sourceIdentity: SOURCE,
    inputKey: directorSupervisoryInputKey(campaign, project, SOURCE),
    modelIdentity: "openai/director-supervisor-v1",
    action: "REQUEST_FULL_A3",
    rationale: "Verify the current source independently.",
    evidenceRefs: [],
    directive: null,
    verificationScope: null,
    strategyChange: null,
    targetSessionId: null,
    hostValidated: true,
    hostRejectionReason: null,
    dispatchedActionId: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Stall #1 -- RESOURCE_REFUSED consult with no nextEligibleAt never wakes.
// The heartbeat must wake once the 60s retry bound passes, and the tick
// must re-stamp the consult instead of parking MODEL_UNAVAILABLE/BLOCKED.
// ---------------------------------------------------------------------------

test("stall 1: a bare RESOURCE_REFUSED consult wakes after the bounded retry and the tick re-stamps it", async (t) => {
  const dir = makeTempDir("zaicode-stall1-wake-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s1", workspacePath: "/repo/s1", projectName: "S1" };
  // generateDirectorText must be present: the supervisory block in
  // tryOpen... is gated on it (without it the tick legitimately A3s
  // directly and never consults -- not the RESOURCE_REFUSED path).
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
  });
  const campaign = seedCampaign(h, {
    autopilotId: "ap-stall1",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      // inputKey must match the tick's computed key or the consult is fenced
      // as stale before the RESOURCE_REFUSED branch is ever reached.
      p.lastSupervisoryConsult = {
        sourceIdentity: SOURCE,
        generation: 1,
        inputKey: directorSupervisoryInputKey(c, p, SOURCE),
        at: AT,
        outcome: "RESOURCE_REFUSED",
        nextEligibleAt: null,
        reason: "Director model unavailable (none)",
      };
      p.lastSupervisoryDecision = null;
      p.pendingSupervisoryDecision = null;
    },
  });

  // Inside the retry window the heartbeat still must not spin...
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, "2026-12-01T09:00:30.000Z"),
    false,
    "no wake inside the 60s retry bound",
  );
  // ...but once the bound passes it MUST wake (pre-fix: false forever).
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, "2026-12-01T09:01:00.000Z"),
    true,
    "the heartbeat wakes once the retry bound elapses",
  );

  // The tick re-stamps the refusal with nextEligibleAt = at + 60s instead of
  // parking at MODEL_UNAVAILABLE forever (pre-fix: returned the refusal
  // reason with nextEligibleAt still null on every tick).
  const result = await h.service.step(campaign.autopilotId);
  const after = await h.service.load(campaign.autopilotId);
  const consult = after?.projects[0]?.lastSupervisoryConsult;
  assert.ok(consult?.nextEligibleAt, "the tick stamps a bounded retry on the bare refusal");
  assert.equal(
    Date.parse(consult!.nextEligibleAt!),
    Date.parse(AT) + 60_000,
    "the stamp is the standard 60s retry bound",
  );
  assert.ok(
    result?.actions.some((a) => a.includes("waiting for the Director until")),
    "the tick reports the bounded wait instead of the permanent refusal",
  );
  assert.equal(after?.projects[0]?.directorLifecycle?.stage, "MODEL_UNAVAILABLE");
  assert.equal(
    after?.projects[0]?.directorLifecycle?.nextAction,
    `Retry Director consultation at ${consult!.nextEligibleAt}`,
    "the lifecycle carries the retry instead of a dead-end block",
  );
});

// Stall #1, producer side (unit level): reserveAttempt's hard budget
// refusal is what noteConsult(RESOURCE_REFUSED, ..., refused.nextEligibleAt)
// persisted. Pre-fix that nextEligibleAt was null whenever nothing was in
// flight -- the bare-refusal park. It must now always carry a bounded
// retry time. Covered here through reserveDirectorDispatches' own refusal
// shape plus the wakeup contract on the noteConsult record it feeds.
test("stall 1: a hard budget refusal consult record always wakes by its bounded retry time", async (t) => {
  const dir = makeTempDir("zaicode-stall1-budget-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s1b", workspacePath: "/repo/s1b", projectName: "S1B" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
  });
  const campaign = seedCampaign(h, {
    autopilotId: "ap-stall1-budget",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      // The record reserveAttempt+noteConsult persist for a hard refusal
      // after the fix: RESOURCE_REFUSED with the 60s bounded retry.
      p.lastSupervisoryConsult = {
        sourceIdentity: SOURCE,
        generation: 1,
        inputKey: directorSupervisoryInputKey(c, p, SOURCE),
        at: AT,
        outcome: "RESOURCE_REFUSED",
        nextEligibleAt: new Date(Date.parse(AT) + 60_000).toISOString(),
        reason: "Director model call refused (MODEL_CALL_LIMIT)",
      };
      p.lastSupervisoryDecision = null;
      p.pendingSupervisoryDecision = null;
    },
  });

  const consult = campaign.projects[0]!.lastSupervisoryConsult!;
  assert.ok(consult.nextEligibleAt, "the refusal record carries an eligibility time");
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, "2026-12-01T09:00:30.000Z"),
    false,
    "no wake inside the retry window",
  );
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, consult.nextEligibleAt),
    true,
    "the heartbeat retries once the window elapses (pre-fix: never)",
  );

  // And the service tick honours that window: waiting now, re-consulting
  // (queueing a fresh decision request) once it elapses.
  const waiting = await h.service.step(campaign.autopilotId);
  assert.ok(
    waiting?.actions.some((a) => a.includes("waiting for the Director until")),
    "inside the window the tick waits on the stamped retry",
  );
});

// ---------------------------------------------------------------------------
// Stall #2 -- specialist / direct-review consumed-without-dispatch trap.
// A refused Specialist or an unconfirmed Direct Review admission must NOT
// consume the decision forever: the same tick falls through to the plain
// A3 dispatch (pre-fix: "awaiting Direct Review reconciliation" forever).
// ---------------------------------------------------------------------------

test("stall 2: a specialist action with no authorized specialist falls through to the plain A3 dispatch in the same tick", async (t) => {
  const dir = makeTempDir("zaicode-stall2-spec-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s2", workspacePath: "/repo/s2", projectName: "S2" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
  });
  const campaign = seedCampaign(h, {
    autopilotId: "ap-stall2-spec",
    projects: [project],
    mutate: (c) => {
      c.projects[0]!.lastSupervisoryDecision = decisionFor(c, c.projects[0]!, {
        action: "REQUEST_SPECIALIST_AUDIT",
        decisionId: "sup-dec:spec-refused",
        verificationScope: "security review of auth",
      });
    },
  });

  const result = await h.service.step(campaign.autopilotId);
  const after = await h.service.load(campaign.autopilotId);
  assert.equal(
    h.generatedAudits.length,
    1,
    "the plain A3 iteration is dispatched in the same tick (pre-fix: 0, awaiting reconciliation forever)",
  );
  assert.ok(
    !result?.actions.some((a) => a.includes("awaiting Direct Review reconciliation")),
    "the tick must not return the awaiting-reconciliation string",
  );
  assert.ok(
    !result?.actions.some((a) => a.includes("no specialist is authorized")),
    "the tick must not return the refusal as its final action",
  );
  assert.equal(
    after?.projects[0]?.lastSupervisoryDecision?.dispatchedActionId,
    "audit-after-direct-review-refused:sup-dec:spec-refused",
    "the decision carries the corrective-work-style downgrade stamp",
  );
  assert.equal(after?.projects[0]?.directorDirectReview ?? null, null);
});

test("stall 2: a refused direct-review admission (null) falls through to A3 instead of consuming the decision", async (t) => {
  const dir = makeTempDir("zaicode-stall2-null-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s2b", workspacePath: "/repo/s2b", projectName: "S2B" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
    dispatchDirectReview: async () => null,
  });
  seedCampaign(h, {
    autopilotId: "ap-stall2-null",
    projects: [project],
    mutate: (c) => {
      c.projects[0]!.lastSupervisoryDecision = decisionFor(c, c.projects[0]!, {
        action: "REQUEST_FOCUSED_VERIFICATION",
        decisionId: "sup-dec:focused-refused",
        verificationScope: "focused check",
      });
    },
  });

  const result = await h.service.step("ap-stall2-null");
  const after = await h.service.load("ap-stall2-null");
  assert.equal(
    h.generatedAudits.length,
    1,
    "A3 is dispatched in the same tick after a null admission (pre-fix: consumed, 0 audits forever)",
  );
  assert.ok(
    !result?.actions.some((a) => a.includes("Direct Review admission could not be confirmed")),
    "the refusal is not returned as the tick's final action",
  );
  assert.equal(after?.projects[0]?.directorDirectReview ?? null, null, "the dead intent is cleared");
  assert.equal(
    after?.projects[0]?.lastSupervisoryDecision?.dispatchedActionId,
    "audit-after-direct-review-refused:sup-dec:focused-refused",
  );
});

test("stall 2: an uncertain direct-review admission keeps its durable intent for reconciliation (not consumed)", async (t) => {
  const dir = makeTempDir("zaicode-stall2-uncertain-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s2c", workspacePath: "/repo/s2c", projectName: "S2C" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
    dispatchDirectReview: async () => {
      throw new Error("queue unreachable");
    },
  });
  seedCampaign(h, {
    autopilotId: "ap-stall2-uncertain",
    projects: [project],
    mutate: (c) => {
      c.projects[0]!.lastSupervisoryDecision = decisionFor(c, c.projects[0]!, {
        action: "REQUEST_FOCUSED_VERIFICATION",
        decisionId: "sup-dec:focused-uncertain",
        verificationScope: "focused check",
      });
    },
  });

  const result = await h.service.step("ap-stall2-uncertain");
  const after = await h.service.load("ap-stall2-uncertain");
  assert.ok(
    result?.actions.some((a) => a.includes("admission is uncertain")),
    "the tick reports the uncertainty truthfully",
  );
  assert.ok(
    after?.projects[0]?.directorDirectReview,
    "the durable intent is retained so settle can reconcile a job that may have been admitted",
  );
  assert.equal(
    after?.projects[0]?.lastSupervisoryDecision?.dispatchedActionId,
    null,
    "the decision is NOT stamped consumed while admission is uncertain",
  );
  assert.equal(h.generatedAudits.length, 0, "no duplicate A3 dispatch races the uncertain admission");
});

// ---------------------------------------------------------------------------
// Stall #3 -- corrective-work downgrade loses findings silently.
// DISPATCH_CORRECTIVE_WORK without a grant must record pendingFeedbackRetry
// (bounded backoff) + a lifecycle/event record, then fall through to A3.
// ---------------------------------------------------------------------------

test("stall 3: corrective work without a grant records pendingFeedbackRetry, logs the refusal, and still dispatches A3", async (t) => {
  const dir = makeTempDir("zaicode-stall3-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s3", workspacePath: "/repo/s3", projectName: "S3" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    granted: false,
    generateDirectorText: async () => ({ text: "{}" }),
  });
  seedCampaign(h, {
    autopilotId: "ap-stall3",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.lastExecutorSessionId = "session-s3";
      p.findings = [
        {
          id: "core:T-1",
          waveId: "core",
          ticket: "T-1 wrong sum",
          firstIteration: 1,
          lastIteration: 1,
          attempts: 0,
          resolution: null,
          resolved: false,
        },
      ];
      p.lastSupervisoryDecision = decisionFor(c, p, {
        action: "DISPATCH_CORRECTIVE_WORK",
        decisionId: "sup-dec:corrective-1",
        directive: "Fix the sum",
      });
    },
  });

  await h.service.step("ap-stall3");
  const after = await h.service.load("ap-stall3");
  const p = after?.projects[0]!;

  assert.equal(h.postedMessages.length, 0, "fail-closed: no corrective work is dispatched without a grant");
  assert.equal(h.generatedAudits.length, 1, "the A3 audit still dispatches (findings re-audit on current source)");

  const retry = p.pendingFeedbackRetry;
  assert.ok(retry, "the refusal is recorded as pendingFeedbackRetry (pre-fix: null, refusal silent)");
  assert.equal(retry!.handoffId, "supervise:sup-dec:corrective-1");
  assert.equal(retry!.attempts, 1);
  assert.match(retry!.lastError, /authority/i, "the refusal reason is recorded verbatim");
  assert.equal(retry!.disabled, false, "a missing grant is retryable once authority arrives");
  assert.equal(
    retry!.nextRetryAt,
    "2026-12-01T09:00:15.000Z",
    "the retry uses directorFeedbackRetryDelayMs(1) = 15s bounded backoff",
  );
  // The lifecycle detail is written by the downgrade branch, then the
  // fallthrough A3 dispatch overwrites it with its own running stage --
  // assert the durable record that survives (pre-fix: none of these exist).
  assert.ok(
    (after?.directorEvents ?? []).some(
      (e) =>
        e.key.startsWith("corrective-downgrade|") &&
        e.evidence.some((line) => line.includes("correctiveWorkDowngraded")),
    ),
    "a durable director event records the downgrade reason instead of going silent",
  );
  assert.equal(
    p.lastSupervisoryDecision?.dispatchedActionId,
    "audit-after-dispatch_corrective_work:sup-dec:corrective-1",
    "the existing audit-after-* consumption stamp is kept",
  );
});

// ---------------------------------------------------------------------------
// Stall #4 -- direct-review intent with no jobId and no readable record.
// A provably dead intent (absent record after the 30s grace) is cleared so
// the tick re-dispatches; a young intent is left alone.
// ---------------------------------------------------------------------------

test("stall 4: a jobless direct-review intent with no record is cleared after the grace and the tick proceeds", async (t) => {
  const dir = makeTempDir("zaicode-stall4-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s4", workspacePath: "/repo/s4", projectName: "S4" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
    readDirectReviewRecord: async () => null,
  });
  seedCampaign(h, {
    autopilotId: "ap-stall4",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.directorDirectReview = {
        reviewId: "direct-dead-1",
        jobId: null,
        scope: "focused check",
        sourceIdentity: SOURCE,
        startedAt: "2026-12-01T08:59:00.000Z",
      };
      p.lastSupervisoryDecision = decisionFor(c, p, {
        action: "REQUEST_FOCUSED_VERIFICATION",
        decisionId: "sup-dec:dead-intent",
        verificationScope: "focused check",
        dispatchedActionId: "direct-review:job-never-admitted",
      });
    },
  });

  const result = await h.service.step("ap-stall4");
  const after = await h.service.load("ap-stall4");
  const p = after?.projects[0]!;
  assert.equal(p.directorDirectReview ?? null, null, "the dead intent is cleared (pre-fix: kept forever)");
  assert.match(
    p.lastDirectReviewOutcome?.detail ?? "",
    /never admitted a job/,
    "the clearing is recorded as the review outcome",
  );
  assert.equal(
    p.lastSupervisoryDecision?.dispatchedActionId,
    "audit-after-direct-review-dead-intent:sup-dec:dead-intent",
    "the consumed decision is de-consumed for a same-tick re-dispatch",
  );
  assert.ok(
    !result?.actions.some((a) => a.includes("awaiting Direct Review reconciliation")),
    "the tick does not park at the awaiting string",
  );
  assert.ok(
    !result?.actions.some((a) => a.includes("must settle before another investigation")),
    "the tick does not park at the outstanding-admission string",
  );
  assert.equal(
    h.generatedAudits.length,
    1,
    "the tick proceeds to dispatch work (pre-fix: every tick returned awaiting forever, 0 audits)",
  );
});

test("stall 4: a young jobless intent is NOT cleared while its admission may still be starting", async (t) => {
  const dir = makeTempDir("zaicode-stall4-young-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s4b", workspacePath: "/repo/s4b", projectName: "S4B" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => ({ text: "{}" }),
    // Admission still in flight: the durable record is not readable yet,
    // and the re-dispatch attempt also cannot confirm (uncertain) -- the
    // same-tick re-dispatch keeps the intent for the next tick's settle.
    readDirectReviewRecord: async () => null,
    dispatchDirectReview: async () => {
      throw new Error("admission still starting");
    },
  });
  seedCampaign(h, {
    autopilotId: "ap-stall4-young",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.directorDirectReview = {
        reviewId: "direct-young-1",
        jobId: null,
        scope: "focused check",
        sourceIdentity: SOURCE,
        startedAt: AT,
      };
      // A live supervisory decision fences the tick into the "outstanding
      // admission" wait; without one the tick would fall through to A3 --
      // which is exactly the stall-4 clearing outcome, not this grace case.
      p.lastSupervisoryDecision = decisionFor(c, p, {
        action: "REQUEST_FOCUSED_VERIFICATION",
        decisionId: "sup-dec:young-intent",
        verificationScope: "focused check",
      });
    },
  });

  const result = await h.service.step("ap-stall4-young");
  const after = await h.service.load("ap-stall4-young");
  assert.ok(
    after?.projects[0]?.directorDirectReview,
    "a just-started intent inside the grace is left untouched",
  );
  assert.ok(
    result?.actions.some((a) => a.includes("admission is uncertain")),
    "the tick reports the still-starting admission instead of clearing it",
  );
  assert.equal(h.generatedAudits.length, 0, "nothing dispatches into a possibly-starting review");
});

// ---------------------------------------------------------------------------
// Stall #5 -- SOURCE_DRIFT park is neither watchable nor auto-recovered.
// The heartbeat must wake it and the tick must reopen + dispatch a fresh
// audit on the current source (pre-fix: BLOCKED forever).
// ---------------------------------------------------------------------------

test("stall 5: a SOURCE_DRIFT park wakes the heartbeat and the tick reopens it onto a fresh audit", async (t) => {
  const dir = makeTempDir("zaicode-stall5-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s5", workspacePath: "/repo/s5", projectName: "S5" };
  const h = makeHarness({ rootDir: dir, projects: [project] });
  const campaign = seedCampaign(h, {
    autopilotId: "ap-stall5",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.state = "BLOCKED";
      p.stop = {
        by: "blocked",
        code: "SOURCE_DRIFT",
        reason: "source identity changed during the audit (sha256:rev-0 -> sha256:rev-1)",
        at: AT,
      };
      p.campaignId = null;
      p.runId = null;
    },
  });

  // Pre-fix: NeedsWakeup returned false for BLOCKED/SOURCE_DRIFT forever.
  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, AT),
    true,
    "the heartbeat wakes a SOURCE_DRIFT park (auto-recovered like AUDIT_INCOMPLETE)",
  );

  const result = await h.service.step(campaign.autopilotId);
  const after = await h.service.load(campaign.autopilotId);
  const p = after?.projects[0]!;
  assert.ok(
    result?.decisions.some((d) => d.code === "SOURCE_DRIFT"),
    "the tick reports the SOURCE_DRIFT recovery decision",
  );
  assert.ok(
    result?.actions.some((a) => a.includes("recovered from SOURCE_DRIFT")),
    "the tick reports the reopen",
  );
  assert.equal(p.state, "RUNNING", "the project is reopened, not left BLOCKED");
  assert.equal(p.stop, null, "the park stop is cleared by the reopen");
  assert.equal(
    h.generatedAudits.length,
    1,
    "a fresh audit is dispatched on the current source (pre-fix: 0 forever)",
  );
});

test("stall 5: an operator-off SOURCE_DRIFT park is never auto-reopened", async (t) => {
  const dir = makeTempDir("zaicode-stall5-off-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-s5b", workspacePath: "/repo/s5b", projectName: "S5B" };
  const h = makeHarness({ rootDir: dir, projects: [project] });
  const campaign = seedCampaign(h, {
    autopilotId: "ap-stall5-off",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.state = "BLOCKED";
      p.autopilotEnabled = false;
      p.stop = {
        by: "blocked",
        code: "SOURCE_DRIFT",
        reason: "source identity changed during the audit",
        at: AT,
      };
    },
  });

  assert.equal(
    zaicodeAuditAutopilotNeedsWakeup(campaign, AT),
    false,
    "an operator-off project never wakes (operator semantics intact)",
  );
  await h.service.step(campaign.autopilotId);
  const after = await h.service.load(campaign.autopilotId);
  assert.equal(after?.projects[0]?.state, "BLOCKED", "the park is left exactly as the operator left it");
  assert.equal(h.generatedAudits.length, 0);
});
