import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  zaicodeAuditAutopilotWatchable,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditCampaign,
  type ZaicodeAuditCampaignWaveState,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotAuditPort,
  type ZaicodeAuditAutopilotDeps,
} from "../src/zaicode/zaicodeAuditAutopilotService.js";

/**
 * The autopilot's orchestration, against a fake audit port and REAL report
 * text: the gate is what decides whether an iteration was an audit at all, so a
 * fixture that is merely shaped like a report would prove nothing.
 */

const NOW = "2026-10-24T00:00:00.000Z";
const PROJECT = "Repo";
const GRANT = {
  authoritySource: "E-6774",
  scope: "continuous_maintenance",
  until: "budget",
  goalIngress: "goal-0123456789abcdef",
  projects: ["wk"],
  issuedAt: NOW,
};

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** A complete, gate-valid wave report for the profile's own wave. */
function reportFor(
  waveId: string,
  runId: string,
  findings: readonly string[],
  predecessor?: string,
  projectName: string = PROJECT,
): string {
  const wave = ZAICODE_AUDIT_QUICK3_PROFILE.waves.find((entry) => entry.id === waveId)!;
  const body: string[] = [`# AUDIT ${waveId.toUpperCase()}`, `Project: ${projectName}`, `Run: ${runId}`];
  if (predecessor) body.push(`Predecessor: ${predecessor}`);
  body.push(`${wave.doneMarker} every finding is complete.`);
  for (const ticket of findings) {
    body.push(`### ${ticket} Something is wrong`);
    body.push("EVIDENCE: a file and a line");
    body.push(wave.id === "performance" ? "ISSUE: it is slow" : "DEFECT: it is broken");
    body.push(wave.id === "performance" ? "OPTIMIZE: make it faster" : "REPAIR: make it work");
    if (wave.id === "performance") body.push("GUARDRAIL: measure it stays fast");
    if (wave.classifications) body.push(`CLASSIFICATION: ${wave.classifications[0]}`);
    body.push("VERIFY: a control proves it");
  }
  if (findings.length === 0) body.push(wave.noFindingsMarker);
  body.push(wave.terminalLine);
  return `${body.join("\n")}\n`;
}

interface GrantAnswer {
  granted: boolean;
  detail: string;
  grant?: {
    authoritySource: string;
    scope: "goal_complete" | "continuous_maintenance";
    goalIngress: string;
    checkpointDue: boolean;
    detail: string;
  };
}

interface FakeState {
  campaigns: Map<string, ZaicodeAuditCampaign>;
  /** waveId -> report text, per campaign */
  reports: Map<string, Map<string, string>>;
  jobs: Map<string, string>;
  generated: ZaicodeAuditCampaign[];
  generatedOptions: {
    modelPolicy?: unknown;
    directorPrompt?: { text: string; binding: { fingerprint: string } };
    strategyDirective?: string;
  }[];
  fixes: string[];
  retries: string[];
  workCalls: string[];
  settleCalls: number;
  identity: string;
  failGenerate?: boolean;
  refuseCancel?: boolean;
  grantAnswer?: GrantAnswer;
  /**
   * A per-directory answer, exactly what the real launcher produces: SAIPEN is
   * asked about a path and its answer covers that path only. When set, it wins
   * over `grantAnswer` so a test can model one project being granted while
   * another in the same campaign is not.
   */
  grantAnswers?: Record<string, GrantAnswer>;
  grantReads: string[];
  /**
   * What SAIPEN's inbox answers for a published layer. Defaults to `unknown`,
   * which is what a launcher that did not answer looks like -- and the reason
   * every test has to state its phase explicitly rather than inherit "closed".
   */
  layerPhase?: "pending" | "working" | "closed" | "unknown";
  layerWorkRef?: string | null;
  layerReads: { layerRel: string; sourceIdentity: string }[];
  directorDeliveries?: { sessionId: string; text: string }[];
}

function fakeAudit(state: FakeState): ZaicodeAuditAutopilotAuditPort {
  return {
    async settle() {
      state.settleCalls += 1;
    },
    async generate(project, options) {
      if (state.failGenerate) return null;
      const runId = `run-${state.generated.length + 1}`;
      const campaign: ZaicodeAuditCampaign = {
        schemaVersion: 2,
        campaignId: `camp-${state.generated.length + 1}`,
        profileId: "quick3",
        runId,
        sourceIdentity: state.identity,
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
      if (options?.modelPolicy) campaign.modelPolicy = options.modelPolicy;
      if (options?.directorPrompt) campaign.directorPrompt = options.directorPrompt;
      if (options?.strategyDirective) campaign.strategyDirective = options.strategyDirective;
      state.campaigns.set(campaign.campaignId, campaign);
      state.reports.set(campaign.campaignId, new Map());
      state.generated.push(campaign);
      state.generatedOptions.push(options ?? {});
      return campaign;
    },
    async work(campaignId) {
      state.workCalls.push(campaignId);
      return state.campaigns.get(campaignId) ?? null;
    },
    async getCampaign(campaignId) {
      return state.campaigns.get(campaignId) ?? null;
    },
    async cancel(campaignId) {
      const campaign = state.campaigns.get(campaignId);
      if (!campaign) return null;
      if (state.refuseCancel) return campaign;
      campaign.status = "cancelled";
      return campaign;
    },
    async fixWithSaipen(campaignId) {
      state.fixes.push(campaignId);
      const campaign = state.campaigns.get(campaignId);
      if (!campaign) return null;
      // Idempotent like the real service: the existing fix job is reused, so a
      // restart cannot create a second one and cannot restart a finished one.
      if (campaign.fixJobId) return campaign;
      const jobId = `fix-${campaignId}`;
      state.jobs.set(jobId, "running");
      campaign.fixJobId = jobId;
      return campaign;
    },
    async retry(campaignId) {
      // Mirrors the real service: only a blocked campaign is re-dispatched, and
      // the retry REPLACES the attempt at the same wave index.
      const campaign = state.campaigns.get(campaignId);
      if (!campaign || campaign.status !== "blocked") return campaign ?? null;
      state.retries.push(campaignId);
      const stuck = campaign.waves[campaign.currentWaveIndex]!;
      stuck.status = "pending";
      stuck.jobId = null;
      stuck.rejectReason = null;
      stuck.attempt = (stuck.attempt ?? 0) + 1;
      campaign.status = "running";
      return campaign;
    },
    async readReport(campaignId, waveId) {
      return state.reports.get(campaignId)?.get(waveId) ?? null;
    },
    async sourceIdentityOf() {
      return state.identity;
    },
  };
}

/** Mark a campaign complete with real reports, exactly as the audit service would. */
function finishCampaign(
  state: FakeState,
  campaignId: string,
  findings: { core?: string[]; second?: string[]; performance?: string[] } = {},
  projectName?: string,
): void {
  const campaign = state.campaigns.get(campaignId)!;
  const reports = state.reports.get(campaignId)!;
  let predecessor: string | undefined;
  campaign.waves = campaign.waves.map((wave: ZaicodeAuditCampaignWaveState) => {
    const tickets = findings[wave.waveId as keyof typeof findings] ?? [];
    const text = reportFor(wave.waveId, campaign.runId!, tickets, predecessor, projectName);
    reports.set(wave.waveId, text);
    predecessor = sha(text);
    return {
      ...wave,
      status: "complete" as const,
      resultSha256: sha(text),
      completedAt: NOW,
      findings: tickets.length,
    };
  });
  campaign.status = "complete";
  campaign.waves.forEach(() => undefined);
  campaign.combined = {
    file: "__00_AUDIT_ALL_3.md",
    kind: "combined",
    sha256: "c".repeat(64),
    synthesizedAt: NOW,
  };
}

interface Harness {
  service: ZaicodeAuditAutopilotService;
  state: FakeState;
  deps: ZaicodeAuditAutopilotDeps;
  root: string;
}

function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "zcode-autopilot-"));
  const state: FakeState = {
    campaigns: new Map(),
    reports: new Map(),
    jobs: new Map(),
    generated: [],
    generatedOptions: [],
    fixes: [],
    retries: [],
    workCalls: [],
    settleCalls: 0,
    identity: "git:aaa:1111",
    layerPhase: "unknown",
    layerWorkRef: null,
    layerReads: [],
    grantReads: [],
  };
  const deps: ZaicodeAuditAutopilotDeps = {
    store: createZaicodeAuditAutopilotStore({ rootDir: () => root }),
    audit: fakeAudit(state),
    jobs: {
      async get(jobId) {
        const status = state.jobs.get(jobId);
        return status ? { status } : null;
      },
    },
    readGrant: async (workspacePath: string) => {
      state.grantReads.push(workspacePath);
      const perPath = state.grantAnswers?.[workspacePath];
      if (perPath) return perPath;
      return state.grantAnswer ?? { granted: false, detail: "no grant" };
    },
    // The real reader is a read-only launcher call; its OBSERVABLE behaviour for
    // this driver is the phase it reports, so the fake answers in the same
    // vocabulary and the driver's own rules stay under test.
    readLayer: async (_path, layerRel, sourceIdentity) => {
      state.layerReads.push({ layerRel, sourceIdentity });
      return {
        phase: state.layerPhase ?? "unknown",
        sourceIdentity,
        detail: `fake layer ${state.layerPhase ?? "unknown"}`,
        at: NOW,
      };
    },
    resolveDirectorSession: async () => ({
      status: "RESOLVED" as const,
      workspaceIdentity: "wk",
      sessionId: "executor-session-1",
      executorIdentity: "agent-1",
      goalGeneration: "goal-1",
      relatedWorkId: "CORE-1",
      resolutionSource: "work_executor_session" as const,
    }),
    postDirectorSessionMessage: async (message) => {
      state.directorDeliveries ??= [];
      state.directorDeliveries.push({ sessionId: message.sessionId, text: message.text });
      return { queued: true, admissionState: "ADMITTED" as const, authoritativeCommandId: "cmd-1" };
    },
    now: () => new Date(NOW),
  };
  return { service: new ZaicodeAuditAutopilotService(deps), state, deps, root };
}

