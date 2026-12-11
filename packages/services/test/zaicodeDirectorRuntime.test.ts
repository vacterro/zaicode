import assert from "node:assert/strict";
import test from "node:test";
import {
  admitLifecycleEvent,
  buildCleanConclusion,
  cleanVerification,
  defaultModelCallLimit,
  directorStopForCampaign,
  evaluateDirectorCompletion,
  evaluateDirectorStop,
  lifecycleRecordKey,
  triggerAllows,
  type DirectorCompletionEvidence,
} from "../src/zaicode/zaicodeDirectorRuntime.js";
import { zaicodeAuditAutopilotNewCampaign, type ZaicodeAuditAutopilotCampaign, type ZaicodeAuditAutopilotProject } from "@zcode/shared";

const NOW = "2026-11-22T00:00:00.000Z";

function campaign(): { campaign: ZaicodeAuditAutopilotCampaign; project: ZaicodeAuditAutopilotProject } {
  const record = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "BOUNDED",
    maxIterations: 3,
    directorConfig: {
      enabled: true,
      modelId: "provider/model",
      mode: "BOUNDED",
      policy: { kind: "default", version: "1.0.0" },
      modelPolicy: {
        projectModelIds: {},
        reasoningEffort: null,
        fallback: { mode: "fail_closed", modelId: null },
      },
      projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo", watching: true, acceptanceCriteria: "" }],
      budgets: { auditDepth: "deep", maxConcurrency: 1, maxIterations: 3, costCeiling: null },
      triggers: {
        onGoalVerifiedComplete: true,
        onTicketCompleted: true,
        onExecutorHandback: true,
        manualReaudit: true,
      },
    },
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    now: NOW,
  });
  return { campaign: record, project: record.projects[0]! };
}

const EVENT = {
  eventId: "job-1",
  at: NOW,
  kind: "TICKET_TERMINAL" as const,
  workspaceKey: "wk",
  sourceIdentity: "git:head-1",
  evidence: ["job job-1 succeeded"],
};

test("D1/T2: one terminal event admits exactly one review", () => {
  const { campaign: record, project } = campaign();
  const first = admitLifecycleEvent(record, project, EVENT);
  assert.equal(first.admitted, true);
  record.directorEvents ??= [];
  record.directorEvents.push(first.record!);
  const second = admitLifecycleEvent(record, project, EVENT);
  assert.equal(second.admitted, false);
  assert.match(second.reason, /already admitted/);
  assert.equal(record.directorEvents.length, 1);
});

test("D1/T3: ten re-deliveries still produce one logical review", () => {
  const { campaign: record, project } = campaign();
  const admitted = [admitLifecycleEvent(record, project, EVENT)];
  record.directorEvents = admitted.flatMap((entry) => (entry.record ? [entry.record] : []));
  for (let index = 0; index < 10; index += 1) {
    admitted.push(admitLifecycleEvent(record, project, EVENT));
  }
  assert.equal(admitted.filter((entry) => entry.admitted).length, 1);
});

test("D1: a disabled trigger refuses admission", () => {
  const { campaign: record, project } = campaign();
  record.directorConfig!.triggers.onTicketCompleted = false;
  assert.equal(admitLifecycleEvent(record, project, EVENT).admitted, false);
  assert.equal(triggerAllows(record.directorConfig!.triggers, "TICKET_TERMINAL"), false);
});

test("D1: different events on a different source have different keys", () => {
  const a = lifecycleRecordKey(EVENT);
  const b = lifecycleRecordKey({ ...EVENT, eventId: "job-2" });
  assert.notEqual(a, b);
});

const BASE_EVIDENCE: DirectorCompletionEvidence = {
  workType: "IMPLEMENTATION_WORK",
  sourceIdentity: "git:head-2",
  priorSourceIdentity: "git:head-1",
  testsPassed: true,
  buildMatches: true,
  ticketTerminal: true,
  auditAccepted: true,
  auditFindingIds: [],
  acceptanceCriteria: [],
  blockers: [],
  executorHandback: true,
};

