import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorLifecycleRecord,
  type ZaicodeDirectorSupervisoryDecision,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import * as autopilotServiceModule from "../src/zaicode/zaicodeAuditAutopilotService.js";
import * as supervisorModule from "../src/zaicode/zaicodeDirectorSupervisor.js";

const { ZaicodeAuditAutopilotService } = autopilotServiceModule;
const { directorSupervisoryInputKey, runDirectorSupervisoryDecisionNonBlocking } =
  supervisorModule;
// Round-2 symbols: resolved tolerantly so this file still executes (and
// fails behaviorally) on the pre-fix code during red/green verification.
const ZAICODE_DIRECTOR_SUPERVISORY_WAIT_DEADLINE_MS =
  autopilotServiceModule.ZAICODE_DIRECTOR_SUPERVISORY_WAIT_DEADLINE_MS ?? {
    AUTHORITY: -1,
    EXECUTOR: -1,
    VERIFICATION: -1,
    DELIVERY: -1,
  };
const directorStaleBackoffMs =
  supervisorModule.directorStaleBackoffMs ?? (() => -1);

/**
 * Round-2 autonomy regressions (hunt round 2). Each test is red on the
 * pre-fix code and green after:
 *
 *  #1 WAITING_EXECUTOR forever (unanswered/age bound + SVC catch increment)
 *  #2 consult slot held until transport settles (abandon on race settle)
 *  #3 stale consult livelock (exponential backoff stamp)
 *  #4 legal supervisory wait with no deadline (per-kind expiry + park)
 *  #5 direct-review not-deliverable loop (pendingFeedbackRetry + park)
 *  #6 fixWithSaipen no-job loop (durable repairRetry + park)
 *  #7 audit generation infinite retry (bounded generate + counter + park)
 *  #8 journal reconcile tail-read (incremental cache correctness)
 */

const AT = "2026-12-01T09:00:00.000Z";
const SOURCE = "sha256:rev-1";

function directorConfig(
  projects: Array<{ workspaceKey: string; workspacePath: string; projectName: string }>,
): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/stub-supervisor",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "2.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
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
  now?: () => Date;
  generate?: ZaicodeAuditAutopilotDeps["audit"]["generate"];
  readLayer?: ZaicodeAuditAutopilotDeps["readLayer"];
  fixWithSaipen?: ZaicodeAuditAutopilotDeps["audit"]["fixWithSaipen"];
  jobsGet?: ZaicodeAuditAutopilotDeps["jobs"]["get"];
  generateDirectorText?: ZaicodeAuditAutopilotDeps["generateDirectorText"];
  dispatchDirectReview?: ZaicodeAuditAutopilotDeps["audit"]["dispatchDirectReview"];
  readDirectReviewReport?: ZaicodeAuditAutopilotDeps["audit"]["readDirectReviewReport"];
  readDirectReviewRecord?: ZaicodeAuditAutopilotDeps["audit"]["readDirectReviewRecord"];
  postDirectorSessionMessage?: ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"];
  supervisoryInferenceTimeoutMs?: number;
  granted?: boolean;
  getCampaign?: ZaicodeAuditAutopilotDeps["audit"]["getCampaign"];
  readReport?: ZaicodeAuditAutopilotDeps["audit"]["readReport"];
}