/**
 * Start a campaign and, when `authorized`, cover it the only way authority can
 * arrive: a SAIPEN answer read by `refreshGrant`. The start request carries no
 * grant field at all, so a test cannot accidentally prove the caller can grant
 * itself authority.
 */
async function started(h: Harness, authorized = true): Promise<ZaicodeAuditAutopilotCampaign> {
  const campaign = await h.service.start({
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  if (authorized) {
    h.state.grantAnswer = {
      granted: true,
      detail: "SAIPEN verified a persistent operator grant",
      grant: {
        authoritySource: "E-6774",
        scope: "continuous_maintenance",
        goalIngress: "goal-0123456789abcdef",
        checkpointDue: false,
        detail: "SAIPEN verified a persistent operator grant",
      },
    };
    await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");
  }
  // refreshGrant persists, so the pre-refresh object is stale by design.
  return (await h.service.load(campaign.autopilotId))!;
}

test("A. one Start opens exactly one Quick3 iteration and works it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);

  assert.equal(h.state.generated.length, 1);
  assert.equal(h.state.workCalls.length, 1);
  // Reload: step() persists a new record, so the object returned by start()
  // is the pre-step snapshot and must not be read as current state.
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.iteration, 1);
  assert.equal(project.campaignId, "camp-1");
  assert.equal(project.sourceIdentity, "git:aaa:1111");
});

test("A1. Director model override and frozen prompt reach the existing Quick3 campaign", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "BOUNDED",
    policy: { kind: "custom", text: "Check the published acceptance criteria.", version: "custom-1" },
    modelPolicy: {
      projectModelIds: { wk: "provider/project-model" },
      reasoningEffort: null,
      fallback: { mode: "fallback", modelId: "provider/fallback-model" },
    },
    projects: [{
      workspaceKey: "wk",
      workspacePath: "/repo",
      projectName: PROJECT,
      watching: true,
      acceptanceCriteria: "The selected project criteria pass.",
    }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 2, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: false,
      onTicketCompleted: false,
      onExecutorHandback: false,
      manualReaudit: true,
    },
  };
  const campaign = await h.service.start({
    operatorActionId: "director-op-1",
    mode: "BOUNDED",
    maxIterations: 2,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig,
  });

  const audit = h.state.generated[0]!;
  const options = h.state.generatedOptions[0]!;
  assert.equal((await h.service.load(campaign.autopilotId))?.directorConfig?.modelId, "provider/default-model");
  assert.deepEqual(options.modelPolicy, {
    defaultModel: "provider/project-model",
    allowFallback: true,
    fallbackModel: "provider/fallback-model",
  });
  assert.ok(audit.directorPrompt?.text.includes("IMMUTABLE DIRECTOR SAFETY & EVIDENCE CONTRACT"));
  assert.ok(audit.directorPrompt?.text.includes("Check the published acceptance criteria."));
  assert.ok(audit.directorPrompt?.text.includes("The selected project criteria pass."));
  assert.equal(
    audit.directorPrompt?.binding.fingerprint,
    createHash("sha256").update(audit.directorPrompt?.text ?? "", "utf8").digest("hex"),
  );
});

test("A1b. Director concurrency cap limits first dispatch and settings update persists", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const peer = { workspaceKey: "wk-peer", workspacePath: "/peer", projectName: "Peer" };
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "BOUNDED",
    policy: { kind: "custom", text: "Inspect each project carefully.", version: "custom-1" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" },
      { ...peer, watching: true, acceptanceCriteria: "" },
    ],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 2, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: false,
      onTicketCompleted: false,
      onExecutorHandback: false,
      manualReaudit: true,
    },
  };
  const campaign = await h.service.start({
    operatorActionId: "director-op-concurrency",
    mode: "BOUNDED",
    maxIterations: 2,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }, peer],
    directorConfig,
  });

  assert.equal(h.state.generated.length, 1, "the first step respects maxConcurrency too");
  assert.equal((await h.service.load(campaign.autopilotId))?.projects[1]?.campaignId, null);
  const changed = {
    ...directorConfig,
    policy: { kind: "custom" as const, text: "Use the refreshed criteria next time.", version: "custom-1" },
    budgets: { ...directorConfig.budgets, maxConcurrency: 2 },
  };
  const updated = await h.service.updateDirectorConfig(campaign.autopilotId, changed);
  assert.equal(updated?.directorConfig?.budgets.maxConcurrency, 2);
  assert.equal(updated?.directorConfig?.policy.kind, "custom");
  assert.equal((await h.service.load(campaign.autopilotId))?.directorConfig?.policy.kind, "custom");
});

test("A2. Director Start refuses a missing model when fallback is disabled", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: null,
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: { onGoalVerifiedComplete: false, onTicketCompleted: false, onExecutorHandback: false, manualReaudit: true },
  };
  await assert.rejects(h.service.start({
    operatorActionId: "director-op-no-model",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig,
  }), /no selected, fail-closed model/);
  assert.equal(h.state.generated.length, 0);
});

test("B. a second tick never dispatches a duplicate audit for the same iteration", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);

  assert.equal(h.state.generated.length, 1, "the open iteration must not be re-dispatched");
});

test("C. a restart resumes from the store instead of starting over", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);

  // A fresh service over the same directory is exactly what a host restart is.
  const restarted = new ZaicodeAuditAutopilotService(h.deps);
  await restarted.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 1);
  const reloaded = await restarted.load(campaign.autopilotId);
  assert.equal(reloaded?.projects[0]!.iteration, 1);
});

test("D. a clean audit is recorded, and a second clean audit converges", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);

  let project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.consecutiveClean, 1);
  assert.equal(project.state, "RUNNING");

  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 2, "the second iteration is a fresh campaign");
  finishCampaign(h.state, "camp-2");
  await h.service.step(campaign.autopilotId);

  project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.consecutiveClean, 2);
  assert.equal(project.state, "CLEAN_VERIFIED");
});

test("D1. source drift during Quick3 blocks its verdict before convergence", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  finishCampaign(h.state, "camp-1");
  h.state.identity = "git:bbb:2222";
  const result = await h.service.step(campaign.autopilotId);
  const current = await h.service.load(campaign.autopilotId);

  assert.equal(current?.projects[0]?.state, "BLOCKED");
  assert.equal(current?.projects[0]?.stop?.code, "SOURCE_DRIFT");
  assert.equal(current?.projects[0]?.consecutiveClean, 0);
  assert.equal(h.state.generated.length, 1, "stale audit findings never dispatch repair or another audit");
  assert.ok(result?.actions.some((action) => action.includes("source identity changed during the audit")));
});

test("E. findings dispatch exactly one repair and never count as clean", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  assert.deepEqual(h.state.fixes, ["camp-1"]);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.consecutiveClean, 0);
  assert.equal(project.findings.length, 1);
  assert.equal(project.findings[0]!.id, "core:CORE-1");
  // The repair job is still running, so the iteration stays open.
  assert.equal(project.campaignId, "camp-1");
});

test("E2. Director findings reach the authoritative executor automatically on repair", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "director-op",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig: {
      enabled: true,
      modelId: "provider/model",
      mode: "UNTIL_CLEAN",
      policy: { kind: "default", version: "1.0.0" },
      modelPolicy: {
        projectModelIds: {},
        reasoningEffort: null,
        fallback: { mode: "fail_closed", modelId: null },
      },
      projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" }],
      budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 2, costCeiling: null },
      triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
    },
  });
  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-6774",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "SAIPEN verified a persistent operator grant",
    },
  };
  await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  assert.equal(h.state.directorDeliveries?.length, 1, "A3 delivered one Director finding automatically");
  const delivery = h.state.directorDeliveries![0]!;
  assert.equal(delivery.sessionId, "executor-session-1");
  assert.match(delivery.text, /AI Director · Independent Audit/);
  assert.match(delivery.text, /CORE-1/);
  // T43: the session holds the handoff, so a fix job would be a second writer.
  assert.deepEqual(h.state.fixes, [], "no second implementer beside the executor session");
  const waiting = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(waiting.state, "WAITING_EXECUTOR");
  assert.match(waiting.executorWait!.layerRel, /^session-handoff:/);
  assert.equal(waiting.directorLifecycle?.stage, "WAITING_FOR_EXECUTOR", "the console no longer says the audit runs");

  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 1, "no new audit while the session works");
  assert.deepEqual(h.state.layerReads, [], "SAIPEN's inbox is not asked about a session's handoff");

  // The session ends its turn with a changed source: the fresh audit opens.
  h.state.identity = "git:bbb:2222";
  const handedBack = await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    kind: "EXECUTOR_HAND_BACK",
    eventId: "e2-handback",
    at: NOW,
    sourceIdentity: h.state.identity,
    workspaceKey: "wk",
    executorSessionId: "executor-session-1",
    evidence: ["executorInput cmd-1"],
    outcome: "completed",
  });
  assert.equal(handedBack.admitted, true);
  for (let i = 0; i < 3 && h.state.generated.length < 2; i += 1) await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 2, "the handback opened the fresh audit");
  assert.equal(h.state.generated[1]!.sourceIdentity, "git:bbb:2222");
  assert.deepEqual(h.state.fixes, []);
});

