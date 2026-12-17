import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore, ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import { readWorkspaceVerificationReceipt } from "../src/zaicode/zaicodeDirectorVerification.js";
import { evaluateDirectorCriteria } from "../src/zaicode/zaicodeDirectorEvidenceTrust.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotAuditPort,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";

const NOW = "2026-11-22T00:00:00.000Z";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function buildValidWaveReport(input: {
  projectName: string;
  runId: string;
  waveId: "core" | "second" | "performance";
  predecessorSha256?: string;
  findingTicket?: string;
}): string {
  const wave = ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((w) => w.id === input.waveId)!;
  const lines = [
    `# ${input.projectName} -- ${wave.id}`,
    `Project: ${input.projectName}`,
    `Run id: ${input.runId}`,
    ...(input.predecessorSha256 ? [`Predecessor artifact sha256: ${input.predecessorSha256}`] : []),
    `${wave.doneMarker} verified against current source.`,
  ];
  if (input.findingTicket) {
    lines.push(
      `## ${input.findingTicket}`,
      "EVIDENCE: src/bug.ts:1 returns wrong sum",
      "DEFECT: off-by-one bug",
      "REPAIR: return a + b",
      "VERIFY: npm test passes",
    );
  } else {
    lines.push(wave.noFindingsMarker);
  }
  lines.push(wave.terminalLine);
  return lines.join("\n");
}

interface State {
  campaigns: Map<string, ZaicodeAuditCampaign>;
  reports: Map<string, Map<string, string>>;
  generated: ZaicodeAuditCampaign[];
  worked: string[];
  identityByWorkspace: Map<string, string>;
  identity: string;
  jobs: Map<string, { status: string }>;
  fixCallback?: (campaign: ZaicodeAuditCampaign) => void;
  verificationByWorkspace: Map<string, ZaicodeDirectorVerificationReceipt | null>;
}

function completeCampaign(state: State, campaignId: string, options: { coreFinding?: string; deliveredRel?: string } = {}): ZaicodeAuditCampaign {
  const audit = state.campaigns.get(campaignId)!;
  const reportMap = state.reports.get(campaignId)!;
  let pred: string | undefined;
  for (const wave of audit.waves) {
    const body = buildValidWaveReport({
      projectName: audit.projectName,
      runId: audit.runId!,
      waveId: wave.waveId as "core" | "second" | "performance",
      predecessorSha256: pred,
      findingTicket: wave.waveId === "core" ? options.coreFinding : undefined,
    });
    const digest = sha256(body);
    reportMap.set(wave.waveId, body);
    wave.status = "complete";
    wave.jobId = `${campaignId}-${wave.waveId}-job`;
    wave.attempt = 1;
    wave.resultSha256 = digest;
    wave.findings = wave.waveId === "core" && options.coreFinding ? 1 : 0;
    pred = digest;
  }
  audit.status = "complete";
  audit.combined = { file: `${audit.projectName}__00_AUDIT_ALL_3.md`, sha256: sha256(`combined:${campaignId}`), findings: options.coreFinding ? 1 : 0 } as never;
  if (options.deliveredRel) {
    audit.delivery = { state: "delivered", rel: options.deliveredRel, bodySha256: sha256("delivery") } as never;
  }
  return audit;
}