function makeHarness(options: HarnessOptions) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => options.rootDir });
  const generatedAudits: string[] = [];
  const directReviews: Array<{ reviewId: string; scope: string }> = [];
  const postedMessages: string[] = [];
  let auditSeq = 0;

  const service = new ZaicodeAuditAutopilotService({
    store,
    now: options.now ?? (() => new Date(AT)),
    supervisoryInferenceTimeoutMs: options.supervisoryInferenceTimeoutMs,
    audit: {
      dispatchDirectReview:
        options.dispatchDirectReview ??
        (async (input) => {
          directReviews.push({ reviewId: input.reviewId, scope: input.scope });
          return {
            reviewId: input.reviewId,
            jobId: `job-${input.reviewId}`,
            modelId: input.modelId,
          };
        }),
      readDirectReviewReport: options.readDirectReviewReport,
      readDirectReviewRecord: options.readDirectReviewRecord,
      async settle() {},
      generate:
        options.generate ??
        (async (project) => {
          auditSeq += 1;
          generatedAudits.push(project.workspaceKey);
          return {
            campaignId: `ac-${auditSeq}`,
            runId: `run-${auditSeq}`,
            status: "running",
            postAuditPolicy: "REPORTS_ONLY",
            sourceIdentity: SOURCE,
            waves: [],
          } as never;
        }),
      async work(campaignId) {
        return { campaignId, status: "running", waves: [] } as never;
      },
      getCampaign:
        options.getCampaign ??
        (async (campaignId) => {
          return { campaignId, status: "running", waves: [] } as never;
        }),
      async cancel(campaignId) {
        return { campaignId, status: "cancelled", waves: [] } as never;
      },
      async retry(campaignId) {
        return { campaignId, status: "running", waves: [] } as never;
      },
      fixWithSaipen:
        options.fixWithSaipen ??
        (async (campaignId) =>
          ({ campaignId, fixJobId: null, status: "running", waves: [] }) as never),
      readReport:
        options.readReport ??
        (async () => {
          return null;
        }),
      async sourceIdentityOf() {
        return SOURCE;
      },
    },
    jobs: {
      get: options.jobsGet ?? (async () => null),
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
    readLayer:
      options.readLayer ??
      (async (_path, _rel, sourceIdentity, at) => ({
        phase: "working" as const,
        sourceIdentity,
        detail: "working",
        at,
      })),
    readVerificationEvidence: async () => null,
    postDirectorSessionMessage:
      options.postDirectorSessionMessage ??
      (async (msg) => {
        postedMessages.push(msg.text);
        return {
          queued: true,
          admissionState: "ADMITTED" as const,
          pendingInputId: msg.inputId,
          authoritativeCommandId: `cmd-${postedMessages.length}`,
        };
      }),
    generateDirectorText: options.generateDirectorText,
  });

  return { store, service, generatedAudits, directReviews, postedMessages };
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
    missionMode: "GENERAL_QUALITY_SUPERVISION",
    generation: campaign.missionGeneration ?? 1,
    sourceIdentity: SOURCE,
    inputKey: directorSupervisoryInputKey(campaign, project, SOURCE),
    modelIdentity: "provider/stub-supervisor",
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
// #1 -- WAITING_EXECUTOR forever.
// ---------------------------------------------------------------------------

function executorWaitProject(
  h: ReturnType<typeof makeHarness>,
  autopilotId: string,
  project: { workspaceKey: string; workspacePath: string; projectName: string },
  wait: Partial<NonNullable<ZaicodeAuditAutopilotProject["executorWait"]>>,
): void {
  seedCampaign(h, {
    autopilotId,
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.state = "WAITING_EXECUTOR";
      p.campaignId = `ac-wait-${autopilotId}`;
      p.runId = "run-wait";
      p.sourceIdentity = SOURCE;
      p.iteration = 1;
      p.executorWait = {
        iteration: 1,
        layerRel: ".saipen/audit/layer.md",
        layerSha256: "sha256:layer",
        workRef: "work-1",
        auditedSourceIdentity: SOURCE,
        since: AT,
        lastCheckAt: AT,
        checks: 0,
        unanswered: 0,
        ...wait,
      };
    },
  });
}

test("round2 #1: ten consecutive unanswered executor checks park BLOCKED EXECUTOR_UNREACHABLE", async (t) => {
  const dir = makeTempDir("zaicode-r2-exec-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r1", workspacePath: "/repo/r1", projectName: "R1" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    readLayer: async (_path, _rel, _id, at) => ({
      phase: "unknown" as const,
      sourceIdentity: "unknown",
      detail: "inbox unreachable",
      at,
    }),
  });
  executorWaitProject(h, "ap-r1", project, {});

  // 9 unanswered checks: still waiting (pre-fix and post-fix agree).
  for (let i = 0; i < 9; i += 1) await h.service.step("ap-r1");
  let saved = (await h.service.load("ap-r1"))!.projects[0]!;
  assert.equal(saved.state, "WAITING_EXECUTOR", "9 unanswered checks do not park yet");
  assert.equal(saved.executorWait?.unanswered, 9);

  // The 10th crosses the bound (pre-fix: counted forever, never parked).
  await h.service.step("ap-r1");
  saved = (await h.service.load("ap-r1"))!.projects[0]!;
  assert.equal(saved.state, "BLOCKED", "the 10th unanswered check parks the project");
  assert.equal(saved.stop?.code, "EXECUTOR_UNREACHABLE");
  assert.match(saved.stop?.reason ?? "", /did not answer 10 consecutive checks/);
});

test("round2 #1: a layer-read failure (SVC catch path) increments unanswered and parks at the bound", async (t) => {
  const dir = makeTempDir("zaicode-r2-exec-catch-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r1b", workspacePath: "/repo/r1b", projectName: "R1B" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    readLayer: async () => {
      throw new Error("launcher hung");
    },
  });
  executorWaitProject(h, "ap-r1b", project, { unanswered: 9 });

  await h.service.step("ap-r1b");
  const saved = (await h.service.load("ap-r1b"))!.projects[0]!;
  assert.equal(
    saved.executorWait?.unanswered,
    10,
    "the catch path counts the failed read (pre-fix: returned with counters untouched)",
  );
  assert.equal(saved.state, "BLOCKED");
  assert.equal(saved.stop?.code, "EXECUTOR_UNREACHABLE");
});