test("F. a finished repair forces a fresh audit on the NEW revision", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  h.state.jobs.set("fix-camp-1", "completed");
  h.state.identity = "git:bbb:2222";
  await h.service.step(campaign.autopilotId);

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.iterations[0]!.remediationApplied, true);
  assert.equal(project.iterations[0]!.outcome, "findings");
  // One tick both closes the repaired iteration and opens the mandatory fresh
  // audit: the closed iteration has no job left, so nothing else would.
  assert.equal(project.iterations.length, 2);
  assert.equal(h.state.generated.length, 2);
  const reopened = project;
  assert.equal(reopened.iterations[1]!.sourceIdentity, "git:bbb:2222", "the new audit freezes the new revision");
  assert.equal(reopened.iterations[1]!.campaignId, "camp-2");
  assert.equal(reopened.iterations[1]!.outcome, "open");

  // A further tick must not add a second fresh audit for the same revision.
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 2);
});

test("G. a repair that leaves the source byte-identical is refused", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  // The job "finished", but nothing moved. Re-auditing these bytes could only
  // repeat the run, so the parent must refuse rather than loop.
  h.state.jobs.set("fix-camp-1", "completed");
  await h.service.step(campaign.autopilotId);

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.stop?.code, "REMEDIATION_NO_SOURCE_CHANGE");
});

test("H. without a grant the audit still runs but no repair is dispatched", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h, false);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  assert.deepEqual(h.state.fixes, [], "no authority means no repair");
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.match(project.stop!.reason, /no persistent grant/);
});

test("I. an artifact edited after validation is refused, not absorbed", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1");
  // Tamper with the saved report: the digest no longer matches the bytes.
  h.state.reports.get("camp-1")!.set("core", `${reportFor("core", "run-1", [])}extra\n`);

  await h.service.step(campaign.autopilotId);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.stop?.code, "AUDIT_INCOMPLETE");
});

test("J. a report that fails its gate is refused even with a matching digest", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1");
  // A gate-invalid report whose digest still matches: the parent must judge it
  // by the same rules the campaign used, not by the digest alone.
  const broken = `# AUDIT CORE\nProject: ${PROJECT}\nRun: run-1\nCORE_DONE_WHEN: nothing\n`;
  const reports = h.state.reports.get("camp-1")!;
  reports.set("core", broken);
  const campaignRecord = h.state.campaigns.get("camp-1")!;
  campaignRecord.waves[0]!.resultSha256 = sha(broken);

  await h.service.step(campaign.autopilotId);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.match(project.stop!.reason, /no longer passes its gate/);
});

test("K. an audit campaign that never materialised blocks instead of looping", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  h.state.campaigns.delete("camp-1");

  await h.service.step(campaign.autopilotId);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.match(project.stop!.reason, /no longer exists/);
});

test("L. pause stops dispatch and resume lets the next iteration open", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  // Start itself opened iteration 1, so the baseline is one campaign, not zero.
  assert.equal(h.state.generated.length, 1);
  await h.service.pause(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 1, "a paused campaign dispatches nothing");

  await h.service.resume(campaign.autopilotId);
  finishCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);
  // The resumed tick closed iteration 1 and opened exactly one fresh Quick3.
  assert.equal(h.state.generated.length, 2);
});

test("M. a landed rejected report gets one bounded corrective re-dispatch", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  const record = h.state.campaigns.get("camp-1")!;
  record.status = "blocked";
  record.waves[0]!.rejectReason = "the report does not contain \"STATUS: AUDIT_CORE: COMPLETE\"";
  // The report LANDED and was refused. T-686 §10: the audit service preserves
  // those bytes under `rejected/` and re-dispatches the SAME wave with the
  // refusal in its prompt -- a bounded correction, never a silent replay.
  h.state.reports.get("camp-1")!.set("core", "# AUDIT CORE\nHere is how I would audit this project.\n");

  await h.service.step(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING");
  assert.equal(project.stop, null);
  assert.deepEqual(h.state.retries, ["camp-1"], "the landed rejection is corrected by one bounded attempt");
});

test("M3. a rejected report whose corrective attempts are spent stays blocked", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  const record = h.state.campaigns.get("camp-1")!;
  record.status = "blocked";
  record.waves[0]!.rejectReason = "the report does not contain \"STATUS: AUDIT_CORE: COMPLETE\"";
  record.waves[0]!.attempt = 3;
  h.state.reports.get("camp-1")!.set("core", "# AUDIT CORE\nStill not the required shape.\n");

  await h.service.step(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.deepEqual(h.state.retries, [], "the attempt budget is durable and final");
});

test("M2. a wave that finished without writing its report is re-dispatched, then reported as a bounded failure", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  const record = h.state.campaigns.get("camp-1")!;
  record.status = "blocked";
  // No report at all: the inspector ran, the finalization step never landed.
  record.waves[0]!.rejectReason = "the core artifact file is not on disk";
  // The dispatch that wrote nothing is attempt 1, exactly as enqueueWave records it.
  record.waves[0]!.attempt = 1;

  // Attempt 1 is spent by the dispatch that wrote nothing. Each tick may retry
  // until the budget is exhausted, and each retry must be visible as such.
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(h.state.retries, ["camp-1"], "the missing artifact is the one recoverable block");
  assert.equal(h.state.campaigns.get("camp-1")!.waves[0]!.attempt, 2);
  let project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING", "a retry is not an outcome");

  // The retry lands with no report too, so the budget is spent and the
  // iteration closes with a typed failure that names what was tried.
  h.state.campaigns.get("camp-1")!.status = "blocked";
  await h.service.step(campaign.autopilotId);
  h.state.campaigns.get("camp-1")!.status = "blocked";
  await h.service.step(campaign.autopilotId);

  project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.iterations.length, 1);
  assert.equal(project.iterations[0]!.outcomeCode, "AUDIT_INCOMPLETE");
  assert.match(
    project.iterations[0]!.failure ?? "",
    /wave core completed 3 dispatch\(es\) without writing its report \(limit 3\)/,
  );
  assert.equal(h.state.retries.length, 2, "exactly two re-dispatches before the limit");
});

test("M3. a late report on a retried wave is accepted, so recovery ends in a real audit", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  const record = h.state.campaigns.get("camp-1")!;
  record.status = "blocked";
  record.waves[0]!.rejectReason = "the core artifact file is not on disk";
  record.waves[0]!.attempt = 1;

  await h.service.step(campaign.autopilotId);
  assert.deepEqual(h.state.retries, ["camp-1"]);

  // The retried dispatch finally saves its artifact; the campaign is complete
  // and the iteration is judged on that evidence like any other.
  finishCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.consecutiveClean, 1, "the recovered wave counts as a real clean audit");
  assert.equal(project.state, "RUNNING");
});

test("N. findings repeated verbatim escalate through the ladder before NO_PROGRESS", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  let identity = 1;
  const cycle = async () => {
    await h.service.step(campaign.autopilotId);
    const current = (await h.service.load(campaign.autopilotId))!.projects[0]!;
    finishCampaign(h.state, current.campaignId!, { core: ["CORE-1"] });
    await h.service.step(campaign.autopilotId);
    h.state.jobs.set(`fix-${current.campaignId}`, "completed");
    identity += 1;
    h.state.identity = `git:rev${identity}:3333`;
    await h.service.step(campaign.autopilotId);
  };
  await cycle();
  await cycle();

  // T-686 §9: the first repetition must open a materially different strategy,
  // not end supervision.
  let project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING");
  assert.equal(project.strategyLevel, 1);
  assert.match(project.strategyDirective ?? "", /ESCALATION LEVEL 1/u);

  // Levels 2 and 3, then the exhausted ladder: only then is NO_PROGRESS honest.
  await cycle();
  await cycle();
  await cycle();
  project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "NO_PROGRESS");
  assert.match(project.stop?.reason ?? "", /escalation strateg/u);
});

test("O. multi-project campaigns advance independently", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "op-2",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT },
      { workspaceKey: "wk2", workspacePath: "/repo2", projectName: "Other" },
    ],
  });
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 2);
  finishCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);

  const projects = (await h.service.load(campaign.autopilotId))!.projects;
  assert.equal(projects[0]!.consecutiveClean, 1);
  assert.equal(projects[1]!.consecutiveClean, 0);
  assert.equal(projects[1]!.state, "RUNNING");
});

test("P. a grant smuggled into the start request is ignored, not recorded", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // Exactly what a compromised renderer could send: a grant-shaped field the
  // published type does not declare. The service must not read it.
  const campaign = await h.service.start({
    operatorActionId: "op-smuggled",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    grant: { ...GRANT, authoritySource: "E-9999" },
  } as never);
  assert.equal((await h.service.load(campaign.autopilotId))!.grants.wk, undefined);

  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(h.state.fixes, [], "authority cannot arrive with the start request");
});

test("Q. stop cancels the in-flight audit and ends the campaign for good", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.campaigns.get("camp-1")!.status, "planned");

  await h.service.stop(campaign.autopilotId, "the operator said so");
  assert.equal(h.state.campaigns.get("camp-1")!.status, "cancelled");

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "STOPPED");
  assert.equal(project.stop?.by, "operator");

  // A stopped campaign dispatches nothing, even if something calls step again.
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 1);
});

