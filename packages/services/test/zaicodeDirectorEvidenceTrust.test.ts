import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import {
  buildCleanConclusion,
  evaluateDirectorCompletion,
} from "../src/zaicode/zaicodeDirectorConclusion.js";
import {
  evaluateDirectorCriteria,
  readSaipenTicketTerminal,
  readTrustedDirectorReceipt,
  resolveDirectorVerificationTrust,
} from "../src/zaicode/zaicodeDirectorEvidenceTrust.js";

const NOW = "2026-11-22T00:00:00.000Z";
const OLD_SOURCE = "git:head-1:aaaa";
const SOURCE = "git:head-2:bbbb";

function directorConfig(dir: string, acceptanceCriteria: string, extra: Partial<ZaicodeDirectorConfig> = {}): ZaicodeDirectorConfig {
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
    projects: [
      {
        workspaceKey: "wk",
        workspacePath: dir,
        projectName: "Repo",
        watching: true,
        acceptanceCriteria,
      },
    ],
    budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 3, costCeiling: null },
    triggers: {
      onGoalVerifiedComplete: true,
      onTicketCompleted: true,
      onExecutorHandback: true,
      manualReaudit: true,
    },
    ...extra,
  };
}

function iteration(number: number, sourceIdentity: string, outcome: ZaicodeAuditAutopilotIteration["outcome"]): ZaicodeAuditAutopilotIteration {
  return {
    iteration: number,
    campaignId: `camp-${number}`,
    runId: `run-${number}`,
    sourceIdentity,
    completedSourceIdentity: sourceIdentity,
    startedAt: NOW,
    completedAt: NOW,
    waveArtifacts: {},
    combinedSha256: null,
    findingIds: [],
    remediationJobIds: [],
    remediationApplied: outcome === "findings",
    outcome,
    outcomeCode: null,
    failure: null,
  };
}

function fixture(
  dir: string,
  options: { acceptanceCriteria?: string; cleanPasses?: number; includeRepair?: boolean } = {},
): { campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject } {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "BOUNDED",
    maxIterations: 3,
    projects: [{ workspaceKey: "wk", workspacePath: dir, projectName: "Repo" }],
    directorConfig: directorConfig(dir, options.acceptanceCriteria ?? ""),
    now: NOW,
  });
  const project = campaign.projects[0]!;
  project.sourceIdentity = SOURCE;
  const cleanPasses = options.cleanPasses ?? 2;
  project.iterations = [
    ...(options.includeRepair === false ? [] : [iteration(1, OLD_SOURCE, "findings")]),
    ...Array.from({ length: cleanPasses }, (_, index) => iteration(index + 2, SOURCE, "clean")),
  ];
  return { campaign, project };
}