test("round2 #1: an unanswered wait older than 6h parks; a working executor never parks by age", async (t) => {
  const dir = makeTempDir("zaicode-r2-exec-age-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r1c", workspacePath: "/repo/r1c", projectName: "R1C" };
  let layerPhase: "unknown" | "working" = "unknown";
  let nowIso = "2026-12-01T15:30:00.000Z"; // 6.5h after `since`
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    now: () => new Date(nowIso),
    readLayer: async (_path, _rel, sourceIdentity, at) => ({
      phase: layerPhase,
      sourceIdentity: layerPhase === "unknown" ? "unknown" : SOURCE,
      detail: layerPhase,
      at,
    }),
  });
  executorWaitProject(h, "ap-r1c", project, { unanswered: 3 });

  // Working + progressing: age alone never parks.
  layerPhase = "working";
  await h.service.step("ap-r1c");
  let saved = (await h.service.load("ap-r1c"))!.projects[0]!;
  assert.equal(saved.state, "WAITING_EXECUTOR", "a working executor stays alive regardless of age");
  assert.equal(saved.executorWait?.unanswered, 0, "an answered check resets the streak");

  // Unanswered past the 6h age bound: parks even below 10 unanswered.
  layerPhase = "unknown";
  await h.service.step("ap-r1c");
  saved = (await h.service.load("ap-r1c"))!.projects[0]!;
  assert.equal(saved.state, "BLOCKED", "unanswered + age > 6h parks");
  assert.equal(saved.stop?.code, "EXECUTOR_UNREACHABLE");
  assert.match(saved.stop?.reason ?? "", /past the 6h bound/);
  nowIso = AT;
});

// ---------------------------------------------------------------------------
// #2 -- consult slot held until transport settles.
// ---------------------------------------------------------------------------

test("round2 #2: a timed-out consult releases its slot so the next consult admits without waiting for transport", async (t) => {
  const dir = makeTempDir("zaicode-r2-slot-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r2", workspacePath: "/repo/r2", projectName: "R2" };

  let releaseHungTransport: (() => void) | null = null;
  let generateCalls = 0;
  let nowIso = AT;
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    now: () => new Date(nowIso),
    supervisoryInferenceTimeoutMs: 30,
    generateDirectorText: async (params) => {
      generateCalls += 1;
      if (generateCalls === 1) {
        // Transport that ignores abort and never settles on its own.
        return new Promise<{ text: string }>(() => {
          releaseHungTransport = () =>
            undefined;
        }).then(() => ({ text: "{}" })) as never;
      }
      void params;
      return {
        text: JSON.stringify({
          action: "REQUEST_FULL_A3",
          rationale: "verify independently",
          evidenceRefs: [],
        }),
      };
    },
  });
  seedCampaign(h, { autopilotId: "ap-r2", projects: [project] });

  // First tick queues the consult; the hung transport loses the 30ms race.
  // The step's landing drain is patience-bounded, so do not await it fully:
  // fire, let the timeout abandon run, then advance past the consult's own
  // 60s COOLDOWN stamp (the timeout is classified a transient provider
  // cooldown -- that backoff is correct and stays).
  const firstStep = h.service.step("ap-r2");
  await new Promise((resolve) => setTimeout(resolve, 150));
  nowIso = "2026-12-01T09:01:01.000Z";

  // The slot must already be free: a fresh step re-queues and the second
  // (healthy) transport is admitted and lands a decision -- all while the
  // first transport promise is still pending. Pre-fix the slot stayed held
  // until the hung transport settled, so no second consult could admit.
  await h.service.step("ap-r2");
  await new Promise((resolve) => setTimeout(resolve, 150));
  await h.service.step("ap-r2");
  await firstStep.catch(() => undefined);

  const saved = (await h.service.load("ap-r2"))!.projects[0]!;
  assert.ok(
    generateCalls >= 2,
    `a second consult admitted while the first transport hung (calls=${generateCalls})`,
  );
  assert.ok(
    saved.lastSupervisoryDecision?.decisionId,
    "the second consult landed a validated decision",
  );
  assert.ok(releaseHungTransport === null || typeof releaseHungTransport === "function");
});

// ---------------------------------------------------------------------------
// #3 -- stale consult livelock backoff.
// ---------------------------------------------------------------------------