test("D2/T4: false DONE without tests is sent back for verification", () => {
  const verdict = evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...BASE_EVIDENCE,
    testsPassed: false,
  });
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reason, /test/);
});

test("D2/T5: a valid audit-only task needs no code delta", () => {
  const verdict = evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...BASE_EVIDENCE,
    workType: "AUDIT_ONLY",
    sourceIdentity: "git:head-1",
    priorSourceIdentity: "git:head-1",
  });
  assert.equal(verdict.accepted, true);
});

test("D2: blockers and unresolved findings are never accepted", () => {
  assert.equal(evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...BASE_EVIDENCE,
    blockers: ["external dependency"],
  }).accepted, false);
  assert.equal(evaluateDirectorCompletion("GOAL_VERIFIED_COMPLETE", {
    ...BASE_EVIDENCE,
    auditFindingIds: ["CORE-1"],
  }).accepted, false);
});

test("D4/T11: replaying one clean record does not count as two passes", () => {
  const pass = { runId: "run-1", sourceIdentity: "git:head-2", findings: 0, auditSucceeded: true };
  assert.equal(cleanVerification([pass, pass], "git:head-2").verified, false);
});

test("D4/T12: two distinct clean runs on the same source verify clean", () => {
  const a = { runId: "run-1", sourceIdentity: "git:head-2", findings: 0, auditSucceeded: true };
  const b = { runId: "run-2", sourceIdentity: "git:head-2", findings: 0, auditSucceeded: true };
  assert.equal(cleanVerification([a, b], "git:head-2").verified, true);
  assert.equal(cleanVerification([a, b], "git:head-3").verified, false);
});

test("D4: source drift does not verify clean", () => {
  const a = { runId: "run-1", sourceIdentity: "git:head-1", findings: 0, auditSucceeded: true };
  const b = { runId: "run-2", sourceIdentity: "git:head-2", findings: 0, auditSucceeded: true };
  assert.equal(cleanVerification([a, b], "git:head-2").verified, false);
});

test("D5/T14: model-call ceiling stops dispatch before another paid call", () => {
  const reason = evaluateDirectorStop({
    operatorStopped: false,
    hardWait: false,
    modelCallsUsed: 24,
    modelCallLimit: 24,
    costKnown: false,
    cost: null,
    costCeiling: null,
    iteration: 2,
    maxIterations: null,
    openIterations: 0,
    maxConcurrency: 1,
    lastFindingIds: [],
    currentFindingIds: [],
  });
  assert.equal(reason, "MODEL_CALL_LIMIT");
  assert.equal(defaultModelCallLimit("UNTIL_CLEAN", null), 24);
});

test("D5: unknown cost still has a bounded call limit", () => {
  assert.equal(defaultModelCallLimit("BOUNDED", 2), 6);
  assert.ok(defaultModelCallLimit("UNTIL_CLEAN", null) > 0);
});

test("D4: no-progress distinguishes a repeated finding from active work", () => {
  const input = {
    operatorStopped: false,
    hardWait: false,
    modelCallsUsed: 1,
    modelCallLimit: 24,
    costKnown: false,
    cost: null,
    costCeiling: null,
    iteration: 2,
    maxIterations: null,
    openIterations: 0,
    maxConcurrency: 1,
    lastFindingIds: ["CORE-1"],
    currentFindingIds: ["CORE-1"],
  };
  assert.equal(evaluateDirectorStop(input), "NO_PROGRESS");
  assert.equal(evaluateDirectorStop({ ...input, currentFindingIds: ["CORE-2"] }), "NONE");
});

test("T-686 §9: an active escalation replaces the NO_PROGRESS stop with stronger supervision", () => {
  const input = {
    operatorStopped: false,
    hardWait: false,
    modelCallsUsed: 1,
    modelCallLimit: 24,
    costKnown: false,
    cost: null,
    costCeiling: null,
    iteration: 2,
    maxIterations: null,
    openIterations: 0,
    maxConcurrency: 1,
    lastFindingIds: ["CORE-1"],
    currentFindingIds: ["CORE-1"],
  };
  // The shared transition already selected a materially different strategy and
  // stored its directive; stopping here would throw that rung away.
  assert.equal(evaluateDirectorStop({ ...input, escalationActive: true }), "NONE");
  // Without a directive the same facts still park the campaign honestly.
  assert.equal(evaluateDirectorStop({ ...input, escalationActive: false }), "NO_PROGRESS");
});