function auditPort(state: State): ZaicodeAuditAutopilotAuditPort {
  return {
    async settle() {},
    async generate(project) {
      const sourceIdentity = state.identityByWorkspace.get(project.workspacePath) ?? state.identity;
      const campaign = {
        schemaVersion: 2,
        campaignId: `camp-${state.generated.length + 1}`,
        profileId: "quick3",
        runId: `run-${state.generated.length + 1}`,
        sourceIdentity,
        projectName: project.projectName,
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath,
        status: "planned",
        createdAt: NOW,
        updatedAt: NOW,
        currentWaveIndex: 0,
        waves: ZAICODE_AUDIT_QUICK3_PROFILE.waves.map((wave) => ({
          waveId: wave.id,
          status: "pending",
          jobId: null,
          reportFile: `${wave.id}.md`,
          resultSha256: null,
          completedAt: null,
          attempt: 0,
          findings: 0,
          rejectReason: null,
        })),
        finalHandoffFile: null,
        combined: null,
        findings: 0,
        fixJobId: null,
        postAuditPolicy: "REPORTS_ONLY",
      } as ZaicodeAuditCampaign;
      state.campaigns.set(campaign.campaignId, campaign);
      state.reports.set(campaign.campaignId, new Map());
      state.generated.push(campaign);
      return campaign;
    },
    async work(campaignId) {
      state.worked.push(campaignId);
      const c = state.campaigns.get(campaignId) ?? null;
      if (c) c.status = "running";
      return c;
    },
    async getCampaign(id) { return state.campaigns.get(id) ?? null; },
    async cancel(id) {
      const c = state.campaigns.get(id) ?? null;
      if (c) c.status = "cancelled";
      return c;
    },
    async retry(id) {
      const c = state.campaigns.get(id) ?? null;
      if (c) {
        c.status = "running";
        const w = c.waves[c.currentWaveIndex];
        if (w) w.attempt = (w.attempt ?? 0) + 1;
      }
      return c;
    },
    async fixWithSaipen(campaignId) {
      const c = state.campaigns.get(campaignId) ?? null;
      if (!c) return null;
      if (!c.fixJobId) {
        c.fixJobId = `fix-${campaignId}`;
        state.jobs.set(c.fixJobId, { status: "running" });
        state.fixCallback?.(c);
      }
      return c;
    },
    async readReport(campaignId, waveId) {
      return state.reports.get(campaignId)?.get(waveId) ?? null;
    },
    async sourceIdentityOf(workspacePath) {
      return state.identityByWorkspace.get(workspacePath) ?? state.identity;
    },
  };
}

function directorConfig(overrides: Partial<ZaicodeDirectorConfig> = {}): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: "provider/model",
    mode: "BOUNDED",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [{
      workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo",
      watching: true, acceptanceCriteria: "",
    }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 3, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
    ...overrides,
  };
}

function harness(options: {
  readGrant?: ZaicodeAuditAutopilotDeps["readGrant"];
  readLayer?: ZaicodeAuditAutopilotDeps["readLayer"];
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "zcode-director-svc-"));
  const state: State = {
    campaigns: new Map(),
    reports: new Map(),
    generated: [],
    worked: [],
    identityByWorkspace: new Map(),
    identity: "git:head-1",
    jobs: new Map(),
    verificationByWorkspace: new Map(),
  };
  const deps: ZaicodeAuditAutopilotDeps = {
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    audit: auditPort(state),
    jobs: { async get(jobId) { return state.jobs.get(jobId) ?? null; } },
    readGrant: options.readGrant ?? (async () => ({ granted: false, detail: "no grant needed for dispatch" })),
    readLayer: options.readLayer ?? (async (_path, _rel, sourceIdentity) => ({
      phase: "unknown", sourceIdentity, detail: "unknown", at: NOW,
    })),
    readVerificationEvidence: async (workspacePath) => state.verificationByWorkspace.get(workspacePath) ?? null,
    // Test-controlled trusted runner: this harness takes the place of the Host
    // that would resolve real execution receipts, so the claim is promoted only
    // here, never inside the production resolver.
    resolveVerificationTrust: async (claim, context) => {
      const matches = Boolean(claim && claim.sourceIdentity === context.sourceIdentity);
      return {
        sourceIdentity: matches ? "VERIFIED" : "UNVERIFIED",
        tests: matches && claim?.testsPassed === true ? "VERIFIED" : claim?.testsPassed === false ? "FAILED" : "UNVERIFIED",
        build: matches && claim?.buildMatches === true ? "VERIFIED" : claim?.buildMatches === false ? "FAILED" : "UNVERIFIED",
        packagedAcceptance:
          claim?.packagedAcceptanceRequired !== true
            ? "NOT_APPLICABLE"
            : claim.packagedAcceptancePassed === true
              ? "VERIFIED"
              : "UNVERIFIED",
        ticketTerminal: matches && claim?.ticketTerminal === true ? "VERIFIED" : "UNAVAILABLE",
        criteria: evaluateDirectorCriteria(context.requiredCriteria ?? [], matches ? claim?.verifiedCriteria : []),
        notes: ["controlled trusted runner"],
      };
    },
    now: () => new Date(NOW),
  };
  return { service: new ZaicodeAuditAutopilotService(deps), state, deps, root };
}