test("round2 #3: the stale backoff doubles 60s -> capped 15min and tryOpen honours the stamp", async (t) => {
  assert.equal(directorStaleBackoffMs(1), directorStaleBackoffMs(1));
  assert.equal(directorStaleBackoffMs(1), 60_000);
  assert.equal(directorStaleBackoffMs(2), 120_000);
  assert.equal(directorStaleBackoffMs(3), 240_000);
  assert.equal(directorStaleBackoffMs(4), 480_000);
  assert.equal(directorStaleBackoffMs(5), 900_000, "capped at 15 minutes");
  assert.equal(directorStaleBackoffMs(9), 900_000);

  const dir = makeTempDir("zaicode-r2-stale-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r3", workspacePath: "/repo/r3", projectName: "R3" };
  let generateCalls = 0;
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    generateDirectorText: async () => {
      generateCalls += 1;
      return {
        text: JSON.stringify({
          action: "REQUEST_FULL_A3",
          rationale: "verify",
          evidenceRefs: [],
        }),
      };
    },
  });
  // A pending decision fences Phase 1 admission into SKIPPED_STALE on the
  // same inputKey every time -- the livelock shape.
  const campaign = seedCampaign(h, {
    autopilotId: "ap-r3",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.pendingSupervisoryDecision = {
        decisionId: "sup-dec:other-owner",
        startedAt: AT,
        generation: 1,
        sourceIdentity: SOURCE,
        inputKey: directorSupervisoryInputKey(c, p, SOURCE),
        reservationKey: "director-supervise:sup-dec:other-owner:1",
        modelId: "provider/stub-supervisor",
      };
      p.lastSupervisoryConsult = {
        sourceIdentity: SOURCE,
        generation: 1,
        inputKey: directorSupervisoryInputKey(c, p, SOURCE),
        at: AT,
        outcome: "SKIPPED",
        nextEligibleAt: AT,
        staleStreak: 1,
        reason: "consultation input or owner changed before admission",
      };
    },
  });

  // Mechanism level: a Phase-1 admission that loses the pending-owner
  // race on the SAME inputKey stamps the exponential backoff (pre-fix:
  // nextEligibleAt stayed null/finishedAt -- immediately eligible again).
  const outcome = await runDirectorSupervisoryDecisionNonBlocking({
    deps: {
      store: h.store,
      audit: { sourceIdentityOf: async () => SOURCE } as never,
      jobs: { get: async () => null },
      readGrant: async () => ({ granted: true, detail: "ok" }),
      readLayer: async () => {
        throw new Error("unused");
      },
      generateDirectorText: async () => {
        generateCalls += 1;
        return { text: "{}" };
      },
    } as never,
    store: h.store,
    autopilotId: campaign.autopilotId,
    workspaceKey: project.workspaceKey,
    sourceIdentity: SOURCE,
    inputKey: directorSupervisoryInputKey(campaign, campaign.projects[0]!, SOURCE),
    signal: new AbortController().signal,
    now: () => AT,
    commit: (c) => h.store.save(c),
  });
  assert.equal(outcome.kind, "SKIPPED_STALE");
  const after = await h.service.load(campaign.autopilotId);
  const consult = after?.projects[0]?.lastSupervisoryConsult;
  assert.equal(consult?.outcome, "SKIPPED");
  assert.equal(consult?.staleStreak, 2, "the streak continues on the same inputKey");
  assert.equal(
    consult?.nextEligibleAt,
    new Date(Date.parse(AT) + 120_000).toISOString(),
    "stale stamp = finishedAt + 60s * 2^(streak-1) (pre-fix: finishedAt, immediately eligible)",
  );
  assert.equal(generateCalls, 0, "the stale consult never reached the provider");

  // tryOpen honours the stamp: inside the window the tick waits on it
  // instead of re-queueing a fresh consult at full heartbeat rate. (The
  // seeded pending decision is reconciled by the tick first, which stamps
  // its own COOLDOWN; either way the tick must wait, not consult.)
  const waiting = await h.service.step(campaign.autopilotId);
  assert.ok(
    waiting?.actions.some(
      (a) => a.includes("waiting for the Director until") || a.includes("backing off"),
    ),
    "the stamped backoff gates re-consult",
  );
});

// ---------------------------------------------------------------------------
// #4 -- legal supervisory wait deadline.
// ---------------------------------------------------------------------------

function waitProject(
  h: ReturnType<typeof makeHarness>,
  autopilotId: string,
  project: { workspaceKey: string; workspacePath: string; projectName: string },
  opts: {
    dependency: "AUTHORITY" | "EXECUTOR" | "VERIFICATION" | "DELIVERY";
    dependencyId: string;
    startedAt: string;
    expiredWaits?: Record<string, number>;
  },
): void {
  seedCampaign(h, {
    autopilotId,
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.expiredSupervisoryWaits = opts.expiredWaits ?? null;
      if (opts.dependency === "EXECUTOR") {
        p.lastExecutorSessionId = opts.dependencyId;
        p.bindingReconciliationStatus = {
          status: "BOUND_ACTIVE",
          sessionId: opts.dependencyId,
          previousSessionId: null,
          reason: "bound in test",
          at: AT,
        };
      }
      p.lastSupervisoryDecision = decisionFor(c, p, {
        action: "WAIT_FOR_DEPENDENCY",
        decisionId: `sup-dec:wait-${opts.dependency.toLowerCase()}`,
        dispatchedActionId: `wait:sup-dec:wait-${opts.dependency.toLowerCase()}`,
        wait: {
          dependency: opts.dependency,
          dependencyId: opts.dependencyId,
          startedAt: opts.startedAt,
          nextEligibleAt: AT,
          completionCondition: "the producer delivers evidence",
        },
      });
    },
  });
}