function writeReceipt(root: string, name: string, body: Record<string, unknown>): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${name}.json`), JSON.stringify(body, null, 2), "utf8");
}

function trustedReceipt(root: string, name: string, kind: string, dir: string, sourceIdentity: string = SOURCE): string {
  writeReceipt(root, name, {
    kind,
    workspacePath: dir,
    sourceIdentity,
    exitCode: 0,
    command: kind === "TEST_EXECUTION" ? "node --test" : "pnpm run build",
    startedAt: NOW,
    finishedAt: NOW,
  });
  return name;
}

function claim(overrides: Partial<ZaicodeDirectorVerificationReceipt> = {}): ZaicodeDirectorVerificationReceipt {
  return {
    sourceIdentity: SOURCE,
    workType: "IMPLEMENTATION_WORK",
    testsPassed: true,
    buildMatches: true,
    ticketTerminal: true,
    provenance: ["node --test -> exit 0"],
    ...overrides,
  };
}

test("trusted execution receipts for another objective cannot certify Direct Review on identical source", async (t) => {
  const { dir, receipts } = workspace(t);
  const execution = { kind: "TEST_EXECUTION", workspacePath: dir, sourceIdentity: SOURCE,
    verificationCycleKey: "old-objective", exitCode: 0, command: "node --test", startedAt: NOW, finishedAt: NOW };
  writeReceipt(receipts, "old-test", execution);
  writeReceipt(receipts, "current-test", { ...execution, verificationCycleKey: "new-objective" });
  const context = { workspacePath: dir, sourceIdentity: SOURCE, verificationCycleKey: "new-objective", receiptsRoot: receipts };
  const old = await resolveDirectorVerificationTrust(claim({ testReceiptRef: "old-test" }), context);
  const current = await resolveDirectorVerificationTrust(claim({ testReceiptRef: "current-test" }), context);
  assert.equal(old.tests, "UNVERIFIED");
  assert.equal(current.tests, "VERIFIED");
});

function workspace(t: test.TestContext): { dir: string; receipts: string } {
  const root = mkdtempSync(join(tmpdir(), "zcode-director-trust-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "project");
  const receipts = join(root, "receipts");
  mkdirSync(dir, { recursive: true });
  mkdirSync(receipts, { recursive: true });
  return { dir, receipts };
}

/**
 * A SAIPEN 0.x project whose `saipen json` lists one task, and a ticket reader
 * that asks it through the real snapshot path with the process call stubbed.
 */
function saipenTask(
  dir: string,
  id: string,
  status: "todo" | "active" | "blocked" | "done",
): (workspacePath: string, ticketId: string) => ReturnType<typeof readSaipenTicketTerminal> {
  mkdirSync(join(dir, ".saipen"), { recursive: true });
  writeFileSync(join(dir, ".saipen", "format"), "saipen-rebirth 1\n", "utf8");
  const json = JSON.stringify({
    schema: "saipen.v1",
    version: "0.0.1",
    present: true,
    root: dir,
    goal: null,
    checkpoint: null,
    memory: [],
    checks_configured: [],
    evidence: { proof: [], problems: [] },
    inbox: { pending: [], taken: [] },
    tasks: [{ id, title: "the work", status, priority: 1, after: [], waiting_on: [], accept: [], created: NOW, updated: NOW }],
  });
  return (workspacePath, ticketId) =>
    readSaipenTicketTerminal(workspacePath, ticketId, { saipen0: { exe: "saipen-stub", run: async () => json } });
}

test("A: two clean audits plus an arbitrary workspace JSON never reach CLEAN_VERIFIED", async (t) => {
  const { dir, receipts } = workspace(t);
  const { campaign, project } = fixture(dir);
  // The executor writes its own JSON claim: no receipt refs, no ticket, no proof.
  const claimed = claim();
  const trust = await resolveDirectorVerificationTrust(claimed, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
  });
  assert.equal(trust.tests, "UNVERIFIED");
  assert.equal(trust.build, "UNVERIFIED");
  const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
  assert.notEqual(record?.conclusionStatus, "CLEAN_VERIFIED");
  assert.equal(record?.conclusionStatus, "VERIFICATION_PENDING");
});

test("B: implementation work without a verified build receipt is BUILD_UNVERIFIED, even when buildMatches is true or null", async (t) => {
  const { dir, receipts } = workspace(t);
  trustedReceipt(receipts, "tests-1", "TEST_EXECUTION", dir);
  for (const buildMatches of [true, null]) {
    const { campaign, project } = fixture(dir);
    const claimed = claim({ testsPassed: true, testReceiptRef: "tests-1", buildMatches });
    const trust = await resolveDirectorVerificationTrust(claimed, {
      workspacePath: dir,
      sourceIdentity: SOURCE,
      receiptsRoot: receipts,
    });
    assert.equal(trust.tests, "VERIFIED");
    assert.equal(trust.build, "UNVERIFIED");
    const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
    assert.equal(record?.conclusionStatus, "BUILD_UNVERIFIED");
  }
});

test("C: ticketTerminal:true in the workspace JSON cannot close a ticket SAIPEN still lists as open", async (t) => {
  const { dir, receipts } = workspace(t);
  const readTicketTerminal = saipenTask(dir, "T600", "todo");
  trustedReceipt(receipts, "tests-1", "TEST_EXECUTION", dir);
  trustedReceipt(receipts, "build-1", "BUILD", dir);
  const { campaign, project } = fixture(dir);
  const claimed = claim({ testReceiptRef: "tests-1", buildReceiptRef: "build-1", ticketTerminal: true, ticketId: "T600" });
  assert.equal(await readTicketTerminal(dir, "T600"), "OPEN");
  const trust = await resolveDirectorVerificationTrust(claimed, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
    readTicketTerminal,
  });
  assert.equal(trust.ticketTerminal, "OPEN");
  const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
  assert.notEqual(record?.conclusionStatus, "CLEAN_VERIFIED");
  assert.equal(record?.conclusionStatus, "VERIFICATION_PENDING");
});

test("C2: a retired 8.x BOARD.md listing the ticket as done proves nothing: the ticket state is UNAVAILABLE", async (t) => {
  const { dir } = workspace(t);
  mkdirSync(join(dir, ".saipen"), { recursive: true });
  writeFileSync(join(dir, ".saipen", "BOARD.md"), "# Board\n## DONE\n- [x] T-600 shipped\n", "utf8");
  assert.equal(await readSaipenTicketTerminal(dir, "T-600"), "UNAVAILABLE");
});

test("D: two unrelated verifiedCriteria never satisfy two acceptance criteria", async (t) => {
  const { dir, receipts } = workspace(t);
  trustedReceipt(receipts, "tests-1", "TEST_EXECUTION", dir);
  trustedReceipt(receipts, "build-1", "BUILD", dir);
  const { campaign, project } = fixture(dir, { acceptanceCriteria: "CLI exits 0 on empty input\nNo network call on startup" });
  const claimed = claim({
    testReceiptRef: "tests-1",
    buildReceiptRef: "build-1",
    verifiedCriteria: ["unrelated one", "unrelated two"],
  });
  const trust = await resolveDirectorVerificationTrust(claimed, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
    requiredCriteria: ["CLI exits 0 on empty input", "No network call on startup"],
  });
  assert.equal(trust.criteria.satisfied, "UNVERIFIED");
  assert.equal(trust.criteria.matched.length, 0);
  assert.equal(trust.criteria.unrelatedVerified.length, 2);
  const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
  assert.equal(record?.conclusionStatus, "REQUIREMENTS_UNVERIFIED");
});

test("E: one criterion repeated twice is never counted as two", async (t) => {
  const { dir, receipts } = workspace(t);
  trustedReceipt(receipts, "tests-1", "TEST_EXECUTION", dir);
  trustedReceipt(receipts, "build-1", "BUILD", dir);
  const { campaign, project } = fixture(dir, { acceptanceCriteria: "CLI exits 0 on empty input\nNo network call on startup" });
  const claimed = claim({
    testReceiptRef: "tests-1",
    buildReceiptRef: "build-1",
    verifiedCriteria: ["CLI exits 0 on empty input", "CLI exits 0 on empty input"],
  });
  const criteria = evaluateDirectorCriteria(
    ["CLI exits 0 on empty input", "No network call on startup"],
    claimed.verifiedCriteria,
  );
  assert.equal(criteria.matched.length, 1);
  assert.deepEqual(criteria.duplicateVerified, ["cli exits 0 on empty input"]);
  const trust = await resolveDirectorVerificationTrust(claimed, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
    requiredCriteria: ["CLI exits 0 on empty input", "No network call on startup"],
  });
  const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
  assert.equal(record?.conclusionStatus, "REQUIREMENTS_UNVERIFIED");
});

test("F: trusted test and build receipts plus a terminal SAIPEN ticket reach CLEAN_VERIFIED", async (t) => {
  const { dir, receipts } = workspace(t);
  const readTicketTerminal = saipenTask(dir, "T600", "done");
  trustedReceipt(receipts, "tests-1", "TEST_EXECUTION", dir);
  trustedReceipt(receipts, "build-1", "BUILD", dir);
  const { campaign, project } = fixture(dir, { acceptanceCriteria: "CLI exits 0 on empty input" });
  const claimed = claim({
    testReceiptRef: "tests-1",
    buildReceiptRef: "build-1",
    ticketId: "T600",
    verifiedCriteria: ["CLI exits 0 on empty input"],
  });
  const trust = await resolveDirectorVerificationTrust(claimed, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
    requiredCriteria: ["CLI exits 0 on empty input"],
    readTicketTerminal,
  });
  assert.equal(trust.tests, "VERIFIED");
  assert.equal(trust.build, "VERIFIED");
  assert.equal(trust.ticketTerminal, "VERIFIED");
  assert.equal(trust.criteria.satisfied, "VERIFIED");
  const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
  assert.equal(record?.conclusionStatus, "CLEAN_VERIFIED");
});

test("G: an audit-only task without a code delta keeps its legitimate no-code completion path", async (t) => {
  const { dir, receipts } = workspace(t);
  const { campaign, project } = fixture(dir, { includeRepair: false });
  const claimed = claim({ workType: "AUDIT_ONLY", testsPassed: true, buildMatches: null, ticketTerminal: null });
  const trust = await resolveDirectorVerificationTrust(claimed, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
  });
  const record = buildCleanConclusion(campaign, project, NOW, claimed, trust);
  assert.equal(record?.conclusionStatus, "CLEAN_VERIFIED");
});

test("a receipt ref pointing outside the trusted root is not trusted, and a mismatched receipt is a proven failure", async (t) => {
  const { dir, receipts } = workspace(t);
  // A ref into the workspace itself must never resolve.
  mkdirSync(join(dir, "receipts"), { recursive: true });
  writeFileSync(join(dir, "receipts", "fake.json"), JSON.stringify({ kind: "TEST_EXECUTION" }), "utf8");
  const escape = readTrustedDirectorReceipt(receipts, "../project/receipts/fake", {
    kind: "TEST_EXECUTION",
    workspacePath: dir,
    sourceIdentity: SOURCE,
  });
  assert.equal(escape.ok, false);

  trustedReceipt(receipts, "stale", "TEST_EXECUTION", dir, OLD_SOURCE);
  const stale = readTrustedDirectorReceipt(receipts, "stale", {
    kind: "TEST_EXECUTION",
    workspacePath: dir,
    sourceIdentity: SOURCE,
  });
  assert.deepEqual(stale.ok, false);
  if (!stale.ok) assert.equal(stale.level, "FAILED");
});

test("stale and absent receipts resolve to UNVERIFIED/FAILED source identity, never to a pass", async (t) => {
  const { dir, receipts } = workspace(t);
  const trust = await resolveDirectorVerificationTrust(claim({ sourceIdentity: OLD_SOURCE }), {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
  });
  assert.equal(trust.sourceIdentity, "FAILED");
  assert.equal(trust.tests, "UNVERIFIED");
  const empty = await resolveDirectorVerificationTrust(null, {
    workspacePath: dir,
    sourceIdentity: SOURCE,
    receiptsRoot: receipts,
  });
  assert.equal(empty.tests, "UNVERIFIED");
  assert.equal(empty.criteria.satisfied, "NOT_APPLICABLE");
});

test("evaluateDirectorCompletion distinguishes unknown from false for mandatory build and ticket gates", () => {
  const base = {
    workType: "IMPLEMENTATION_WORK" as const,
    sourceIdentity: SOURCE,
    priorSourceIdentity: OLD_SOURCE,
    testsPassed: true,
    auditAccepted: true,
    auditFindingIds: [],
    acceptanceCriteria: [],
    blockers: [],
    executorHandback: true,
  };
  const unknownBuild = evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...base,
    buildMatches: null,
    ticketTerminal: true,
    gates: { buildRequired: true, ticketRequired: true },
  });
  assert.equal(unknownBuild.accepted, false);
  assert.match(unknownBuild.reason, /build\/runtime parity is required/);

  const unknownTicket = evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...base,
    buildMatches: true,
    ticketTerminal: null,
    gates: { buildRequired: true, ticketRequired: true },
  });
  assert.equal(unknownTicket.accepted, false);
  assert.match(unknownTicket.reason, /authoritative SAIPEN state/);

  const verified = evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...base,
    buildMatches: true,
    ticketTerminal: true,
    gates: { buildRequired: true, ticketRequired: true },
  });
  assert.equal(verified.accepted, true);
});