test("R5/D1: GOAL_CLAIMED_COMPLETE, TICKET_TERMINAL, and JOB_TERMINAL have distinct trigger semantics", () => {
  const triggers = {
    onGoalVerifiedComplete: true,
    onGoalClaimedComplete: false,
    onTicketCompleted: true,
    onExecutorHandback: true,
    onJobTerminal: false,
    manualReaudit: true,
  };
  assert.equal(triggerAllows(triggers, "TICKET_TERMINAL"), true);
  assert.equal(triggerAllows(triggers, "GOAL_CLAIMED_COMPLETE"), false);
  assert.equal(triggerAllows(triggers, "JOB_TERMINAL"), false);
  assert.equal(triggerAllows({ ...triggers, onTicketCompleted: false, onGoalClaimedComplete: true }, "GOAL_CLAIMED_COMPLETE"), true);
  assert.equal(triggerAllows({ ...triggers, onTicketCompleted: false, onGoalClaimedComplete: true }, "TICKET_TERMINAL"), false);
});

test("R11/D5: concurrency wait returns WAITING_FOR_AUDIT_SLOT, never MODEL_CALL_LIMIT", () => {
  const reason = evaluateDirectorStop({
    operatorStopped: false,
    hardWait: false,
    modelCallsUsed: 3,
    modelCallLimit: 24,
    nextDispatchCost: 3,
    costKnown: false,
    cost: null,
    costCeiling: null,
    iteration: 1,
    maxIterations: null,
    openIterations: 1,
    maxConcurrency: 1,
    lastFindingIds: [],
    currentFindingIds: [],
  });
  assert.equal(reason, "WAITING_FOR_AUDIT_SLOT");
});

test("R12/D5: directorStopForCampaign reads real post-remediation finding history and skips NO_PROGRESS while executor works", () => {
  const { campaign: record, project } = campaign();
  record.directorBudget = {
    modelCallsUsed: 6,
    modelCallLimit: 24,
    auditIterationsOpened: 2,
    modelDispatchesReserved: 0,
    modelDispatchesCompleted: 6,
    costKnown: false,
    cost: null,
  };
  project.iterations = [
    {
      iteration: 1, campaignId: "c1", runId: "r1", sourceIdentity: "git:1", completedSourceIdentity: "git:2",
      startedAt: NOW, completedAt: NOW, waveArtifacts: {}, combinedSha256: "h1",
      findingIds: ["core:CORE-1"], remediationJobIds: ["fix-1"], remediationApplied: true,
      outcome: "findings", outcomeCode: "FINDINGS_REQUIRE_REMEDIATION", failure: null,
    },
    {
      iteration: 2, campaignId: "c2", runId: "r2", sourceIdentity: "git:2", completedSourceIdentity: "git:2",
      startedAt: NOW, completedAt: NOW, waveArtifacts: {}, combinedSha256: "h2",
      findingIds: ["core:CORE-1"], remediationJobIds: [], remediationApplied: false,
      outcome: "findings", outcomeCode: "FINDINGS_REQUIRE_REMEDIATION", failure: null,
    },
  ];
  assert.equal(directorStopForCampaign(record, project), "NO_PROGRESS");
  project.state = "WAITING_EXECUTOR";
  assert.equal(directorStopForCampaign(record, project), "WAITING_FOR_EXECUTOR");
});