const EVENT = {
  eventId: "job-1",
  at: NOW,
  kind: "TICKET_TERMINAL" as const,
  workspaceKey: "wk",
  sourceIdentity: "git:head-1",
  evidence: ["job job-1 succeeded"],
};

async function start(h: ReturnType<typeof harness>): Promise<ZaicodeAuditAutopilotCampaign> {
  return h.service.start({
    operatorActionId: "director-integration",
    mode: "BOUNDED",
    maxIterations: 3,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    directorConfig: directorConfig(),
  });
}

test("T2/T3: ten terminal events reach the service and admit exactly one durable review", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await start(h);
  const results: boolean[] = [];
  for (let index = 0; index < 10; index += 1) {
    const result = await h.service.admitDirectorLifecycle(campaign.autopilotId, EVENT);
    results.push(result.admitted);
  }
  assert.equal(results.filter(Boolean).length, 1);
  const persisted = (await h.service.load(campaign.autopilotId))!;
  assert.equal(persisted.directorEvents?.length, 1);
  assert.equal(persisted.directorEvents?.[0]?.kind, "TICKET_TERMINAL");
});

test("D6: onDidChange fires only after a durable campaign write", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await start(h);
  const changes: string[] = [];
  // The page subscribes to the same service instance that performs writes.
  // start() already fired before this subscription, so only the admission
  // notification below can appear here.
  const subscription = h.service.onDidChange((change) => changes.push(change.autopilotId));
  await h.service.admitDirectorLifecycle(campaign.autopilotId, EVENT);
  await h.service.admitDirectorLifecycle(campaign.autopilotId, EVENT);
  assert.deepEqual(changes, [campaign.autopilotId], "only the admitted durable write notifies");
  subscription.dispose();
});

test("D4/R9/R10: budget accounts 3 per-wave calls per Quick3 iteration, persists reservations across restart, and stops durably at limit", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await start(h);
  const initial = (await h.service.load(campaign.autopilotId))!;
  // One Quick3 iteration reserves 3 wave model dispatches, tracked separately from auditIterationsOpened.
  assert.equal(initial.directorBudget?.auditIterationsOpened, 1);
  assert.equal(initial.directorBudget?.modelDispatchesReserved, 3);
  assert.equal(initial.directorBudget?.modelCallsUsed, 3);
  assert.equal(initial.directorBudget?.modelCallLimit, 9);

  // R10: Restart preserves reservations and does not double-charge or zero out budget.
  const restarted = new ZaicodeAuditAutopilotService(h.deps);
  const afterRestart = (await restarted.load(campaign.autopilotId))!;
  assert.equal(afterRestart.directorBudget?.modelDispatchesReserved, 3);
  assert.equal(afterRestart.directorBudget?.modelCallsUsed, 3);

  // Settle camp-1 clean, then exhaust budget to 7/9 (< 3 needed for next Quick3) -> next dispatch stops durably (MODEL_CALL_LIMIT).
  completeCampaign(h.state, "camp-1");
  const exhausted = {
    ...afterRestart,
    directorBudget: {
      ...afterRestart.directorBudget!,
      modelCallsUsed: 7,
      modelDispatchesCompleted: 7,
      modelDispatchesReserved: 0,
      reservations: [{
        reservationKey: "pre-spent",
        auditCampaignId: "camp-0",
        workspaceKey: "wk",
        reservedCalls: 0,
        completedCalls: 7,
        status: "settled" as const,
        reservedAt: NOW,
        settledAt: NOW,
      }],
    },
  };
  h.deps.store.save(exhausted);
  const generatedBefore = h.state.generated.length;
  await restarted.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, generatedBefore, "no paid Quick3 dispatch when remaining calls < 3");
  const stopped = (await restarted.load(campaign.autopilotId))!;
  assert.equal(stopped.state, "STOPPED");
  assert.equal(stopped.directorStopReason, "MODEL_CALL_LIMIT");
});