test("R. a stop that cannot interrupt the worker says so instead of claiming success", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  h.state.refuseCancel = true;

  const stopped = await h.service.stop(campaign.autopilotId, "stop now");
  assert.match(stopped!.stop!.reason, /could not be interrupted/);
  assert.match(stopped!.stop!.reason, new RegExp(PROJECT));
});

test("S. pause keeps the in-flight audit alive and resume does not duplicate it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.pause(campaign.autopilotId);

  // Pause is not stop: the wave keeps running, and nothing new is dispatched.
  assert.equal(h.state.generated.length, 1, "pause dispatches nothing of its own");

  await h.service.resume(campaign.autopilotId);
  finishCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.consecutiveClean, 1);
  assert.equal(project.iterations.length, 2, "the resumed tick observed iteration 1 and then opened iteration 2");
  assert.equal(h.state.generated.length, 2, "the resumed tick added exactly one fresh audit, no duplicate");
});

test("T. refreshGrant takes authority from SAIPEN and can withdraw it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "op-3",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  // Born unprivileged: authority must come from the engine, not the caller.
  assert.equal((await h.service.load(campaign.autopilotId))!.grants.wk, undefined);

  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-6774",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: true,
      detail: "Persistent operator authority verified",
    },
  };
  const granted = await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");
  assert.equal(granted?.granted, true);
  const withGrant = (await h.service.load(campaign.autopilotId))!.grants.wk!;
  assert.equal(withGrant.authoritySource, "E-6774");
  assert.equal(withGrant.checkpointDue, true);

  // SAIPEN stops verifying it. The stale record must not keep authorizing work.
  h.state.grantAnswer = { granted: false, detail: "SAIPEN goal authority is invalid: revoked" };
  const withdrawn = await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");
  assert.equal(withdrawn?.granted, false);
  assert.equal((await h.service.load(campaign.autopilotId))!.grants.wk, undefined);

  // And a repair now finds no authority.
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(h.state.fixes, []);
});

test("U. a granted campaign may repair, and the grant survives a checkpoint", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "op-4",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  h.state.grantAnswer = {
    granted: true,
    detail: "verified",
    grant: {
      authoritySource: "E-6774",
      scope: "goal_complete",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: true,
      detail: "verified",
    },
  };
  await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");

  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(h.state.fixes, ["camp-1"], "a checkpoint being due must not block an authorized repair");
});

test("U2. a repair verifies authority with SAIPEN itself, not with the campaign's memory", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "op-live-grant",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  h.state.grantAnswer = {
    granted: true,
    detail: "verified",
    grant: {
      authoritySource: "E-6774",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "verified",
    },
  };
  // Deliberately NO refreshGrant: an authorized campaign must not depend on the
  // operator pressing a button. The engine is asked when the repair is decided.
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  assert.deepEqual(h.state.fixes, ["camp-1"], "a standing grant authorizes the repair with no UI step");
  assert.ok(
    h.state.grantReads.includes("/repo"),
    "the repair decision asked SAIPEN about this project's own directory",
  );
  const stored = (await h.service.load(campaign.autopilotId))!.grants.wk;
  assert.equal(stored?.authoritySource, "E-6774", "the live answer is what the campaign records");
});

test("U3. authority revoked in SAIPEN stops a repair the campaign had already recorded", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  assert.equal((await h.service.load(campaign.autopilotId))!.grants.wk?.authoritySource, "E-6774");

  // The operator revokes authority after the campaign recorded it. The next
  // repair decision must see the revocation, not the durable record.
  h.state.grantAnswer = { granted: false, detail: "SAIPEN goal authority is invalid: revoked" };
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);

  assert.deepEqual(h.state.fixes, [], "a revoked grant must not dispatch an edit");
  const after = (await h.service.load(campaign.autopilotId))!;
  assert.equal(after.grants.wk, undefined, "the revoked record is withdrawn, not merely ignored");
  assert.match(after.projects[0]!.stop!.reason, /authority/);
});

test("V. a second campaign over a workspace another one is working dispatches nothing", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const first = await started(h);
  await h.service.step(first.autopilotId);
  assert.equal(h.state.generated.length, 1, "the first campaign owns the workspace");

  // A second Start over the same project: the store's per-campaign lock cannot
  // see the first campaign's claim, so this is exactly the collision the
  // workspace guard exists to stop.
  const second = await h.service.start({
    operatorActionId: "op-2",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  const result = await h.service.step(second.autopilotId);
  assert.equal(h.state.generated.length, 1, "the rival campaign must not dispatch a second audit");
  assert.equal(result!.decisions[0]!.code, "WORKSPACE_CLAIMED_ELSEWHERE");
  assert.match(result!.actions[0]!, /waiting for campaign/);
});

test("W. the claim is released when the rival campaign stops", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const first = await started(h);
  await h.service.step(first.autopilotId);
  const second = await h.service.start({
    operatorActionId: "op-2",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  await h.service.step(second.autopilotId);
  assert.equal(h.state.generated.length, 1);

  // Stops, not pauses: a paused campaign still holds its claim, because its
  // open iteration is intact and resuming would put it back to work.
  await h.service.stop(first.autopilotId, "operator changed their mind");
  await h.service.step(second.autopilotId);
  assert.equal(h.state.generated.length, 2, "the released workspace must be dispatchable again");
});

test("X. a paused campaign still holds its workspace claim", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const first = await started(h);
  await h.service.step(first.autopilotId);
  const second = await h.service.start({
    operatorActionId: "op-2",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  await h.service.pause(first.autopilotId);

  // Pausing does not release the claim: the audit is still in flight and the
  // first campaign will resume onto this exact revision.
  await h.service.step(second.autopilotId);
  assert.equal(h.state.generated.length, 1, "pausing must not hand the workspace to a second campaign");
});

test("Y. authority verified for one project never covers another in the same campaign", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // Two projects in ONE campaign. SAIPEN answers about a directory, so an
  // answer for `wk` says nothing about `wk2`.
  const campaign = await h.service.start({
    operatorActionId: "op-two",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT },
      { workspaceKey: "wk2", workspacePath: "/repo2", projectName: "Other" },
    ],
  });
  h.state.grantAnswers = {
    "/repo": {
      granted: true,
      detail: "verified for the first project only",
      grant: {
        authoritySource: "E-6774",
        scope: "continuous_maintenance",
        goalIngress: "goal-0123456789abcdef",
        checkpointDue: false,
        detail: "verified for the first project only",
      },
    },
  };
  await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");
  const loaded = (await h.service.load(campaign.autopilotId))!;
  assert.equal(loaded.grants.wk?.authoritySource, "E-6774");
  assert.equal(loaded.grants.wk2, undefined, "one project's answer must not be filed under another");

  // Both projects run and both find something. Only the covered one may repair.
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  finishCampaign(h.state, "camp-2", { core: ["CORE-2"] }, "Other");
  await h.service.step(campaign.autopilotId);
  assert.deepEqual(h.state.fixes, ["camp-1"], "the uncovered project must not dispatch a repair");

  const projects = (await h.service.load(campaign.autopilotId))!.projects;
  assert.equal(projects[0]!.state, "RUNNING", "the covered project keeps working");
  assert.equal(projects[1]!.state, "BLOCKED");
  assert.match(projects[1]!.stop!.reason, /no persistent grant/);
});

test("Z. a published SAIPEN handoff enters a durable wait on the layer it published", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  publish(h.state, "camp-1");

  const result = await h.service.step(campaign.autopilotId);
  assert.ok(result);
  assert.deepEqual(h.state.fixes, [], "ZAICODE must not become a second implementer of SAIPEN's findings");
  assert.equal(h.state.layerReads.length, 0, "the publishing tick records the wait; it does not observe it yet");

  const loaded = (await h.service.load(campaign.autopilotId))!;
  const project = loaded.projects[0]!;
  const open = project.iterations.at(-1)!;
  assert.equal(open.outcome, "findings", "the audit found real defects");
  assert.equal(open.outcomeCode, "REMEDIATION_DELEGATED");
  assert.equal(open.failure, null, "a successful audit is not recorded as a failure");
  // The whole point of T-431: a governed project keeps looping instead of
  // parking after its first audit.
  assert.equal(project.state, "WAITING_EXECUTOR");
  assert.equal(project.stop, null, "a wait is not a stop");
  assert.equal(project.executorWait?.layerRel, "audit/1.md");
  assert.equal(project.executorWait?.auditedSourceIdentity, "git:aaa:1111");
  assert.equal(loaded.state, "WAITING_EXECUTOR");
  assert.match(result.actions.join(" | "), /waiting for the SAIPEN executor/);
});

test("Z2. a working executor is observed, and an unreachable one is never read as closed", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await waiting(h);

  h.state.layerPhase = "working";
  await h.service.step(campaign.autopilotId);
  let project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "WAITING_EXECUTOR");
  assert.equal(project.executorWait?.checks, 1, "every pass is recorded as evidence of life");

  // A launcher that does not answer has said NOTHING. Reading that as closure
  // would end the campaign on an unanswered question.
  h.state.layerPhase = "unknown";
  await h.service.step(campaign.autopilotId);
  project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "WAITING_EXECUTOR", "unknown is a wait, never a closure");
  assert.equal(project.executorWait?.checks, 2);
  assert.equal(h.state.generated.length, 1, "no new audit is dispatched while the outcome is unknown");
});

