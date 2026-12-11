import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { createZaicodeAuditAutopilotStore } from "../src/zaicode/zaicodeAuditAutopilotStore.js";
import type { ZaicodeAuditAutopilotDeps } from "../src/zaicode/zaicodeAuditAutopilotPorts.js";
import { ZaicodeAuditAutopilotService } from "../src/zaicode/zaicodeAuditAutopilotService.js";

import { applyDirectorCleanConclusion } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";
import { evaluateDirectorCriteria } from "../src/zaicode/zaicodeDirectorEvidenceTrust.js";

const NOW = "2026-12-02T12:00:00.000Z";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };

function missionDirectorConfig(): ZaicodeDirectorConfig {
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

function makeHarness(options: {
  rootDir: string;
  readDirectorPreferences?: ZaicodeAuditAutopilotDeps["readDirectorPreferences"];
}) {
  const store = createZaicodeAuditAutopilotStore({ rootDir: () => options.rootDir });
  const generatedAudits: string[] = [];
  let sourceRev = "sha256:rev-1";
  const service = new ZaicodeAuditAutopilotService({
    store,
    now: () => new Date(NOW),
    readDirectorPreferences: options.readDirectorPreferences,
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
    // The attached-verification machinery (rebound, dispatch) lives behind the
    // Director section, which requires a supervising model to be wired.
    generateDirectorText: async () => ({
      text: JSON.stringify({ action: "OBSERVE_EXECUTOR", rationale: "Watch the executor.", evidenceRefs: [] }),
    }),
  });
  return {
    store,
    service,
    generatedAudits,
    setSourceRev: (rev: string) => { sourceRev = rev; },
  };
}

/** A live UNTIL_CLEAN mission watching wk, already bound to executor session sess-1. */
function seedMission(h: ReturnType<typeof makeHarness>, autopilotId: string): ZaicodeAuditAutopilotCampaign {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId,
    operatorActionId: `op-${autopilotId}`,
    mode: "UNTIL_CLEAN",
    directorConfig: missionDirectorConfig(),
    projects: [WORKSPACE],
    now: NOW,
  });
  const project = campaign.projects[0]!;
  project.state = "RUNNING";
  project.lastExecutorSessionId = "sess-1";
  h.store.save(campaign);
  return campaign;
}

async function enqueue(h: ReturnType<typeof makeHarness>, operatorActionId: string) {
  return h.service.enqueueDirectorOneshot({
    operatorActionId,
    ...WORKSPACE,
    executorSessionId: "sess-1",
  });
}

async function records(h: ReturnType<typeof makeHarness>) {
  return h.service.listDirectorOneshots();
}

function closeCleanIteration(h: ReturnType<typeof makeHarness>, autopilotId: string, sourceIdentity: string): void {
  const campaign = h.store.load(autopilotId)!;
  const project = campaign.projects[0]!;
  const iteration = project.iterations.at(-1);
  if (iteration) {
    iteration.outcome = "clean";
    iteration.outcomeCode = null;
    iteration.completedSourceIdentity = sourceIdentity;
    iteration.completedAt = NOW;
    iteration.combinedSha256 = `combined-${iteration.iteration}`;
    project.campaignId = null;
    project.runId = null;
    project.sourceIdentity = null;
    project.consecutiveClean += 1;
  } else {
    project.iteration += 1;
    project.iterations.push({
      iteration: project.iteration,
      campaignId: `closed-camp-${project.iteration}`,
      runId: `closed-run-${project.iteration}`,
      sourceIdentity,
      completedSourceIdentity: sourceIdentity,
      startedAt: NOW,
      completedAt: NOW,
      waveArtifacts: {},
      combinedSha256: `combined-${project.iteration}`,
      findingIds: [],
      remediationJobIds: [],
      remediationApplied: false,
      outcome: "clean",
      outcomeCode: null,
      failure: null,
    });
  }
  project.state = "RUNNING";
  h.store.save(campaign);
}

// Model the independent verifier at the service boundary. The first clean
// audit alone must leave a request with objective criteria outstanding.
async function certifyUnitFixture(h: ReturnType<typeof makeHarness>, source: string) {
  assert.equal((await h.service.admitDirectorOneshots({})).settled, 0);
  const campaign = h.store.load("ap-mission")!;
  const project = campaign.projects[0]!;
  const prior = project.iterations.at(-1)!;
  project.iteration++;
  project.iterations.push({ ...prior, runId: "independent-second-pass", iteration: project.iteration });
  const result = applyDirectorCleanConclusion(h.store, campaign, project, NOW, null, {
    sourceIdentity: "VERIFIED", tests: "VERIFIED", build: "NOT_APPLICABLE",
    packagedAcceptance: "NOT_APPLICABLE", ticketTerminal: "UNAVAILABLE",
    criteria: evaluateDirectorCriteria(["AC-1"], ["AC-1"]), notes: [],
  }, source);
  assert.equal(result?.state, "CLEAN_VERIFIED");
  h.store.save(campaign);
}