test("T16: a restart keeps the admitted event and the budget counters", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await start(h);
  await h.service.admitDirectorLifecycle(campaign.autopilotId, EVENT);
  const restarted = new ZaicodeAuditAutopilotService(h.deps);
  const again = await restarted.admitDirectorLifecycle(campaign.autopilotId, EVENT);
  assert.equal(again.admitted, false);
  const persisted = (await restarted.load(campaign.autopilotId))!;
  assert.equal(persisted.directorEvents?.length, 1);
  assert.equal(persisted.directorBudget?.modelCallLimit, 9);
});

test("R2/D2: admitted completion event transitions a finished CLEAN_VERIFIED project to RUNNING and step() opens a new Quick3 audit", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "r2-reopen",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    directorConfig: directorConfig({ mode: "UNTIL_CLEAN", budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null } }),
  });

  // Converge first cycle (2 clean audit-only passes -> CLEAN_VERIFIED).
  completeCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);
  completeCampaign(h.state, "camp-2");
  await h.service.step(campaign.autopilotId);
  const converged = (await h.service.load(campaign.autopilotId))!;
  assert.equal(converged.state, "CLEAN_VERIFIED");
  assert.equal(h.state.generated.length, 2);

  // New verified completion event arrives on a new source head -> MUST reopen project and open camp-3!
  h.state.identity = "git:head-2";
  const admission = await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    eventId: "ticket-T-600",
    at: "2026-11-22T01:00:00.000Z",
    kind: "TICKET_TERMINAL",
    workspaceKey: "wk",
    sourceIdentity: "git:head-2",
    ticketId: "T-600",
    evidence: ["SAIPEN ticket T-600 DONE"],
  });
  assert.equal(admission.admitted, true);
  assert.equal(admission.scheduledReview, true);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 3, "step() must open a real new Quick3 audit job");
  assert.equal(h.state.worked.includes("camp-3"), true);
});

test("R4: PAUSED and STOPPED campaigns refuse admission and never dispatch", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await start(h);
  await h.service.pause(campaign.autopilotId);
  const pausedAdm = await h.service.admitDirectorLifecycle(campaign.autopilotId, EVENT);
  assert.equal(pausedAdm.admitted, false);
  await h.service.stop(campaign.autopilotId, "operator stop");
  const stoppedAdm = await h.service.admitDirectorLifecycle(campaign.autopilotId, { ...EVENT, eventId: "job-2" });
  assert.equal(stoppedAdm.admitted, false);
});

