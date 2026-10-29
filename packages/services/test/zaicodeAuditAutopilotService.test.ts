import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditCampaign,
  type ZaicodeAuditCampaignWaveState,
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
}

function fakeAudit(state: FakeState): ZaicodeAuditAutopilotAuditPort {
  return {
    async settle() {
      state.settleCalls += 1;
    },
    async generate(project) {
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
      state.campaigns.set(campaign.campaignId, campaign);
      state.reports.set(campaign.campaignId, new Map());
      state.generated.push(campaign);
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

test("M. a blocked audit with a rejected report is recorded once, and never re-dispatched", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await started(h);
  await h.service.step(campaign.autopilotId);
  const record = h.state.campaigns.get("camp-1")!;
  record.status = "blocked";
  record.waves[0]!.rejectReason = "the report does not contain \"STATUS: AUDIT_CORE: COMPLETE\"";
  // The report LANDED and was refused. Re-running the wave would either produce
  // the same rejection or pass on different text and bury why the first report
  // was refused, so this must never be retried.
  h.state.reports.get("camp-1")!.set("core", "# AUDIT CORE\nHere is how I would audit this project.\n");

  await h.service.step(campaign.autopilotId);
  await h.service.step(campaign.autopilotId);
  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.iterations.length, 1, "the failure is not a new iteration");
  assert.deepEqual(h.state.retries, [], "a rejected report is a real stop, not a missing artifact");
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

test("N. findings repeated verbatim stop as NO_PROGRESS instead of re-auditing", async (t) => {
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

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "NO_PROGRESS");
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

test("Z3. a closed layer whose bytes did not move blocks instead of re-auditing identical source", async (t) => {
  const h = harness();
  t.after(() => rmSync(h.root, { recursive: true, force: true }));
  const campaign = await waiting(h);

  h.state.layerPhase = "closed";
  // The tree is byte-identical to the revision the audit already judged.
  await h.service.step(campaign.autopilotId);

  const project = (await h.service.load(campaign.autopilotId))!.projects[0]!;
  assert.equal(project.state, "BLOCKED");
  assert.equal(project.stop?.code, "EXECUTOR_NO_SOURCE_CHANGE");
  assert.equal(h.state.generated.length, 1, "re-auditing unchanged bytes would prove nothing");
});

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