test("Q01. SAIHANDOFF-6 §4: a watching mission receives a real attached verification intent, never a silent settlement", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q01-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  seedMission(h, "ap-mission");
  const request = await enqueue(h, "op-q01");
  const result = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  assert.equal(result.settled, 0, "watching alone never consumes the request");
  assert.equal(result.admitted, 1);
  const admitted = (await records(h)).find((entry) => entry.id === request.id)!;
  assert.equal(admitted.state, "ADMITTED");
  assert.equal(admitted.campaignId, "ap-mission", "the owning mission carries the verification");
  assert.ok(admitted.verification, "a durable verification intent is registered");
  assert.equal(admitted.verification!.acceptanceCriteria, "AC-1");
  assert.equal(admitted.absorbedBy?.recordId, null);
});

test("Q02. SAIHANDOFF-6 §4: a mission waiting for authority cannot verify; the request durably waits instead of settling", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q02-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  const mission = seedMission(h, "ap-mission");
  const loaded = h.store.load(mission.autopilotId)!;
  loaded.projects[0]!.state = "WAITING_AUTHORIZATION";
  h.store.save(loaded);
  const request = await enqueue(h, "op-q02");
  const result = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  assert.equal(result.settled, 0, "an authority-starved mission must not absorb the request");
  assert.equal(result.admitted, 0);
  const waiting = (await records(h)).find((entry) => entry.id === request.id)!;
  assert.equal(waiting.state, "QUEUED");
  assert.equal(waiting.dependency, "WORKSPACE");
});

test("Q03+Q04. SAIHANDOFF-6 §4: different completed turns never merge; each request keeps its own durable intent", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q034-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  seedMission(h, "ap-mission");
  const first = await enqueue(h, "op-q03-first");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  const second = await enqueue(h, "op-q03-second");
  const result = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-2" });
  assert.equal(result.settled, 0, "a different turn is not coverage for this request");
  const secondRecord = (await records(h)).find((entry) => entry.id === second.id)!;
  assert.notEqual(secondRecord.absorbedBy?.recordId, (await records(h)).find((entry) => entry.id === first.id)!.id,
    "requests for different turns are never linked");
  assert.equal(secondRecord.state, "ADMITTED", "the mission carries the second turn's own verification intent");
  assert.ok(secondRecord.verification);
  const firstRecord = (await records(h)).find((entry) => entry.id === first.id)!;
  assert.notEqual(firstRecord.id, secondRecord.id);
  assert.equal((await h.service.list()).length, 1, "no competing campaign was created");
});

test("Q05. SAIHANDOFF-6 §4: cancelling the covering request frees the linked request for its own verification", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q05-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  seedMission(h, "ap-mission");
  const cover = await enqueue(h, "op-q05-cover");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  const follower = await enqueue(h, "op-q05-follower");
  const linked = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  assert.equal(linked.settled, 0, "the follower waits for actual coverage, not a claimed one");
  const followerRecord = (await records(h)).find((entry) => entry.id === follower.id)!;
  assert.equal(followerRecord.state, "QUEUED");
  assert.equal(followerRecord.absorbedBy?.recordId, cover.id, "the link names the actual covering request");

  // Operator cancels the covering request: the follower must be released, not
  // buried with a success it never received. The same admission pass settles
  // the cancelled cover, unlinks the follower and re-admits it independently.
  await h.service.cancelDirectorOneshot(cover.id);
  const release = await h.service.admitDirectorOneshots({});
  const coverAfterCancel = (await records(h)).find((entry) => entry.id === cover.id)!;
  assert.equal(coverAfterCancel.state, "CANCELLED");
  const released = (await records(h)).find((entry) => entry.id === follower.id)!;
  assert.equal(released.state, "ADMITTED", "cancellation propagates; the released request attaches its own verification intent");
  assert.equal(released.absorbedBy?.recordId ?? null, null, "the dead link is fully severed");
  assert.ok(released.verification, "the follower's own durable intent replaced the link");
  assert.equal(release.admitted, 1);
});