test("R6/R7/R17/R18: multi-project closed-loop remediation (Project A repaired + verified CLEAN_VERIFIED; Project B hard-wait BLOCKED without interrupting A)", async (t) => {
  const h = harness({
    readGrant: async (workspacePath) =>
      workspacePath === "/repo-a"
        ? {
            granted: true,
            detail: "SAIPEN standing grant active",
            grant: {
              authoritySource: "E-9494",
              scope: "goal_complete",
              goalIngress: "goal-0f1e92d1031c9389",
              checkpointDue: false,
              detail: "authorized",
            },
          }
        : { granted: false, detail: "SAIPEN hard-wait: operator authorization required" },
    readLayer: async (_path, _rel, sourceIdentity) => ({
      phase: "closed",
      sourceIdentity,
      detail: "executor closed layer",
      at: NOW,
    }),
  });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  h.state.identityByWorkspace.set("/repo-a", "git:a-buggy");
  h.state.identityByWorkspace.set("/repo-b", "git:b-blocked");

  const multiConfig = directorConfig({
    mode: "UNTIL_CLEAN",
    budgets: { auditDepth: "deep", maxConcurrency: 2, maxIterations: null, maxModelCalls: 30, costCeiling: null },
    projects: [
      { workspaceKey: "wk-a", workspacePath: "/repo-a", projectName: "ProjectA", watching: true, acceptanceCriteria: "unit tests pass" },
      { workspaceKey: "wk-b", workspacePath: "/repo-b", projectName: "ProjectB", watching: true, acceptanceCriteria: "" },
    ],
  });
  const campaign = await h.service.start({
    operatorActionId: "multi-night-shift",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wk-a", workspacePath: "/repo-a", projectName: "ProjectA" },
      { workspaceKey: "wk-b", workspacePath: "/repo-b", projectName: "ProjectB" },
    ],
    directorConfig: multiConfig,
  });

  // Both projects open initial Quick3 audits under maxConcurrency=2 (6 calls reserved).
  assert.equal(h.state.generated.length, 2);
  const campA1 = h.state.generated.find((c) => c.workspaceKey === "wk-a")!;
  const campB1 = h.state.generated.find((c) => c.workspaceKey === "wk-b")!;

  // Both find defects. Project A has grant -> safe delivery to SAIPEN inbox (R17: WAITING_EXECUTOR, no interruption).
  // Project B has NO grant (hard-wait) -> WAITING_AUTHORIZATION without forged ingress or fix dispatch!
  completeCampaign(h.state, campA1.campaignId, { coreFinding: "CORE-1 off-by-one bug", deliveredRel: ".saipen/audit/a1.md" });
  completeCampaign(h.state, campB1.campaignId, { coreFinding: "CORE-1 auth defect" });
  await h.service.step(campaign.autopilotId);

  let live = (await h.service.load(campaign.autopilotId))!;
  assert.equal(live.projects.find((p) => p.workspaceKey === "wk-a")?.state, "WAITING_EXECUTOR", "R17: A defers cleanly to executor");
  assert.equal(
    live.projects.find((p) => p.workspaceKey === "wk-b")?.state,
    "WAITING_AUTHORIZATION",
    "Project B waits honestly for the authority it lacks",
  );
  assert.equal(h.state.jobs.size, 0, "no unauthorized fix job created for B and no duplicate fix job for delivered A");

  // Executor repairs Project A and moves source identity; step() opens re-audit campA2.
  h.state.identityByWorkspace.set("/repo-a", "git:a-fixed");
  await h.service.step(campaign.autopilotId);
  const campA2 = h.state.generated.find((c) => c.workspaceKey === "wk-a" && c.campaignId !== campA1.campaignId)!;
  assert.ok(campA2, "Project A opens re-audit while Project B keeps waiting for authority");
  completeCampaign(h.state, campA2.campaignId);
  await h.service.step(campaign.autopilotId);

  // Second clean pass on git:a-fixed, FIRST WITHOUT verification receipt -> R6 refuses CLEAN_VERIFIED!
  const campA3 = h.state.generated.filter((c) => c.workspaceKey === "wk-a").at(-1)!;
  assert.notEqual(campA3.runId, campA2.runId);
  completeCampaign(h.state, campA3.campaignId);

  // Provide matching test+criteria verification receipt -> R7 accepts CLEAN_VERIFIED!
  h.state.verificationByWorkspace.set("/repo-a", {
    sourceIdentity: "git:a-fixed",
    workType: "IMPLEMENTATION_WORK",
    testsPassed: true,
    testReceiptRef: "vitest:pass:1/1",
    buildMatches: true,
    ticketTerminal: true,
    verifiedCriteria: ["unit tests pass"],
    provenance: ["node --test pass on git:a-fixed"],
  });
  await h.service.step(campaign.autopilotId);

  live = (await h.service.load(campaign.autopilotId))!;
  const projA = live.projects.find((p) => p.workspaceKey === "wk-a")!;
  const projB = live.projects.find((p) => p.workspaceKey === "wk-b")!;
  assert.equal(projA.state, "CLEAN_VERIFIED");
  assert.equal(projA.directorConclusionStatus, "CLEAN_VERIFIED");
  assert.equal(projB.state, "WAITING_AUTHORIZATION");
  assert.equal(projB.directorLifecycle?.blockerCode, "AUTHORITY_REQUIRED");
  assert.match(projB.directorLifecycle?.detail ?? "", /operator authorization required/);
});