test("round2 #4: an AUTHORITY wait past its 30min deadline is voided with COOLDOWN backoff and counted", async (t) => {
  const dir = makeTempDir("zaicode-r2-wait-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r4", workspacePath: "/repo/r4", projectName: "R4" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    granted: false,
    // tryOpen's supervisory block requires a Director route (round-1 stall-1 note).
    generateDirectorText: async () => ({ text: "{}" }),
    now: () => new Date("2026-12-01T09:31:00.000Z"),
  });
  waitProject(h, "ap-r4", project, {
    dependency: "AUTHORITY",
    dependencyId: project.workspaceKey,
    startedAt: AT,
  });

  const result = await h.service.step("ap-r4");
  const saved = (await h.service.load("ap-r4"))!.projects[0]!;
  const key = `AUTHORITY:${project.workspaceKey}`;
  assert.equal(
    saved.expiredSupervisoryWaits?.[key],
    1,
    "the expired wait increments the per-dependency attempt counter",
  );
  assert.equal(saved.lastSupervisoryDecision, null, "the expired wait is voided (decision cleared)");
  assert.equal(saved.lastSupervisoryConsult?.outcome, "COOLDOWN");
  assert.equal(
    saved.lastSupervisoryConsult?.nextEligibleAt,
    "2026-12-01T09:32:00.000Z",
    "void carries the consult COOLDOWN backoff (pre-fix: wait polled forever)",
  );
  assert.equal(saved.state, "RUNNING", "first expiry does not park");
  assert.ok(result);
  assert.equal(ZAICODE_DIRECTOR_SUPERVISORY_WAIT_DEADLINE_MS.AUTHORITY, 30 * 60_000);
});

test("round2 #4: three expired waits on the same dependency park BLOCKED", async (t) => {
  const dir = makeTempDir("zaicode-r2-wait-park-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r4b", workspacePath: "/repo/r4b", projectName: "R4B" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    granted: false,
    // tryOpen's supervisory block requires a Director route (round-1 stall-1 note).
    generateDirectorText: async () => ({ text: "{}" }),
    now: () => new Date("2026-12-01T09:31:00.000Z"),
  });
  const key = `AUTHORITY:${project.workspaceKey}`;
  waitProject(h, "ap-r4b", project, {
    dependency: "AUTHORITY",
    dependencyId: project.workspaceKey,
    startedAt: AT,
    expiredWaits: { [key]: 2 },
  });

  await h.service.step("ap-r4b");
  const saved = (await h.service.load("ap-r4b"))!.projects[0]!;
  assert.equal(saved.expiredSupervisoryWaits?.[key], 3);
  assert.equal(saved.state, "BLOCKED", "the third expiry parks (pre-fix: waited forever)");
  assert.equal(saved.stop?.code, "DIRECTOR_MISSION_BLOCKED");
  assert.match(saved.stop?.reason ?? "", /expired 3 supervisory waits/);
});

test("round2 #4: a wait inside its deadline is untouched; VERIFICATION-unassigned still self-heals without counting", async (t) => {
  const dir = makeTempDir("zaicode-r2-wait-live-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r4c", workspacePath: "/repo/r4c", projectName: "R4C" };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    granted: false,
    generateDirectorText: async () => ({ text: "{}" }),
  });
  // Started 10min ago: inside the 30min AUTHORITY deadline. nextEligibleAt
  // is AT so observeSupervisoryWait runs this tick.
  waitProject(h, "ap-r4c", project, {
    dependency: "AUTHORITY",
    dependencyId: project.workspaceKey,
    startedAt: "2026-12-01T08:50:00.000Z",
  });

  const result = await h.service.step("ap-r4c");
  const saved = (await h.service.load("ap-r4c"))!.projects[0]!;
  assert.ok(saved.lastSupervisoryDecision?.wait, "a live wait is not voided");
  assert.equal(saved.expiredSupervisoryWaits ?? null, null, "no expiry counted inside the deadline");
  assert.ok(
    result?.actions.some((a) => a.includes("Director is waiting for the producer delivers evidence")),
    "the tick still reports the live wait",
  );
});

// ---------------------------------------------------------------------------
// #5 -- direct-review not-deliverable loop.
// ---------------------------------------------------------------------------

function defectReport(reviewId: string): string {
  return [
    `# DIRECT REVIEW`,
    ``,
    `- Project: R5 (/repo/r5)`,
    `- Run id: ${reviewId}`,
    `- Focused scope: the add() operator`,
    ``,
    `## CORE-1`,
    `- EVIDENCE: calc.js:1 add() returns a - b`,
    `- DEFECT: add() subtracts`,
    `- REPAIR: return a + b`,
    `- VERIFY: run the regression`,
    ``,
    `CORE_DONE_WHEN: the operator is verified fixed.`,
    `STATUS: AUDIT_CORE: COMPLETE`,
  ].join("\n");
}