test("R6/R7/R8/R16/D3: buildCleanConclusion never fabricates test/build/criteria verification", () => {
  const { campaign: record, project } = campaign();
  project.sourceIdentity = "git:fixed";
  project.iterations = [
    {
      iteration: 1, campaignId: "c1", runId: "r1", sourceIdentity: "git:bug", completedSourceIdentity: "git:fixed",
      startedAt: NOW, completedAt: NOW, waveArtifacts: {}, combinedSha256: "h1",
      findingIds: ["core:CORE-1"], remediationJobIds: ["fix-1"], remediationApplied: true,
      outcome: "findings", outcomeCode: "DEFECTS_REPAIRED", failure: null,
    },
    {
      iteration: 2, campaignId: "c2", runId: "r2", sourceIdentity: "git:fixed", completedSourceIdentity: "git:fixed",
      startedAt: NOW, completedAt: NOW, waveArtifacts: {}, combinedSha256: "h2",
      findingIds: [], remediationJobIds: [], remediationApplied: false,
      outcome: "clean", outcomeCode: "CLEAN_ITERATION", failure: null,
    },
    {
      iteration: 3, campaignId: "c3", runId: "r3", sourceIdentity: "git:fixed", completedSourceIdentity: "git:fixed",
      startedAt: NOW, completedAt: NOW, waveArtifacts: {}, combinedSha256: "h3",
      findingIds: [], remediationJobIds: [], remediationApplied: false,
      outcome: "clean", outcomeCode: "CONVERGED", failure: null,
    },
  ];

  // R6: two clean passes after remediation without test receipt -> VERIFICATION_PENDING, NOT CLEAN_VERIFIED.
  const withoutTests = buildCleanConclusion(record, project, NOW, null);
  assert.ok(withoutTests);
  assert.equal(withoutTests.conclusionStatus, "VERIFICATION_PENDING");
  assert.notEqual(withoutTests.state, "CLEAN_VERIFIED");

  // R16: stale receipt from old source identity is rejected.
  const staleReceipt = buildCleanConclusion(record, project, NOW, {
    sourceIdentity: "git:bug",
    testsPassed: true,
    buildMatches: true,
    ticketTerminal: true,
    provenance: ["old test run"],
  });
  assert.equal(staleReceipt?.conclusionStatus, "VERIFICATION_PENDING");

  // Packaged acceptance required but unverified -> BUILD_UNVERIFIED.
  const missingPackaged = buildCleanConclusion(record, project, NOW, {
    sourceIdentity: "git:fixed",
    testsPassed: true,
    buildMatches: true,
    packagedAcceptanceRequired: true,
    packagedAcceptancePassed: false,
    ticketTerminal: true,
    provenance: ["unit tests pass, packaged pending"],
  }, {
    sourceIdentity: "VERIFIED",
    tests: "VERIFIED",
    build: "VERIFIED",
    packagedAcceptance: "UNVERIFIED",
    ticketTerminal: "UNAVAILABLE",
    criteria: { required: [], matched: [], unmatched: [], duplicateVerified: [], unrelatedVerified: [], satisfied: "NOT_APPLICABLE" },
    notes: ["controlled trusted runner"],
  });
  assert.equal(missingPackaged?.conclusionStatus, "BUILD_UNVERIFIED");

  // R7: matching passing tests + build + packaged -> CLEAN_VERIFIED.
  const verified = buildCleanConclusion(record, project, NOW, {
    sourceIdentity: "git:fixed",
    testsPassed: true,
    buildMatches: true,
    packagedAcceptanceRequired: true,
    packagedAcceptancePassed: true,
    ticketTerminal: true,
    provenance: ["unit+packaged pass on git:fixed"],
  }, {
    sourceIdentity: "VERIFIED",
    tests: "VERIFIED",
    build: "VERIFIED",
    packagedAcceptance: "VERIFIED",
    ticketTerminal: "UNAVAILABLE",
    criteria: { required: [], matched: [], unmatched: [], duplicateVerified: [], unrelatedVerified: [], satisfied: "NOT_APPLICABLE" },
    notes: ["controlled trusted runner"],
  });
  assert.equal(verified?.conclusionStatus, "CLEAN_VERIFIED");
  assert.equal(verified?.state, "CLEAN_VERIFIED");
});