test("R6/D3 integration: two clean post-remediation passes WITHOUT passing test receipt downgrade CLEAN_VERIFIED to BLOCKED (VERIFICATION_PENDING)", async (t) => {
  const h = harness({
    readGrant: async () => ({
      granted: true,
      detail: "ok",
      grant: { authoritySource: "E-9494", scope: "goal_complete", goalIngress: "goal-0f1e92d1031c9389", checkpointDue: false, detail: "ok" },
    }),
  });
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  h.state.fixCallback = (audit) => {
    h.state.jobs.set(audit.fixJobId!, { status: "completed" });
    h.state.identity = "git:head-fixed";
  };
  const campaign = await h.service.start({
    operatorActionId: "r6-unverified",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    directorConfig: directorConfig({ mode: "UNTIL_CLEAN", budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null } }),
  });

  completeCampaign(h.state, "camp-1", { coreFinding: "CORE-1 defect" });
  await h.service.step(campaign.autopilotId); // runs fix + opens camp-2
  completeCampaign(h.state, "camp-2");
  await h.service.step(campaign.autopilotId); // clean 1 + opens camp-3
  completeCampaign(h.state, "camp-3");
  // Intentionally NO verification receipt recorded -> must NOT accept CLEAN_VERIFIED!
  await h.service.step(campaign.autopilotId);

  const after = (await h.service.load(campaign.autopilotId))!;
  assert.equal(after.projects[0]?.directorConclusionStatus, "VERIFICATION_PENDING");
  assert.equal(after.projects[0]?.state, "BLOCKED");
});

test("P1: campaign.directorEvents stays bounded while full NDJSON history preserves O(1) dedup across restarts", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await start(h);
  const total = ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT + 35;
  for (let i = 0; i < total; i += 1) {
    const res = await h.service.admitDirectorLifecycle(campaign.autopilotId, {
      ...EVENT,
      eventId: `ev-${i}`,
    });
    assert.equal(res.admitted, true);
  }
  const persisted = (await h.service.load(campaign.autopilotId))!;
  assert.equal(persisted.directorEvents?.length, ZAICODE_DIRECTOR_ACTIVE_EVENT_LIMIT);
  assert.equal(persisted.directorEventsTotal, total);
  assert.equal(h.deps.store.readDirectorEvents?.(campaign.autopilotId).length, total);

  // Restart with a fresh store instance (cold key index) and replay ev-0 (trimmed from campaign.json!).
  const coldStore = createZaicodeAuditAutopilotStore({ rootDir: () => h.root });
  const coldService = new ZaicodeAuditAutopilotService({ ...h.deps, store: coldStore });
  const replayFirst = await coldService.admitDirectorLifecycle(campaign.autopilotId, {
    ...EVENT,
    eventId: "ev-0",
  });
  assert.equal(replayFirst.admitted, false, "trimmed event key must still dedup after restart");
});

test("D3 host receipt reader: fails closed on missing, stale, or provenance-less receipts and returns exact matching receipts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zaicode-director-verify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await readWorkspaceVerificationReceipt(dir, "git:head-2"), null);

  const zaicodeDir = join(dir, ".zaicode");
  mkdirSync(zaicodeDir, { recursive: true });
  const file = join(zaicodeDir, "director-verification.json");

  // Stale source identity -> ignored (null).
  writeFileSync(
    file,
    JSON.stringify({
      sourceIdentity: "git:head-1",
      testsPassed: true,
      recordedAt: "2026-11-22T00:00:00.000Z",
      provenance: ["node --test pass"],
    }),
  );
  assert.equal(await readWorkspaceVerificationReceipt(dir, "git:head-2"), null);

  // Empty provenance -> rejected (null).
  writeFileSync(
    file,
    JSON.stringify({
      sourceIdentity: "git:head-2",
      testsPassed: true,
      recordedAt: "2026-11-22T00:00:00.000Z",
      provenance: [],
    }),
  );
  assert.equal(await readWorkspaceVerificationReceipt(dir, "git:head-2"), null);

  // Matching source identity + explicit provenance -> returned faithfully without inventing extra booleans.
  writeFileSync(
    file,
    JSON.stringify({
      sourceIdentity: "git:head-2",
      workType: "IMPLEMENTATION_WORK",
      testsPassed: true,
      recordedAt: "2026-11-22T00:05:00.000Z",
      provenance: ["node --test calc.test.mjs -> exit 0"],
    }),
  );
  const loaded = await readWorkspaceVerificationReceipt(dir, "git:head-2");
  assert.equal(loaded?.testsPassed, true);
  assert.equal(loaded?.workType, "IMPLEMENTATION_WORK");
  assert.equal(loaded?.buildMatches, null);
  assert.equal(loaded?.ticketTerminal, null);
  assert.deepEqual(loaded?.provenance, ["node --test calc.test.mjs -> exit 0"]);
});