test("round2 #5: a not-deliverable direct-review handoff records pendingFeedbackRetry and parks after 3 strikes on the same source", async (t) => {
  const dir = makeTempDir("zaicode-r2-direct-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r5", workspacePath: "/repo/r5", projectName: "R5" };

  let postCalls = 0;
  let nowIso = AT;
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    now: () => new Date(nowIso),
    generateDirectorText: async () => ({
      text: JSON.stringify({
        action: "REQUEST_FOCUSED_VERIFICATION",
        rationale: "verify the add operator",
        evidenceRefs: [],
        verificationScope: "the add() operator in calc.js",
      }),
    }),
    // No session channel answer: delivery refuses retryably every time.
    postDirectorSessionMessage: async (msg) => {
      postCalls += 1;
      void msg;
      return {
        queued: false,
        admissionState: "REJECTED" as const,
        reason: "target queue held",
        pendingInputId: msg.inputId,
        authoritativeCommandId: `cmd-r5-${postCalls}`,
      };
    },
    readDirectReviewReport: async (reviewId) => defectReport(reviewId),
    readDirectReviewRecord: async (reviewId) => ({
      reviewId,
      jobId: `job-${reviewId}`,
      autopilotId: "ap-r5",
      scope: "the add() operator in calc.js",
      sourceIdentity: SOURCE,
    }),
    jobsGet: async () => ({ status: "completed", filesRead: ["calc.js"] }),
  });
  // Loop: consult -> dispatch review -> settle (defects, not deliverable).
  seedCampaign(h, {
    autopilotId: "ap-r5",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.lastExecutorSessionId = "sess-r5";
      p.bindingReconciliationStatus = {
        status: "BOUND_ACTIVE",
        sessionId: "sess-r5",
        previousSessionId: null,
        reason: "bound in test",
        at: AT,
      };
    },
  });

  // Each strike arms the bounded feedback-retry backoff (15s doubling);
  // the re-consult gate waits on it, so the clock must advance past each
  // window for the next review round to run -- exactly the production
  // heartbeat cadence, compressed.
  for (let i = 0; i < 16; i += 1) {
    await h.service.step("ap-r5");
    nowIso = new Date(Date.parse(nowIso) + 61_000).toISOString();
  }

  const saved = (await h.service.load("ap-r5"))!.projects[0]!;
  const retry = saved.pendingFeedbackRetry;
  assert.ok(retry, "the not-deliverable outcome is recorded as pendingFeedbackRetry (pre-fix: silent finish)");
  assert.match(retry!.auditCampaignId, /^direct-review:/, "keyed by the direct-review lane");
  assert.equal(saved.directReviewDeliveryFailures, 3, "three consecutive strikes on the same source");
  assert.equal(saved.state, "BLOCKED", "the third strike parks (pre-fix: re-reviewed forever)");
  assert.equal(saved.stop?.code, "DIRECTOR_MISSION_BLOCKED");
  assert.ok(h.directReviews.length <= 3, `no fourth identical review (dispatched=${h.directReviews.length})`);
});

// ---------------------------------------------------------------------------
// #6 -- fixWithSaipen no-job loop.
// ---------------------------------------------------------------------------