test("Q06. SAIHANDOFF-6 §4: a failed covering verification returns the linked request to its own admission", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q06-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  seedMission(h, "ap-mission");
  const cover = await enqueue(h, "op-q06-cover");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  const follower = await enqueue(h, "op-q06-follower");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });

  // The mission is stopped before any verification lands: the cover settles
  // without a verified outcome, so the follower must re-admit independently
  // with its own bounded campaign instead of inheriting a claimed success.
  await h.service.stop("ap-mission", "operator stopped the mission");
  await h.service.admitDirectorOneshots({});
  const coverAfter = (await records(h)).find((entry) => entry.id === cover.id)!;
  assert.equal(coverAfter.state, "SETTLED");
  assert.match(coverAfter.settleReason ?? "", /supervision ended before verifying/);
  const followerAfter = (await records(h)).find((entry) => entry.id === follower.id)!;
  assert.equal(followerAfter.state, "ADMITTED", "failure propagates truthfully; no inherited success");
  assert.equal(followerAfter.absorbedBy?.recordId ?? null, null, "the dead link is fully severed");
  assert.notEqual(followerAfter.campaignId, "ap-mission", "the follower runs its own bounded campaign");
});

test("Q07+Q08. SAIHANDOFF-6 §4: compatible requests share ONE actual verification; drift never settles a wrong source", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q078-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  seedMission(h, "ap-mission");
  const cover = await enqueue(h, "op-q07-cover");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  const follower = await enqueue(h, "op-q07-follower");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  const linked = (await records(h)).find((entry) => entry.id === follower.id)!;
  assert.equal(linked.state, "QUEUED");
  assert.equal(linked.absorbedBy?.recordId, cover.id);
  // The attached intent's wake opened the mission's verification iteration at rev-1.
  const beforeDrift = h.store.load("ap-mission")!;
  assert.ok(beforeDrift.projects[0]!.campaignId, "the mission is auditing the attached verification's source");

  // The source drifts BEFORE the verification completes: the in-flight pass
  // closes against moved bytes, which is NOT coverage for the requested
  // revision. No false success may settle either request.
  h.setSourceRev("sha256:rev-2");
  closeCleanIteration(h, "ap-mission", "sha256:rev-2");
  const drifted = await h.service.admitDirectorOneshots({});
  assert.equal(drifted.settled, 0, "a verification that completed on different bytes covers nothing");
  const coverUnsettled = (await records(h)).find((entry) => entry.id === cover.id)!;
  assert.equal(coverUnsettled.state, "ADMITTED");
  const followerUnsettled = (await records(h)).find((entry) => entry.id === follower.id)!;
  assert.equal(followerUnsettled.state, "QUEUED", "the linked follower inherits no claimed success");

  // Between iterations the mission rebinds the attached intent to the current
  // source (its ordinary rebound) and earns fresh verification there.
  await h.service.step("ap-mission");
  const rebound = (await records(h)).find((entry) => entry.id === cover.id)!;
  assert.equal(rebound.state, "ADMITTED");
  assert.equal(rebound.verification!.sourceIdentity, "sha256:rev-2", "the intent follows the current source");
  closeCleanIteration(h, "ap-mission", "sha256:rev-2");
  await certifyUnitFixture(h, "sha256:rev-2");
  const settled = await h.service.admitDirectorOneshots({});
  assert.equal(settled.settled, 2, "cover and follower settle from the SAME actual outcome");
  const coverAfter = (await records(h)).find((entry) => entry.id === cover.id)!;
  const followerAfter = (await records(h)).find((entry) => entry.id === follower.id)!;
  assert.equal(coverAfter.state, "SETTLED");
  assert.match(coverAfter.settleReason ?? "", /completed with outcome clean/);
  assert.equal(followerAfter.state, "SETTLED");
  assert.match(followerAfter.settleReason ?? "", new RegExp(`shared verification completed by request ${cover.id}`));
});

test("Q09. SAIHANDOFF-6 §4: an attached audit that finds defects keeps the request open until real remediation verifies", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-q09-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => missionDirectorConfig(),
  });
  seedMission(h, "ap-mission");
  const request = await enqueue(h, "op-q09");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });

  // The verification pass finds a defect: the request is NOT satisfied.
  const campaign = h.store.load("ap-mission")!;
  const project = campaign.projects[0]!;
  project.iterations.push({
    iteration: project.iteration + 1,
    campaignId: "defect-camp",
    runId: "defect-run",
    sourceIdentity: "sha256:rev-1",
    completedSourceIdentity: "sha256:rev-1",
    startedAt: NOW,
    completedAt: NOW,
    waveArtifacts: {},
    combinedSha256: "combined-defect",
    findingIds: ["f-1"],
    remediationJobIds: [],
    remediationApplied: false,
    outcome: "findings",
    outcomeCode: null,
    failure: null,
  });
  project.iteration += 1;
  project.findings.push({
    id: "f-1",
    severity: "P1",
    title: "broken behavior",
    evidence: ["repro"],
    affectedFiles: ["a.ts"],
    reproduction: ["run it"],
    resolved: false,
    firstSeenAt: NOW,
  } as never);
  h.store.save(campaign);
  const pending = await h.service.admitDirectorOneshots({});
  assert.equal(pending.settled, 0, "a findings outcome is not verification");
  const open = (await records(h)).find((entry) => entry.id === request.id)!;
  assert.equal(open.state, "ADMITTED", "the request stays open until remediation actually verifies");

  // Remediation lands and a clean pass certifies the same source.
  const remediated = h.store.load("ap-mission")!;
  const remediatedProject = remediated.projects[0]!;
  remediatedProject.findings.forEach((finding) => { finding.resolved = true; });
  h.store.save(remediated);
  closeCleanIteration(h, "ap-mission", "sha256:rev-1");
  await certifyUnitFixture(h, "sha256:rev-1");
  const settled = await h.service.admitDirectorOneshots({});
  assert.equal(settled.settled, 1, "the request settles only from the actual post-remediation outcome");
  const done = (await records(h)).find((entry) => entry.id === request.id)!;
  assert.equal(done.state, "SETTLED");
  assert.match(done.settleReason ?? "", /completed with outcome clean/);
});