test("Z3. a closed layer whose bytes did not move opens a bounded verified recovery", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await waiting(h);

  h.state.layerPhase = "closed";
  // The tree is byte-identical to the revision the audit already judged.
  await h.service.step(campaign.autopilotId);

  // T-686 §8: one unproven closure is not a verdict. A fresh verified attempt
  // is opened with a directive that says exactly what must be established;
  // only the bounded budget's exhaustion parks the project.
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING");
  assert.equal(project.stop, null);
  assert.equal(project.noChangeRecoveries, 1);
  assert.match(project.strategyDirective ?? "", /EXECUTOR CLOSED WITHOUT MOVING THE SOURCE/u);
  assert.equal(h.state.generated.length, 2, "the recovery attempt is a real audit iteration");
  const generated = h.state.generated.at(-1)!;
  assert.match(generated.strategyDirective ?? "", /EXECUTOR CLOSED WITHOUT MOVING THE SOURCE/u);});

test("Z4. a closed layer on moved bytes opens a fresh full Quick3 iteration", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await waiting(h);

  h.state.layerPhase = "closed";
  h.state.identity = "git:bbb:2222";
  await h.service.step(campaign.autopilotId);

  assert.deepEqual(h.state.generated.map((entry) => entry.campaignId), ["camp-1", "camp-2"]);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING");
  assert.equal(project.executorWait, null, "the wait is over");
  assert.equal(project.iterations.length, 2, "the repaired revision gets its own iteration");
  assert.equal(project.iterations[1]!.sourceIdentity, "git:bbb:2222");
  assert.equal(project.iterations[1]!.campaignId, "camp-2");
  assert.equal(project.iterations[1]!.outcome, "open");
});

test("Z5. the wait is durable: a restart in the waiting state keeps observing the same layer", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await waiting(h);

  // A fresh service over the same store is what a host restart looks like.
  const restarted = new ZaicodeAuditAutopilotService(h.deps);
  const reloaded = (await restarted.load(campaign.autopilotId))!;
  assert.equal(reloaded.projects[0]!.state, "WAITING_EXECUTOR");
  assert.equal(reloaded.projects[0]!.executorWait?.layerRel, "audit/1.md");

  h.state.layerPhase = "closed";
  h.state.identity = "git:bbb:2222";
  await restarted.step(campaign.autopilotId);

  const project = (await restarted.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.iterations.length, 2, "the resumed campaign opens the next iteration itself");
  assert.equal(h.state.generated.length, 2);
});

test("Z6. a waiting campaign still holds its workspace claim", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  await waiting(h);

  const rival = await h.service.start({
    operatorActionId: "op-2",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  await h.service.step(rival.autopilotId);
  assert.equal(h.state.generated.length, 1, "a rival must not audit a tree another campaign is repairing");
  const rivalProject = (await h.service.load(rival.autopilotId))!.projects[0]!;
  assert.equal(rivalProject.state, "RUNNING", "the rival waits rather than failing");
  assert.equal(rivalProject.campaignId, null);
});

test("Z7. pausing a waiting campaign stops observation, and resume continues it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await waiting(h);

  await h.service.pause(campaign.autopilotId);
  h.state.layerPhase = "closed";
  h.state.identity = "git:bbb:2222";
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 1, "a paused campaign observes nothing");

  await h.service.resume(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  assert.equal(h.state.generated.length, 2, "resuming hands the wait back to the observer");
});

function publish(state: FakeState, campaignId: string): void {
  const audited = state.campaigns.get(campaignId)!;
  // The policy the parent's own port produces. Deliberately NOT FIX_WITH_SAIPEN:
  // the wait must key on the delivery, not on a field this parent never sets.
  audited.postAuditPolicy = "REPORTS_ONLY";
  audited.delivery = {
    state: "delivered",
    producerOperationId: `a3-${campaignId}-run-1`,
    producerItemId: `a3-item-${campaignId}`,
    producer: "zaicode_a3",
    bodySha256: "d".repeat(64),
    layer: 1,
    layerSha256: "d".repeat(64),
    rel: "audit/1.md",
    idempotent: false,
    attemptedAt: NOW,
    deliveredAt: NOW,
    failure: null,
    failureClass: null,
    attempts: 1,
    nextAttemptAt: null,
    waveSha256: {},
    combinedSha256: "c".repeat(64),
    sourceIdentity: "git:aaa:1111",
  };
}

test("Z8. a delivered audit never also starts a local fix, whatever policy it recorded", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // The parent's port can only generate REPORTS_ONLY, so the audit it publishes
  // records that policy while still landing in the project's SAIPEN inbox. Keying
  // the wait on the policy instead of on the delivery would fall through to
  // `fixWithSaipen` and hand the same findings to a SECOND implementer -- one
  // audit, two agents editing one tree, no shared claim. This is that case.
  const campaign = await waiting(h);
  assert.deepEqual(h.state.fixes, [], "a delivered audit must not also start a ZAICODE fix job");
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "WAITING_EXECUTOR");
  assert.equal(project.executorWait?.layerRel, "audit/1.md");
});

/** A campaign parked in the wait a published audit produces. */
async function waiting(h: Harness): Promise<ZaicodeAuditAutopilotCampaign> {
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  publish(h.state, "camp-1");
  await h.service.step(campaign.autopilotId);
  return campaign;
}

test("Z9. Brick A: setProjectAutopilotEnabled without authority reports WAITING_AUTHORIZATION", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // Default readGrant returns null grant (unauthorized)
  const res = await h.service.setProjectAutopilotEnabled("wk", "/repo", "Repo", true, "op-toggle-1");
  assert.equal(res.effectiveStatus.effectiveStatus, "WAITING_AUTHORIZATION");
  assert.equal(res.effectiveStatus.precedence, "AUTHORIZATION_REQUIRED");
  assert.equal(res.campaign.projects[0]!.state, "WAITING_AUTHORIZATION");
});

test("Z10. Brick A: setProjectAutopilotEnabled with authority advances project to RUNNING", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // Grant authority
  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-100",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "SAIPEN verified a persistent operator grant",
    },
  };
  const res = await h.service.setProjectAutopilotEnabled("wk", "/repo", "Repo", true, "op-toggle-2");
  assert.equal(res.effectiveStatus.effectiveStatus, "RUNNING");
  assert.equal(res.effectiveStatus.precedence, "AUTOPILOT_ON");
  assert.equal(res.campaign.projects[0]!.state, "RUNNING");
});

test("Z11. Brick A: setProjectAutopilotEnabled false pauses active scheduling while preserving records", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-100",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "SAIPEN verified a persistent operator grant",
    },
  };
  const started = await h.service.setProjectAutopilotEnabled("wk", "/repo", "Repo", true, "op-toggle-3");
  assert.equal(started.campaign.projects[0]!.state, "RUNNING");

  const toggledOff = await h.service.setProjectAutopilotEnabled("wk", "/repo", "Repo", false, "op-toggle-3");
  assert.equal(toggledOff.effectiveStatus.effectiveStatus, "DISABLED");
  assert.equal(toggledOff.effectiveStatus.precedence, "PROJECT_OFF");
  assert.equal(toggledOff.campaign.projects[0]!.state, "PAUSED");
});

test("Z12. Composer start: a pinned executorSessionId is born bound and admission never re-binds it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" },
    ],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
  const campaign = await h.service.start({
    operatorActionId: "op-composer-pin",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, executorSessionId: "sess-pinned" },
    ],
    directorConfig,
  });
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.lastExecutorSessionId, "sess-pinned", "the campaign is born with the pinned session bound");
  // SAIHANDOFF §7: the pin is a candidate hint until canonical Host facts
  // validate it; birth alone must not claim BOUND_ACTIVE.
  assert.equal(project.bindingReconciliationStatus?.status, "BOUND_CANDIDATE");
  assert.equal(project.bindingReconciliationStatus?.sessionId, "sess-pinned");
  assert.equal(
    project.bindingReconciliationStatus?.reason,
    "pinned executor session hint from composer start — awaiting canonical Host validation",
  );

  // A later admission of the SAME pinned session's genuine completion validates
  // the candidate: canonical Host facts now answer for the hint.
  await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    eventId: "evt-composer-pin-0",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: "wk",
    sourceIdentity: "content:abc",
    evidence: ["sessionTurn turn.completed session=sess-pinned"],
    executorSessionId: "sess-pinned",
    executorReplyId: "msg-pinned",
    executorReplySummary: "done",
  });
  const validated = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(validated.bindingReconciliationStatus?.status, "BOUND_ACTIVE",
    "a genuine completion of the pinned session promotes the candidate to active");
  assert.equal(validated.lastExecutorSessionId, "sess-pinned");

  // A later admission of a DIFFERENT session's completion fills nothing: the
  // binding is operator-pinned and admission only fills a null.
  const admitted = await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    eventId: "evt-composer-pin-1",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: "wk",
    sourceIdentity: "content:abc",
    evidence: ["sessionTurn turn.completed session=sess-other"],
    executorSessionId: "sess-other",
    executorReplyId: "msg-other",
    executorReplySummary: "done",
  });
  assert.equal(admitted.admitted, true, "the handback is still admitted as a lifecycle fact");
  const after = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(after.lastExecutorSessionId, "sess-pinned", "admission did not re-bind the pinned session");
  assert.equal(after.bindingReconciliationStatus?.status, "BOUND_ACTIVE");
  assert.equal(after.bindingReconciliationStatus?.sessionId, "sess-pinned");
});