test("round2 #6: fixWithSaipen creating no job backs off durably and parks after 3 attempts", async (t) => {
  const dir = makeTempDir("zaicode-r2-repair-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r6", workspacePath: "/repo/r6", projectName: "R6" };
  let fixCalls = 0;
  let nowIso = AT;
  // Faithful completed-campaign fake (mirrors zaicodeAuditAutopilotService
  // .test's finishCampaign): three valid wave reports, CORE-1 defect, no
  // delivery receipt -- so observeIteration reaches repair() and the fix
  // lane, which creates no job.
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const waveReport = (waveId: string, predecessor?: string): string => {
    const lines = [
      `# AUDIT ${waveId.toUpperCase()}`,
      `Project: R6`,
      `Run: run-r6`,
      ...(predecessor ? [`Predecessor: ${predecessor}`] : []),
      waveId === "core"
        ? `CORE_DONE_WHEN: every finding is complete.`
        : waveId === "second"
          ? `SECOND_WAVE_DONE_WHEN: every finding is complete.`
          : `PERFORMANCE_DONE_WHEN: every finding is complete.`,
    ];
    if (waveId === "core") {
      lines.push(
        `### CORE-1 Something is wrong`,
        `EVIDENCE: a file and a line`,
        `DEFECT: it is broken`,
        `REPAIR: make it work`,
        `VERIFY: a control proves it`,
      );
    } else if (waveId === "second") {
      lines.push(`NO NEW VERIFIED SECOND-WAVE DEFECTS.`);
    } else {
      lines.push(`NO MATERIAL PERFORMANCE/STABILITY FINDINGS.`);
    }
    lines.push(
      waveId === "core"
        ? `STATUS: AUDIT_CORE: COMPLETE`
        : waveId === "second"
          ? `STATUS: SECOND_WAVE: COMPLETE`
          : `STATUS: PERFORMANCE: COMPLETE`,
    );
    return `${lines.join("\n")}\n`;
  };
  const waveIds = ["core", "second", "performance"] as const;
  const reports = new Map<string, string>();
  let predecessor: string | undefined;
  for (const waveId of waveIds) {
    const text = waveReport(waveId, predecessor);
    reports.set(waveId, text);
    predecessor = sha(text);
  }
  const completedCampaign = {
    campaignId: "ac-r6",
    runId: "run-r6",
    status: "complete",
    postAuditPolicy: "REPORTS_ONLY",
    sourceIdentity: SOURCE,
    fixJobId: null,
    delivery: null,
    combined: { file: "__00_AUDIT_ALL_3.md", kind: "combined", sha256: "c".repeat(64), synthesizedAt: AT },
    waves: waveIds.map((waveId) => ({
      waveId,
      status: "complete",
      resultSha256: sha(reports.get(waveId)!),
      findings: waveId === "core" ? 1 : 0,
    })),
  };
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    now: () => new Date(nowIso),
    fixWithSaipen: async (campaignId) => {
      fixCalls += 1;
      return { ...completedCampaign, campaignId, fixJobId: null } as never;
    },
    generate: async () => {
      throw new Error("unused in this test");
    },
    getCampaign: async () => completedCampaign as never,
    readReport: async (_campaignId, waveId) => reports.get(waveId) ?? null,
  });
  seedCampaign(h, {
    autopilotId: "ap-r6",
    projects: [project],
    mutate: (c) => {
      const p = c.projects[0]!;
      p.state = "RUNNING";
      p.iteration = 1;
      p.campaignId = "ac-r6";
      p.runId = "run-r6";
      p.sourceIdentity = SOURCE;
      p.iterations = [
        {
          iteration: 1,
          campaignId: "ac-r6",
          runId: "run-r6",
          sourceIdentity: SOURCE,
          completedSourceIdentity: null,
          startedAt: AT,
          completedAt: null,
          waveArtifacts: {},
          combinedSha256: null,
          findingIds: [],
          remediationJobIds: [],
          remediationApplied: false,
          outcome: "open",
          outcomeCode: null,
          failure: null,
        },
      ];
    },
  });

  // Tick 1: repair runs, fixWithSaipen returns no job -> attempt 1 + backoff.
  await h.service.step("ap-r6");
  let saved = (await h.service.load("ap-r6"))!.projects[0]!;
  assert.equal(fixCalls, 1);
  assert.equal(saved.repairRetry?.attempts, 1, "attempt 1 is durable (pre-fix: looped silently)");
  assert.equal(
    saved.repairRetry?.nextRetryAt,
    "2026-12-01T09:00:15.000Z",
    "backoff reuses directorFeedbackRetryDelayMs(1)",
  );

  // Tick 2 inside the backoff: fix lane is gated, no new call.
  await h.service.step("ap-r6");
  assert.equal(fixCalls, 1, "the durable gate holds inside the backoff window");

  // Advance past attempt 2's backoff (30s), then attempt 3 (60s): park.
  nowIso = "2026-12-01T09:00:16.000Z";
  await h.service.step("ap-r6");
  saved = (await h.service.load("ap-r6"))!.projects[0]!;
  assert.equal(saved.repairRetry?.attempts, 2);
  nowIso = "2026-12-01T09:00:47.000Z";
  await h.service.step("ap-r6");
  saved = (await h.service.load("ap-r6"))!.projects[0]!;
  assert.equal(fixCalls, 3);
  assert.equal(saved.repairRetry?.attempts, 3);
  assert.equal(saved.state, "BLOCKED", "three no-job failures park truthfully (pre-fix: looped forever)");
  assert.ok(
    saved.iterations.some((it) => it.outcome === "failed"),
    "a failed observation records the exhausted repair lane",
  );
});

// ---------------------------------------------------------------------------
// #7 -- audit generation infinite retry.
// ---------------------------------------------------------------------------