test("§5. SAIHANDOFF-6 §5: a missing Director policy waits durably and wakes when configuration arrives", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-t686-nopolicy-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  let preferences: ZaicodeDirectorConfig | null = null;
  const h = makeHarness({
    rootDir,
    readDirectorPreferences: async () => preferences,
  });
  const request = await enqueue(h, "op-nopolicy");
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const result = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
    assert.equal(result.refused, 1);
    assert.equal(result.settled, 0, "a configuration dependency never consumes the request");
  }
  const waiting = (await records(h)).find((entry) => entry.id === request.id)!;
  assert.equal(waiting.state, "QUEUED");
  assert.equal(waiting.dependency, "MODEL_CONFIG");

  // The operator configures the Director (authoritative settings change):
  // the next admission trigger -- the settings wake path -- picks it up.
  preferences = missionDirectorConfig();
  const woken = await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  assert.equal(woken.admitted, 1, "the durably waiting request resumes the moment policy exists");
  const admitted = (await records(h)).find((entry) => entry.id === request.id)!;
  assert.equal(admitted.state, "ADMITTED");
});

for (const state of ["CANCELLED", "SETTLED", "missing"] as const) {
  test("orphaned link persists across restart when only the cover is " + state, async (t) => {
    const rootDir = mkdtempSync(join(tmpdir(), "zaicode-unlink-"));
    t.after(() => rmSync(rootDir, { recursive: true, force: true }));
    const h = makeHarness({ rootDir });
    const cover = await enqueue(h, "cover");
    const follower = await enqueue(h, "follower");
    await h.store.updateDirectorOneshots((records) => ({
      records: records.filter((r) => r.id !== cover.id || state !== "missing").map((r) => r.id === cover.id
        ? { ...r, state: state === "CANCELLED" ? "CANCELLED" : "SETTLED", settleReason: "verification x completed with outcome clean" }
        : { ...r, absorbedBy: { recordId: cover.id, campaignId: "old", reason: "pending" } }),
      result: null,
    }));
    const restarted = makeHarness({ rootDir });
    const pass = await restarted.service.admitDirectorOneshots({ immediateRecordId: "unrelated" });
    assert.equal(pass.settled, 0);
    const saved = h.store.listDirectorOneshots().find((r) => r.id === follower.id)!;
    assert.equal(saved.absorbedBy, null);
    assert.equal(saved.state, "QUEUED");
    assert.equal(saved.attempts, 0);
  });
}

test("waiting followers leave the admission limit available for independent work", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-follower-fairness-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const h = makeHarness({ rootDir, readDirectorPreferences: async () => missionDirectorConfig() });
  seedMission(h, "mission");
  await enqueue(h, "cover");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  for (let i = 0; i < 7; i++) {
    await enqueue(h, "waiting-" + i);
    await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  }
  const unrelated = await enqueue(h, "other-turn");
  assert.equal((await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-2" })).admitted, 1);
  const all = await records(h);
  assert.equal(all.find((r) => r.id === unrelated.id)?.state, "ADMITTED");
  assert.equal(all.filter((r) => r.state === "QUEUED" && r.absorbedBy?.recordId).length, 7);
});

test("a policy change on the same executor turn cannot share earlier verification", async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "zaicode-follower-scope-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const preferences = missionDirectorConfig();
  const h = makeHarness({ rootDir, readDirectorPreferences: async () => preferences });
  seedMission(h, "mission");
  await enqueue(h, "deep");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  preferences.budgets.auditDepth = "quick";
  const follower = await enqueue(h, "quick");
  await h.service.admitDirectorOneshots({ sessionId: "sess-1", executorTurnId: "turn-1" });
  const queued = (await records(h)).find((r) => r.id === follower.id)!;
  assert.equal(queued.state, "QUEUED");
  assert.equal(queued.absorbedBy, null);
  assert.equal(queued.dependency, "WORKSPACE");
});