test("Z13. Composer start without a pin stays null until admission binds a real handback", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" },
    ],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
  const campaign = await h.service.start({
    operatorActionId: "op-composer-nopin",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig,
  });
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.ok(!project.lastExecutorSessionId, "no pin means no binding at birth");
  assert.equal(project.bindingReconciliationStatus, undefined);

  await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    eventId: "evt-composer-nopin-1",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: "wk",
    sourceIdentity: "content:def",
    evidence: ["sessionTurn turn.completed session=sess-real"],
    executorSessionId: "sess-real",
    executorReplyId: "msg-real",
    executorReplySummary: "done",
  });
  const after = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(after.lastExecutorSessionId, "sess-real", "admission binds when no pin exists");
});

test("Z14. SAIHANDOFF §4: local Director OFF detaches one project of a multi-project campaign", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // Four projects under one campaign -- the composer's stop-scope scenario.
  const campaign = await h.service.start({
    operatorActionId: "op-four",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wkA", workspacePath: "/repoA", projectName: "A" },
      { workspaceKey: "wkB", workspacePath: "/repoB", projectName: "B" },
      { workspaceKey: "wkC", workspacePath: "/repoC", projectName: "C" },
      { workspaceKey: "wkD", workspacePath: "/repoD", projectName: "D" },
    ],
  });
  const res = await h.service.setProjectAutopilotEnabled(
    "wkB", "/repoB", "B", false, "op-local-off-b", campaign.autopilotId,
  );
  assert.equal(res.campaign.autopilotId, campaign.autopilotId, "the toggle stays on the pinned campaign");
  const after = (await h.service.load(campaign.autopilotId))!;
  assert.equal(after.state, "RUNNING", "the campaign itself keeps running");
  const byKey = new Map(after.projects.map((project) => [project.workspaceKey, project]));
  assert.equal(byKey.get("wkB")!.state, "PAUSED", "the detached project pauses");
  assert.equal(byKey.get("wkB")!.autopilotEnabled, false, "the detach is explicit and durable");
  for (const key of ["wkA", "wkC", "wkD"]) {
    assert.equal(byKey.get(key)!.state, "RUNNING", `sibling ${key} keeps its supervision`);
    assert.notEqual(byKey.get(key)!.autopilotEnabled, false);
  }
  // The single declaration of who a tick looks at drops only B.
  const watched = zaicodeAuditAutopilotWatchable(after).map((project) => project.workspaceKey);
  assert.deepEqual([...watched].sort(), ["wkA", "wkC", "wkD"]);

  // Re-ON with authority resumes exactly the detached project.
  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-6774",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "SAIPEN verified a persistent operator grant",
    },
  };
  const resumed = await h.service.setProjectAutopilotEnabled(
    "wkB", "/repoB", "B", true, "op-local-on-b", campaign.autopilotId,
  );
  const resumedProject = resumed.campaign.projects.find((project) => project.workspaceKey === "wkB")!;
  assert.equal(resumedProject.state, "RUNNING");
  assert.notEqual(resumedProject.autopilotEnabled, false);
});

test("Z15. SAIHANDOFF §4: local OFF detaches an open executor wait; a late completion cannot reopen it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.start({
    operatorActionId: "op-wait-detach",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wkA", workspacePath: "/repoA", projectName: "A" },
      { workspaceKey: "wkB", workspacePath: "/repoB", projectName: "B" },
    ],
  });
  // Put B into a durable executor wait, as a published repair handoff does.
  await h.deps.store.withCampaign(campaign.autopilotId, () => {
    const live = h.deps.store.load(campaign.autopilotId)!;
    const project = live.projects.find((entry) => entry.workspaceKey === "wkB")!;
    project.state = "WAITING_EXECUTOR";
    project.executorWait = {
      iteration: 1,
      layerRel: "SAIHANDOFF.md",
      layerSha256: sha("handoff-001"),
      workRef: null,
      auditedSourceIdentity: "git:aaa:1111",
      since: NOW,
      lastCheckAt: NOW,
      checks: 0,
      unanswered: 0,
    };
    h.deps.store.save(live);
  });
  const res = await h.service.setProjectAutopilotEnabled(
    "wkB", "/repoB", "B", false, "op-local-off-b", campaign.autopilotId,
  );
  const detached = res.campaign.projects.find((entry) => entry.workspaceKey === "wkB")!;
  assert.equal(detached.state, "PAUSED", "the executor wait is detached, not left watchable");
  assert.ok(detached.executorWait, "the wait record survives so re-ON resumes the observation");
  const watched = zaicodeAuditAutopilotWatchable(res.campaign).map((project) => project.workspaceKey);
  assert.deepEqual(watched, ["wkA"], "a late executor completion has nothing to reopen");

  // Re-ON with authority resumes the SAME executor wait instead of re-auditing.
  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-6774",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "SAIPEN verified a persistent operator grant",
    },
  };
  const resumed = await h.service.setProjectAutopilotEnabled(
    "wkB", "/repoB", "B", true, "op-local-on-b", campaign.autopilotId,
  );
  const resumedProject = resumed.campaign.projects.find((entry) => entry.workspaceKey === "wkB")!;
  assert.equal(resumedProject.state, "WAITING_EXECUTOR", "re-ON resumes the open wait, not a fresh audit");
});

test("Z16. SAIHANDOFF §4: a stale pinned campaign is refused, never silently re-created", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  await h.service.start({
    operatorActionId: "op-live",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
  });
  const before = (await h.service.list()).length;
  await assert.rejects(
    h.service.setProjectAutopilotEnabled("wk", "/repo", PROJECT, false, "op-stale", "no-such-campaign"),
    /not found/,
  );
  assert.equal((await h.service.list()).length, before, "no second campaign appears for the project");
});


test("Z17. SAIHANDOFF §7: a nonexistent pinned session is refused at dispatch, recorded, and recoverable", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" },
    ],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
  const campaign = await h.service.start({
    operatorActionId: "op-ghost-pin",
    mode: "UNTIL_CLEAN",
    directorConfig,
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, executorSessionId: "sess-ghost" },
    ],
  });
  const born = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(born.bindingReconciliationStatus?.status, "BOUND_CANDIDATE", "birth labels a hint, not a fact");

  // The canonical Host resolver testifies the pinned session does not exist.
  h.deps.resolveDirectorSession = async () => ({
    status: "NOT_FOUND" as const,
    reason: "explicit target session was not found in this workspace",
  });
  const refused = await h.service.deliverDirectorSessionFinding({
    autopilotId: campaign.autopilotId,
    workspaceKey: "wk",
    workspacePath: "/repo",
    sessionId: "sess-ghost",
    auditCampaignId: "camp-x",
    auditRunId: "run-x",
    modelIdentity: "provider/model",
    finding: {
      goalIdentity: "goal",
      checkedSummary: "summary",
      findings: [{
        severity: "high", title: "broken", evidence: ["e"], affectedFiles: ["f"], reproduction: ["r"],
      }],
      requiredFixes: ["fix it"],
      acceptanceTests: ["test it"],
      linkedWork: null,
      fullReportRef: null,
    },
    at: NOW,
  });
  assert.equal(refused.delivered, false, "no dispatch against an unvalidated pin");
  assert.match(refused.reason, /NOT_FOUND/);
  const refusedProject = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(refusedProject.lastExecutorSessionId, null, "the dead pin is released");
  assert.equal(refusedProject.bindingReconciliationStatus?.status, "UNBOUND");
  assert.match(refusedProject.bindingReconciliationStatus?.reason ?? "", /NOT_FOUND/);
  assert.ok(
    !(h.state.directorDeliveries ?? []).some((entry) => entry.sessionId === "sess-ghost"),
    "nothing was posted to the dead pin",
  );

  // Restart recovery: a genuine completion event binds a real session.
  await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    eventId: "evt-ghost-pin-real",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: "wk",
    sourceIdentity: "content:abc",
    evidence: ["sessionTurn turn.completed session=sess-real"],
    executorSessionId: "sess-real",
    executorReplyId: "msg-real",
    executorReplySummary: "done",
  });
  const recovered = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(recovered.lastExecutorSessionId, "sess-real");
  assert.equal(recovered.bindingReconciliationStatus?.status, "BOUND_ACTIVE");
});