test("round2 #7: generation returning null backs off, gates tryOpen, and parks BLOCKED after 5 failures on the same source", async (t) => {
  const dir = makeTempDir("zaicode-r2-gen-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { workspaceKey: "ws-r7", workspacePath: "/repo/r7", projectName: "R7" };
  let generateCalls = 0;
  let nowIso = AT;
  const h = makeHarness({
    rootDir: dir,
    projects: [project],
    now: () => new Date(nowIso),
    generate: async () => {
      generateCalls += 1;
      return null;
    },
  });
  seedCampaign(h, { autopilotId: "ap-r7", projects: [project] });

  // Attempt 1: counted + backed off (pre-fix: every tick retried, no record).
  let result = await h.service.step("ap-r7");
  let saved = (await h.service.load("ap-r7"))!.projects[0]!;
  assert.equal(generateCalls, 1);
  assert.equal(saved.generationFailures, 1);
  assert.equal(saved.generationNextEligibleAt, "2026-12-01T09:00:15.000Z");
  assert.ok(result?.actions.some((a) => a.includes("could not be created")));

  // Inside the cooldown tryOpen gates: no second generation call.
  result = await h.service.step("ap-r7");
  assert.equal(generateCalls, 1, "the cooldown gates re-generation (pre-fix: retried every tick)");
  assert.ok(result?.actions.some((a) => a.includes("cooling down")));

  // Attempts 2..5, advancing the clock past each backoff (15s,30s,60s,120s).
  for (const iso of [
    "2026-12-01T09:00:16.000Z",
    "2026-12-01T09:00:47.000Z",
    "2026-12-01T09:01:48.000Z",
    "2026-12-01T09:03:49.000Z",
  ]) {
    nowIso = iso;
    await h.service.step("ap-r7");
  }
  saved = (await h.service.load("ap-r7"))!.projects[0]!;
  assert.equal(generateCalls, 5);
  assert.equal(saved.generationFailures, 5);
  assert.equal(saved.state, "BLOCKED", "five consecutive failures park (pre-fix: infinite retry)");
  assert.equal(saved.stop?.code, "DIRECTOR_MISSION_BLOCKED");
});

// ---------------------------------------------------------------------------
// #8 -- journal incremental tail-read correctness.
// ---------------------------------------------------------------------------

function journalRecord(i: number): ZaicodeDirectorLifecycleRecord {
  return {
    id: `ev-${i}`,
    key: `key-${i}`,
    at: AT,
    kind: "OPERATOR_REQUESTED_REVIEW",
    project: "R8",
    workspaceKey: "ws-r8",
    state: "READY_FOR_REVIEW",
    stage: null,
    sourceHead: SOURCE,
    modelIdentity: "provider/stub-supervisor",
    policyFingerprint: null,
    sourceOrigin: "remediation",
    evidence: [`event ${i}`],
  } as ZaicodeDirectorLifecycleRecord;
}

test("round2 #8: reconcile after many appends still projects the last-100 events and dedups by key", async (t) => {
  const dir = makeTempDir("zaicode-r2-journal-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => dir });
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-r8",
    operatorActionId: "op-r8",
    mode: "UNTIL_CLEAN",
    directorConfig: directorConfig([
      { workspaceKey: "ws-r8", workspacePath: "/repo/r8", projectName: "R8" },
    ]),
    projects: [{ workspaceKey: "ws-r8", workspacePath: "/repo/r8", projectName: "R8" }],
    now: AT,
  });
  campaign.directorEvents = [];
  campaign.directorEventsTotal = 0;
  store.save(campaign);

  // 250 appends through the store API (advances the incremental cache).
  for (let i = 0; i < 250; i += 1) store.appendDirectorEvent?.("ap-r8", journalRecord(i));
  // Dedup: re-appending an old key is refused.
  store.appendDirectorEvent?.("ap-r8", journalRecord(7));
  assert.equal(store.hasDirectorEventKey?.("ap-r8", "key-7"), true);
  assert.equal(store.hasDirectorEventKey?.("ap-r8", "key-249"), true);

  // A withCampaign acquisition runs reconcile(): journal records missing
  // from the projection are projected (bounded to the active window).
  await store.withCampaign("ap-r8", () => undefined);
  const projected = store.load("ap-r8")!;
  assert.equal(
    projected.directorEvents?.length,
    100,
    "the projection keeps the bounded active window after incremental reconcile",
  );
  assert.equal(projected.directorEvents?.at(-1)?.key, "key-249");
  assert.equal(projected.directorEvents?.at(0)?.key, "key-150");
  // Pre-existing semantics (unchanged by the tail-read): reconcile counts
  // only records it projects into the bounded window, so total = 100 here;
  // the full-history count lives in the journal itself (asserted below).
  assert.equal(projected.directorEventsTotal, 100);

  // Cold full-history read still returns every record.
  assert.equal(store.readDirectorEvents?.("ap-r8").length, 250);

  // Externally appended bytes (another writer / recovery) are picked up
  // incrementally on the next lock acquisition.
  const journalPath = join(dir, "ap-r8", "director-events.ndjson");
  appendFileSync(journalPath, `${JSON.stringify(journalRecord(250))}\n`, "utf8");
  assert.equal(store.hasDirectorEventKey?.("ap-r8", "key-250"), true);
  await store.withCampaign("ap-r8", () => undefined);
  const afterExternal = store.load("ap-r8")!;
  assert.equal(afterExternal.directorEvents?.at(-1)?.key, "key-250");
  assert.equal(afterExternal.directorEvents?.length, 100);

  // A trailing partial line (crash mid-append) is skipped, then completed
  // by the next append and picked up -- crash-recovery semantics preserved.
  mkdirSync(join(dir, "ap-r8"), { recursive: true });
  const partial = JSON.stringify(journalRecord(251));
  appendFileSync(journalPath, partial.slice(0, 40), "utf8");
  await store.withCampaign("ap-r8", () => undefined);
  assert.equal(store.hasDirectorEventKey?.("ap-r8", "key-251"), false, "partial line is not a fact yet");
  appendFileSync(journalPath, `${partial.slice(40)}\n`, "utf8");
  assert.equal(store.hasDirectorEventKey?.("ap-r8", "key-251"), true, "completed line is picked up");
});