test("Z18. SAIHANDOFF §7: an authority refusal keeps the pin; a canonical resolution promotes it", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "default-1" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fail_closed", modelId: null },
    },
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" },
    ],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
  };
  const campaign = await h.service.start({
    operatorActionId: "op-pin-authority",
    mode: "UNTIL_CLEAN",
    directorConfig,
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, executorSessionId: "sess-pinned" },
    ],
  });

  // AUTHORITY_BLOCKED says nothing about the session itself: the pin survives.
  h.deps.resolveDirectorSession = async () => ({
    status: "AUTHORITY_BLOCKED" as const,
    reason: "no verified authority for the audited Work",
  });
  const blocked = await h.service.deliverDirectorSessionFinding({
    autopilotId: campaign.autopilotId,
    workspaceKey: "wk",
    workspacePath: "/repo",
    sessionId: "sess-pinned",
    auditCampaignId: "camp-x",
    auditRunId: "run-x",
    modelIdentity: "provider/model",
    finding: {
      goalIdentity: "goal",
      checkedSummary: "summary",
      findings: [{
        severity: "high", title: "broken", evidence: ["e"], affectedFiles: ["f"], reproduction: ["r"],
      }],
      requiredFixes: ["fix it"],
      acceptanceTests: ["test it"],
      linkedWork: null,
      fullReportRef: null,
    },
    at: NOW,
  });
  assert.equal(blocked.delivered, false);
  assert.match(blocked.reason, /AUTHORITY_BLOCKED/);
  const kept = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(kept.lastExecutorSessionId, "sess-pinned", "an authority refusal does not unbind the pin");
  assert.equal(kept.bindingReconciliationStatus?.status, "BOUND_CANDIDATE");

  // Once the canonical resolver answers RESOLVED for the pin, it is validated.
  h.deps.resolveDirectorSession = async () => ({
    status: "RESOLVED" as const,
    workspaceIdentity: "wk",
    sessionId: "sess-pinned",
    executorIdentity: "agent-1",
    goalGeneration: null,
    relatedWorkId: null,
    resolutionSource: "explicit_target" as const,
  });
  const delivered = await h.service.deliverDirectorSessionFinding({
    autopilotId: campaign.autopilotId,
    workspaceKey: "wk",
    workspacePath: "/repo",
    sessionId: "sess-pinned",
    auditCampaignId: "camp-x",
    auditRunId: "run-x",
    modelIdentity: "provider/model",
    finding: {
      goalIdentity: "goal",
      checkedSummary: "summary",
      findings: [{
        severity: "high", title: "broken", evidence: ["e"], affectedFiles: ["f"], reproduction: ["r"],
      }],
      requiredFixes: ["fix it"],
      acceptanceTests: ["test it"],
      linkedWork: null,
      fullReportRef: null,
    },
    at: NOW,
  });
  assert.equal(delivered.sessionId, "sess-pinned");
  assert.ok(
    (h.state.directorDeliveries ?? []).some((entry) => entry.sessionId === "sess-pinned"),
    "the validated pin receives the finding",
  );
  const promoted = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(promoted.bindingReconciliationStatus?.status, "BOUND_ACTIVE",
    "canonical resolution promotes the candidate to active");
  assert.match(promoted.bindingReconciliationStatus?.reason ?? "", /validated the pinned executor session/);
});

test("Z19. SAIHANDOFF §3: a one-shot request is durable, idempotent, and survives a Host restart", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const first = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-durable",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
    executorSessionId: "sess-1",
  });
  assert.equal(first.state, "QUEUED");
  const repeat = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-durable",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
    executorSessionId: "sess-1",
  });
  assert.equal(repeat.id, first.id, "the same operator action never queues twice");

  // A NEW store instance over the same root is a Host restart: the queue reads back.
  const restartedStore = createZaicodeAuditAutopilotStore({ rootDir: () => h.root });
  const after = restartedStore.listDirectorOneshots();
  assert.equal(after.length, 1);
  assert.equal(after[0]!.id, first.id);
  assert.equal(after[0]!.state, "QUEUED");
  assert.equal(after[0]!.executorSessionId, "sess-1");
});

test("Z20. SAIHANDOFF §3: admission fires on the pinned session's settled turn and coalesces duplicates", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  // Seed the saved Director policy the one-shot must inherit (§6 host-side).
  const seed = await h.service.start({
    operatorActionId: "op-oshot-seed",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig: {
      enabled: true,
      modelId: "provider/saved-director",
      mode: "UNTIL_CLEAN",
      policy: { kind: "default", version: "default-1" },
      modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
      projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" }],
      budgets: { auditDepth: "deep", maxConcurrency: 2, maxIterations: null, costCeiling: 5 },
      triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
    },
  });
  await h.service.stop(seed.autopilotId, "seed policy recorded; one-shot test");

  const record = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-1",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
    executorSessionId: "sess-1",
  });

  // Another session's turn must not consume this record.
  const other = await h.service.admitDirectorOneshots({ sessionId: "sess-other" });
  assert.deepEqual(other, { admitted: 0, settled: 0, refused: 0 });

  const admitted = await h.service.admitDirectorOneshots({ sessionId: "sess-1" });
  assert.equal(admitted.admitted, 1);
  const records = await h.service.listDirectorOneshots();
  const mine = records.find((entry) => entry.id === record.id)!;
  assert.equal(mine.state, "ADMITTED");
  assert.ok(mine.campaignId, "the record carries the started campaign identity");
  const campaign = (await h.service.load(mine.campaignId!))!;
  // SAIHANDOFF-12 §10: AUDIT 1x is one mission that may need several audit
  // iterations. The campaign declares the enforced policy -- mission-bounded
  // UNTIL_CLEAN with no iteration cap -- instead of a contradictory BOUNDED/1
  // label that two runtime branches had to bypass.
  assert.equal(campaign.mode, "UNTIL_CLEAN", "the one-shot campaign is exactly one mission");
  assert.equal(campaign.maxIterations, null);
  assert.equal(campaign.directorOneshotId, mine.id, "the campaign is bound to this request");
  assert.equal(campaign.directorConfig?.mode, "UNTIL_CLEAN");
  assert.equal(campaign.directorConfig?.budgets.maxIterations, null);
  assert.equal(campaign.directorConfig?.budgets.unlimitedModelCalls, false, "the mission's spend stays bounded");
  assert.equal(campaign.directorConfig?.modelId, "provider/saved-director", "§6: the saved policy's model is inherited");
  assert.equal(campaign.directorConfig?.budgets.costCeiling, 5, "§6: the saved cost ceiling is inherited");
  assert.equal(campaign.projects[0]!.bindingReconciliationStatus?.status, "BOUND_CANDIDATE", "§7: the pin starts as a candidate");

  // SAIHANDOFF-6 §4 (T-686) + SAIHANDOFF-12 §10: without a completed-turn
  // identity the second request cannot prove equivalence, so it never competes
  // with the live workspace owner. It coalesces into the SAME live mission --
  // one mission owns the workspace, and its eventual verification carries both
  // requests -- rather than starting a second campaign or being dropped.
  const second = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-2",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
    executorSessionId: "sess-1",
  });
  const secondAdmission = await h.service.admitDirectorOneshots({ sessionId: "sess-1" });
  assert.equal(secondAdmission.settled, 0, "no coverage is claimed before it exists");
  const after = await h.service.listDirectorOneshots();
  const coalesced = after.find((entry) => entry.id === second.id)!;
  assert.equal(coalesced.state, "ADMITTED", "the concurrent request is admitted into the live mission");
  assert.equal(coalesced.campaignId, mine.campaignId, "no competing campaign while the workspace is owned");
  assert.equal(coalesced.verification?.sourceMode, "LATEST", "the coalesced request follows the live mission's source");
  const liveCampaigns = (await h.service.list()).filter((entry) => entry.directorOneshotId);
  assert.equal(liveCampaigns.length, 1, "still exactly one one-shot campaign");
  assert.equal(liveCampaigns[0]!.autopilotId, mine.campaignId);
});

test("Z21. SAIHANDOFF §3: cancellation frees a queued request; a started one belongs to its campaign", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const queued = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-cancel",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
  });
  const cancelled = await h.service.cancelDirectorOneshot(queued.id);
  assert.equal(cancelled.cancelled, true);
  assert.equal((await h.service.listDirectorOneshots())[0]!.state, "CANCELLED");

  // An ADMITTED record is the campaign's fact now; it is stopped through campaign controls.
  await h.service.start({
    operatorActionId: "op-oshot-seed21",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig: {
      enabled: true, modelId: "provider/m", mode: "UNTIL_CLEAN",
      policy: { kind: "default", version: "default-1" },
      modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
      projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" }],
      budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
      triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
    },
  });
  await h.service.stop((await h.service.list())[0]!.autopilotId, "seed for admission");
  const record = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-admitted",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
    executorSessionId: "sess-1",
  });
  await h.service.admitDirectorOneshots({ sessionId: "sess-1" });
  const refused = await h.service.cancelDirectorOneshot(record.id);
  assert.equal(refused.cancelled, false);
  assert.match(refused.reason, /ADMITTED/);
});

test("Z22. SAIHANDOFF §3+§5: a one-shot attaches to an existing live mission instead of competing", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const live = await h.service.start({
    operatorActionId: "op-oshot-live-mission",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig: {
      enabled: true, modelId: "provider/m", mode: "UNTIL_CLEAN",
      policy: { kind: "default", version: "default-1" },
      modelPolicy: { projectModelIds: {}, reasoningEffort: null, fallback: { mode: "fail_closed", modelId: null } },
      projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT, watching: true, acceptanceCriteria: "" }],
      budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
      triggers: { onGoalVerifiedComplete: true, onTicketCompleted: true, onExecutorHandback: true, manualReaudit: true },
    },
  });
  const record = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-attach",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
    executorSessionId: "sess-1",
  });
  // SAIHANDOFF-6 §4 (T-686): a mission merely WATCHING the workspace is not
  // coverage. The mission has not bound this executor session, so the
  // request durably waits for a mission that can actually verify it.
  const result = await h.service.admitDirectorOneshots({ sessionId: "sess-1" });
  assert.equal(result.settled, 0, "watching alone must not consume the request");
  assert.equal(result.admitted, 0);
  const after = (await h.service.listDirectorOneshots()).find((entry) => entry.id === record.id)!;
  assert.equal(after.state, "QUEUED");
  assert.equal(after.dependency, "WORKSPACE");
  assert.equal((await h.service.list()).length, 1, "no competing second campaign was created");
});

test("Z23. SAIHANDOFF-6 §5: a missing Director policy durably waits for configuration instead of consuming the request", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const record = await h.service.enqueueDirectorOneshot({
    operatorActionId: "op-oshot-nopolicy",
    workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT,
  });
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const result = await h.service.admitDirectorOneshots({ immediateRecordId: record.id });
    assert.equal(result.refused, 1);
    assert.equal(result.admitted, 0);
    assert.equal(result.settled, 0, "a recoverable configuration dependency never terminates the request");
  }
  const after = (await h.service.listDirectorOneshots()).find((entry) => entry.id === record.id)!;
  assert.equal(after.state, "QUEUED", "the durable intent survives repeated admission attempts");
  assert.equal(after.dependency, "MODEL_CONFIG");
  assert.match(after.lastAdmissionReason ?? "", /no saved Director policy/);
});

/**
 * SAIHANDOFF §10 / T-686 §10: a wave report that LANDED and was refused is a
 * bounded corrective case. The run-7 live E2E parked the iteration on the
 * FIRST refusal, orphaned the corrected campaign, and opened a duplicate
 * re-audit -- ten iterations of the same rejection. The iteration must stay
 * open while the wave's own attempt budget lasts.
 */
function refuseCoreReport(h: Harness, attempt: number): void {
  const campaign = h.state.campaigns.get("camp-1")!;
  const reports = h.state.reports.get("camp-1")!;
  // The bytes exist but fail the gate: the exact run-7 shape.
  reports.set("core", `# AUDIT CORE\nProject: ${PROJECT}\nRun: ${campaign.runId}\nDONE every finding is complete.\n### CORE-1 Something is wrong\nEVIDENCE: a file and a line\nDEFECT: it is broken\nAUDIT_CORE_WAVE_DONE — all sections accounted for\n`);
  campaign.status = "blocked";
  campaign.waves[0] = {
    ...campaign.waves[0]!,
    status: "partial",
    jobId: "job-core-1",
    rejectReason: "CORE-1 is missing REPAIR, VERIFY",
    resultSha256: null,
    attempt,
  };
}

test("Z24. §10: a refused-but-landed wave report is corrected inside the SAME open iteration", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);

  refuseCoreReport(h, 1);
  await h.service.step(campaign.autopilotId);

  assert.equal(h.state.retries.length, 1, "the corrective re-dispatch is driven immediately");
  assert.equal(h.state.retries[0], "camp-1");
  assert.equal(h.state.generated.length, 1, "no duplicate re-audit is generated");
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING", "the project is not parked by a formatting refusal");
  assert.equal(project.stop, null);
  assert.equal(project.iterations.at(-1)!.outcome, "open", "the iteration stays open for the corrected artifact");

  // The corrected campaign's evidence must land in the SAME iteration, never
  // orphaned: this is the exact outcome run-7 lost ten times.
  finishCampaign(h.state, "camp-1", { core: ["CORE-1"] });
  await h.service.step(campaign.autopilotId);
  const mid = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(mid.iterations.length, 1, "no duplicate iteration opened for the corrected campaign");
  // The A3 lane runs remediation as a job; the fake answers "running" until the
  // test completes it, exactly like a live fix turn.
  assert.equal(h.state.fixes.length, 1, "the corrected campaign's findings dispatch their remediation");
  assert.equal(mid.iterations.at(-1)!.outcome, "open", "the iteration stays open while the fix job runs");

  h.state.jobs.set("fix-camp-1", "completed");
  await h.service.step(campaign.autopilotId);
  const settled = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  const open = settled.iterations.at(-1)!;
  assert.equal(settled.iterations.length, 1, "the corrected campaign closes the iteration it started in");
  assert.equal(open.outcome, "findings", "the iteration records the corrected audit's findings");
  assert.deepEqual(open.findingIds, ["core:CORE-1"]);
  assert.equal(h.state.generated.length, 1, "exactly one audit campaign was ever generated");
});

test("Z25. §10: an exhausted corrective budget is a real AUDIT_INCOMPLETE, not a retry loop", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);

  refuseCoreReport(h, 3);
  await h.service.step(campaign.autopilotId);

  assert.equal(h.state.retries.length, 0, "no re-dispatch happens once the wave budget is spent");
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.stop?.code, "AUDIT_INCOMPLETE");
  assert.match(project.stop?.reason ?? "", /missing REPAIR/);
  assert.equal(project.iterations.at(-1)!.outcome, "failed");
});

/** A Director-config campaign whose supervisor always proposes ENTER_WATCHING. */
async function watchingHarness(): Promise<Harness> {
  const h = harness();
  const directorConfig: ZaicodeDirectorConfig = {
    enabled: true,
    modelId: "provider/default-model",
    mode: "UNTIL_CLEAN",
    policy: { kind: "default", version: "1.0.0" },
    modelPolicy: {
      projectModelIds: {},
      reasoningEffort: null,
      fallback: { mode: "fallback", modelId: "provider/fallback-model" },
    },
    projects: [{
      workspaceKey: "wk",
      workspacePath: "/repo",
      projectName: PROJECT,
      watching: true,
      // Empty on purpose: this harness has no verification-receipt dep, and a
      // non-empty criterion without a trusted receipt is REQUIREMENTS_UNVERIFIED
      // by design. The AUDIT_ONLY convergence here rests on two clean passes.
      acceptanceCriteria: "",
    }],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: null, costCeiling: null },
    triggers: { onGoalVerifiedComplete: false, onTicketCompleted: false, onExecutorHandback: true, manualReaudit: true },
  };
  (h.deps as { generateDirectorText?: unknown }).generateDirectorText = async () => ({
    modelIdentity: "provider/default-model",
    text: JSON.stringify({
      action: "ENTER_WATCHING",
      rationale: "nothing actionable at the moment",
      evidenceRefs: [],
      directive: null,
      verificationScope: null,
      strategyChange: null,
    }),
  });
  const campaign = await h.service.start({
    operatorActionId: "op-watch",
    mode: "UNTIL_CLEAN",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: PROJECT }],
    directorConfig,
  });
  h.state.grantAnswer = {
    granted: true,
    detail: "SAIPEN verified a persistent operator grant",
    grant: {
      authoritySource: "E-6774",
      scope: "continuous_maintenance",
      goalIngress: "goal-0123456789abcdef",
      checkpointDue: false,
      detail: "SAIPEN verified a persistent operator grant",
    },
  };
  await h.service.refreshGrant(campaign.autopilotId, "wk", "/repo");
  return h;
}

test("Z26. §11: ENTER_WATCHING on an unexamined project never certifies quiescence", async (t) => {
  const h = await watchingHarness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await h.service.load((await h.service.list())[0]!.autopilotId) ?? (await h.service.list())[0]!;

  await h.service.step(campaign.autopilotId);

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING", "a watching proposal on zero findings is not convergence");
  assert.notEqual(project.state, "QUIESCENT");
  assert.ok(project.lastSupervisoryDecision?.dispatchedActionId?.startsWith("watch-audit:"),
    "the proposal is honored by dispatching an audit, not by parking");
  assert.equal(h.state.generated.length, 1, "the unexamined source gets an audit iteration");
  assert.equal(project.stop, null);
});

test("Z27. §11: ENTER_WATCHING after a canonical CLEAN_VERIFIED conclusion enters watching", async (t) => {
  const h = await watchingHarness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const listed = (await h.service.list())[0]!;
  const campaign = listed;

  // Two clean passes on the same source: the canonical convergence path.
  await h.service.step(campaign.autopilotId); // opens camp-1 (via watch-audit dispatch)
  finishCampaign(h.state, "camp-1");
  await h.service.step(campaign.autopilotId); // clean pass 1 recorded
  await h.service.step(campaign.autopilotId); // watch-audit dispatch opens camp-2
  finishCampaign(h.state, "camp-2");
  await h.service.step(campaign.autopilotId); // clean pass 2 -> canonical CLEAN_VERIFIED

  let project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "CLEAN_VERIFIED", "two clean passes converge through the canonical path");
  assert.equal(project.directorConclusionStatus, "CLEAN_VERIFIED");

  // D2: a new executor completion fact reopens the converged project.
  const admitted = await h.service.admitDirectorLifecycle(campaign.autopilotId, {
    eventId: "exec-handback-z27",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: "wk",
    sourceIdentity: h.state.identity,
    evidence: ["sessionTurn turn.completed session=executor-session-1"],
    executorSessionId: "executor-session-1",
    executorReplyId: "msg-z27",
    executorReplySummary: "All checks green.",
    outcome: "succeeded",
  });
  assert.equal(admitted.admitted, true, `handback must be admitted (${admitted.reason})`);
  assert.equal(admitted.scheduledReview, true, "a completed handback schedules a fresh review");
  project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING");

  // §11: the reopen RESET the canonical conclusion status and scheduled a
  // review, so the Director's watching proposal must NOT rest the project on
  // the stale certified verdict. The proposal is honored by re-examining the
  // source: idle-after-a-new-fact is not objectively verified clean.
  await h.service.step(campaign.autopilotId);
  project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "RUNNING", "a review scheduled by a new completion fact is not restable by a watching proposal");
  assert.notEqual(project.state, "QUIESCENT");
  assert.equal(h.state.generated.length, 3, "the watching proposal dispatches a fresh audit instead of parking");
  assert.ok(project.lastSupervisoryDecision?.dispatchedActionId?.startsWith("watch-audit:"),
    "the proposal is consumed by the re-examination dispatch");
});
