import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateA3AutopilotPrecedence,
  ZAICODE_AUDIT_AUTOPILOT_CLEAN_ITERATIONS,
  zaicodeAuditAutopilotBeginPublishing,
  zaicodeAuditAutopilotBeginReaudit,
  zaicodeAuditAutopilotCanTransition,
  zaicodeAuditAutopilotEnterQuiescent,
  zaicodeAuditAutopilotHoldsWorkspace,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotOpenFindings,
  zaicodeAuditAutopilotPause,
  zaicodeAuditAutopilotProject,
  zaicodeAuditAutopilotResume,
  zaicodeAuditAutopilotRollUp,
  zaicodeAuditAutopilotRunnable,
  zaicodeAuditAutopilotWatchable,
  zaicodeAuditAutopilotStop,
  zaicodeAuditAutopilotWorkspaceConflict,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditAutopilotFoundFinding,
} from "../src/zaicode-audit-autopilot.js";
import { zaicodeAuditAutopilotGrantCovers } from "../src/zaicode-audit-autopilot-authority.js";
import {
  zaicodeAuditAutopilotAdmitIteration,
  zaicodeAuditAutopilotClosesOnReaudit,
  zaicodeAuditAutopilotRecordIteration,
} from "../src/zaicode-audit-autopilot-transitions.js";
import {
  zaicodeAuditAutopilotDeferToExecutor,
  zaicodeAuditAutopilotObserveExecutor,
} from "../src/zaicode-audit-autopilot-wait.js";
import { ZAICODE_AUDIT_QUICK3_PROFILE } from "../src/zaicode-audit-quick3.js";

const NOW = "2026-10-24T00:00:00.000Z";
const LATER = "2026-10-24T01:00:00.000Z";

function campaign(mode: "UNTIL_CLEAN" | "BOUNDED" = "UNTIL_CLEAN", maxIterations: number | null = null) {
  return zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode,
    maxIterations,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    now: NOW,
  });
}

/** One validated ticket folded into a `waveId:ticket` identity. */
function finding(id: string, waveId = "core"): ZaicodeAuditAutopilotFoundFinding {
  return { waveId, ticket: id };
}

/** All three waves saved plus the combined report: a complete audit. */
function complete(overrides: Partial<ZaicodeAuditAutopilotObservation> = {}) {
  const waveArtifacts: Record<string, string> = {};
  for (const wave of ZAICODE_AUDIT_QUICK3_PROFILE.waves) waveArtifacts[wave.id] = `sha256:${wave.id}`;
  return {
    workspaceKey: "wk",
    campaignId: "c1",
    runId: "r1",
    waveArtifacts,
    combinedSha256: "sha256:combined",
    sourceIdentity: "src-1",
    findings: [] as ZaicodeAuditAutopilotFoundFinding[],
    remediation: null,
    at: NOW,
    ...overrides,
  };
}

/** Admit and hand back the project, asserting the admission really happened. */
function admit(
  state: ZaicodeAuditAutopilotCampaign,
  campaignId = "c1",
  runId = "r1",
  sourceIdentity = "src-1",
): ZaicodeAuditAutopilotProject {
  const result = zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId,
    runId,
    sourceIdentity,
    at: NOW,
  });
  assert.equal(result.admitted, true, result.reason);
  return zaicodeAuditAutopilotProject(state, "wk")!;
}

test("1. one operator Start creates one durable campaign with one project each", () => {
  const state = campaign();
  assert.equal(state.state, "RUNNING");
  assert.equal(state.operatorActionId, "op-1");
  assert.equal(state.projects.length, 1);
  assert.equal(state.projects[0]!.iteration, 0);
  assert.equal(state.projects[0]!.campaignId, null);
  assert.equal(state.cleanIterationsRequired, ZAICODE_AUDIT_AUTOPILOT_CLEAN_ITERATIONS);
});

test("2. an iteration cannot open twice: a replayed admission is refused, not duplicated", () => {
  const state = campaign();
  admit(state);
  const again = zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId: "c2",
    runId: "r2",
    sourceIdentity: "src-2",
    at: LATER,
  });
  assert.equal(again.admitted, false);
  assert.equal(again.code, "ALREADY_RECORDED");
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.iterations.length, 1);
});

test("3. a run identity used by an earlier iteration is refused, so artifacts can never be inherited", () => {
  const state = campaign();
  admit(state);
  zaicodeAuditAutopilotRecordIteration(state, complete());
  const reused = zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId: "c2",
    runId: "r1",
    sourceIdentity: "src-2",
    at: LATER,
  });
  assert.equal(reused.admitted, false);
  assert.equal(reused.code, "AUDIT_REUSED");
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.iteration, 1);
});

test("4. a partial audit is never clean: missing waves block the iteration", () => {
  const state = campaign();
  admit(state);
  const observation = complete({ combinedSha256: null });
  delete (observation.waveArtifacts as Record<string, string>).performance;
  const decision = zaicodeAuditAutopilotRecordIteration(state, observation);
  assert.equal(decision.code, "AUDIT_INCOMPLETE");
  assert.equal(decision.state, "BLOCKED");
  assert.equal(decision.dispatchNext, false);
});

test("5. one clean iteration is not convergence", () => {
  const state = campaign();
  admit(state);
  const first = zaicodeAuditAutopilotRecordIteration(state, complete());
  assert.equal(first.code, "CLEAN_ITERATION");
  assert.equal(first.dispatchNext, true, "a second audit must be dispatched");
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.consecutiveClean, 1);
});

test("6. two distinct clean runs on the same source identity converge", () => {
  const state = campaign();
  admit(state, "c1", "r1", "src-1");
  assert.equal(zaicodeAuditAutopilotRecordIteration(state, complete()).code, "CLEAN_ITERATION");
  admit(state, "c2", "r2", "src-1");
  const second = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ campaignId: "c2", runId: "r2", sourceIdentity: "src-1", at: LATER }),
  );
  assert.equal(second.code, "CONVERGED");
  assert.equal(second.state, "CLEAN_VERIFIED");
  assert.equal(second.dispatchNext, false);
  assert.equal(state.state, "CLEAN_VERIFIED");
});

test("6b. a clean pass on changed source starts a new convergence pair", () => {
  const state = campaign();
  admit(state, "c1", "r1", "src-1");
  assert.equal(zaicodeAuditAutopilotRecordIteration(state, complete()).code, "CLEAN_ITERATION");
  admit(state, "c2", "r2", "src-2");
  const second = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ campaignId: "c2", runId: "r2", sourceIdentity: "src-2", at: LATER }),
  );
  assert.equal(second.code, "CLEAN_ITERATION");
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.consecutiveClean, 1);
  admit(state, "c3", "r3", "src-2");
  const third = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ campaignId: "c3", runId: "r3", sourceIdentity: "src-2", at: "2026-10-24T02:00:00.000Z" }),
  );
  assert.equal(third.code, "CONVERGED");
});

test("6c. source drift during an iteration blocks the stale verdict", () => {
  const state = campaign();
  admit(state, "c1", "r1", "src-1");
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ sourceIdentity: "src-2" }),
  );
  assert.equal(decision.code, "SOURCE_DRIFT");
  assert.equal(decision.state, "BLOCKED");
  assert.match(decision.reason, /source identity changed during the audit/);
});

test("7. a finding resets the clean streak, so clean-then-dirty never converges", () => {
  const state = campaign();
  admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(state, complete());
  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.consecutiveClean, 1);

  admit(state, "c2", "r2", "src-2");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      campaignId: "c2",
      runId: "r2",
      // The repair really moved the tree, so this iteration is allowed to close.
      sourceIdentity: "src-3",
      findings: [finding("F-1")],
      resolvedFindingIds: ["core:F-1"],
      remediation: { jobIds: ["j1"], applied: true },
      at: LATER,
    }),
  );
  assert.equal(project.consecutiveClean, 0, "a defective iteration is never a clean one");
  assert.notEqual(project.state, "CLEAN_VERIFIED");
});

test("8. an iteration that found and repaired defects still requires a fresh audit", () => {
  const state = campaign();
  admit(state);
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1")],
      resolvedFindingIds: ["core:F-1"],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  assert.equal(decision.code, "DEFECTS_REPAIRED");
  assert.equal(decision.dispatchNext, true);
  assert.equal(decision.campaignState, "RUNNING");
});

test("9. findings without a remediation leave the iteration open and unrecorded", () => {
  const state = campaign();
  const project = admit(state);
  const decision = zaicodeAuditAutopilotRecordIteration(state, complete({ findings: [finding("F-1")] }));
  assert.equal(decision.recorded, false);
  assert.equal(decision.code, "FINDINGS_REQUIRE_REMEDIATION");
  assert.equal(decision.dispatchNext, false);
  assert.equal(project.iterations.at(-1)!.outcome, "open", "nothing may close an unfixed iteration");
  assert.equal(project.iteration, 1);
});

test("10. a verified repair that leaves the source byte-identical is refused", () => {
  const state = campaign();
  admit(state);
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1")],
      resolvedFindingIds: ["core:F-1"],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-1",
    }),
  );
  assert.equal(decision.code, "REMEDIATION_NO_SOURCE_CHANGE");
  assert.equal(decision.state, "BLOCKED");
  assert.equal(decision.dispatchNext, false);
});

test("11. an unverified repair blocks the campaign instead of auditing again", () => {
  const state = campaign();
  admit(state);
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1")],
      remediation: { jobIds: ["j1"], applied: false },
      sourceIdentity: "src-2",
    }),
  );
  assert.equal(decision.code, "REMEDIATION_UNVERIFIED");
  assert.equal(decision.state, "BLOCKED");
});

test("12. identical open findings escalate through the strategy ladder, then stop as NO_PROGRESS", () => {
  const state = campaign();
  const project = admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1"), finding("F-2")],
      resolvedFindingIds: ["core:F-1"],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  assert.equal(project.state, "RUNNING");
  // Iterations 2..4 repeat the same open set. Each one must answer with a
  // MATERIALLY DIFFERENT strategy, not an identical re-audit and not a stop.
  for (let level = 1; level <= 3; level += 1) {
    admit(state, `c${level + 1}`, `r${level + 1}`, "src-2");
    const decision = zaicodeAuditAutopilotRecordIteration(
      state,
      complete({
        campaignId: `c${level + 1}`,
        runId: `r${level + 1}`,
        sourceIdentity: "src-3",
        findings: [finding("F-2")],
        remediation: { jobIds: [`j${level + 1}`], applied: true },
        at: LATER,
      }),
    );
    assert.equal(decision.code, "STRATEGY_ESCALATED", `recurrence ${level}`);
    assert.equal(decision.state, "RUNNING");
    assert.equal(decision.dispatchNext, true);
    assert.equal(project.strategyLevel, level);
    assert.match(project.strategyDirective ?? "", new RegExp(`ESCALATION LEVEL ${level}`, "u"));
  }
  // Level 4 does not exist: the fifth identical iteration is the justified
  // non-convergence, and it names the exhausted ladder rather than "repeated".
  admit(state, "c5", "r5", "src-2");
  const exhausted = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      campaignId: "c5",
      runId: "r5",
      sourceIdentity: "src-3",
      findings: [finding("F-2")],
      remediation: { jobIds: ["j5"], applied: true },
      at: LATER,
    }),
  );
  assert.equal(exhausted.code, "NO_PROGRESS");
  assert.equal(exhausted.state, "NO_PROGRESS");
  assert.equal(exhausted.dispatchNext, false);
  assert.match(project.stop?.reason ?? "", /escalation strateg/u);
});

test("12b. a materially different open set restarts the strategy ladder", () => {
  const state = campaign();
  admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1")],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  admit(state, "c2", "r2", "src-2");
  const escalated = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      campaignId: "c2",
      runId: "r2",
      sourceIdentity: "src-3",
      findings: [finding("F-1")],
      remediation: { jobIds: ["j2"], applied: true },
      at: LATER,
    }),
  );
  assert.equal(escalated.code, "STRATEGY_ESCALATED");
  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.strategyLevel, 1);
  admit(state, "c3", "r3", "src-3");
  const changed = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      campaignId: "c3",
      runId: "r3",
      sourceIdentity: "src-4",
      findings: [finding("F-9")],
      remediation: { jobIds: ["j3"], applied: true },
      at: LATER,
    }),
  );
  assert.equal(changed.code, "FINDINGS_REQUIRE_REMEDIATION");
  assert.equal(changed.dispatchNext, true);
  assert.equal(project.strategyLevel, 0, "a different open set means the previous strategy changed the situation");
  assert.equal(project.strategyDirective, null);
  assert.equal(project.repeatedFindingStreak, 0);
});

test("13. until-clean has no cycle cap: the campaign keeps going past any fixed limit", () => {
  const state = campaign("UNTIL_CLEAN");
  assert.equal(state.maxIterations, null);
  const project = admit(state, "c1", "r1", "src-1");
  // Twelve clean-then-dirty iterations: past the old ten-cycle ceiling, and the
  // campaign must still be willing to dispatch the next audit.
  for (let index = 1; index <= 12; index += 1) {
    const campaignId = `c${index}`;
    const runId = `r${index}`;
    if (index > 1) admit(state, campaignId, runId, `src-${index}`);
    const decision = zaicodeAuditAutopilotRecordIteration(
      state,
      complete({
        campaignId,
        runId,
        sourceIdentity: `src-${index + 1}`,
        findings: [finding(`F-${index}`)],
        resolvedFindingIds: [`core:F-${index}`],
        remediation: { jobIds: [`j${index}`], applied: true },
        at: LATER,
      }),
    );
    assert.equal(decision.dispatchNext, true, `iteration ${index} must allow the next audit`);
  }
  assert.equal(project.iteration, 12);
  assert.equal(project.state, "RUNNING");
});

test("14. bounded mode stops at its own limit and says so", () => {
  const state = campaign("BOUNDED", 1);
  assert.equal(state.maxIterations, 1);
  admit(state);
  zaicodeAuditAutopilotRecordIteration(state, complete());
  const refused = zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId: "c2",
    runId: "r2",
    sourceIdentity: "src-2",
    at: LATER,
  });
  assert.equal(refused.admitted, false);
  assert.equal(refused.code, "ITERATION_LIMIT");
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.state, "STOPPED");
});

test("15. a bounded request without a real bound cannot silently become until-clean", () => {
  const state = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "BOUNDED",
    maxIterations: 0,
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    now: NOW,
  });
  assert.equal(state.maxIterations, 1);
});

test("16. a replayed observation is a no-op, never a second iteration", () => {
  const state = campaign();
  admit(state);
  const observation = complete();
  const first = zaicodeAuditAutopilotRecordIteration(state, observation);
  assert.equal(first.recorded, true);
  const replay = zaicodeAuditAutopilotRecordIteration(state, observation);
  assert.equal(replay.recorded, false);
  assert.equal(replay.code, "ALREADY_RECORDED");
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.iterations.length, 1);
});

test("17. an observation from another campaign cannot close the open iteration", () => {
  const state = campaign();
  const project = admit(state);
  const decision = zaicodeAuditAutopilotRecordIteration(state, complete({ campaignId: "someone-else" }));
  assert.equal(decision.recorded, false);
  assert.equal(decision.code, "ITERATION_UNKNOWN");
  assert.equal(project.iterations.at(-1)!.outcome, "open");
});

test("18. absence from a later audit never closes an earlier finding", () => {
  const state = campaign();
  const project = admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1"), finding("F-2")],
      resolvedFindingIds: ["core:F-1"],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  admit(state, "c2", "r2", "src-2");
  // The second audit reports nothing at all. F-2 is still unresolved, so this
  // cannot be a clean iteration.
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ campaignId: "c2", runId: "r2", sourceIdentity: "src-3", findings: [], at: LATER }),
  );
  assert.notEqual(decision.code, "CLEAN_ITERATION");
  assert.notEqual(project.state, "CLEAN_VERIFIED");
  assert.equal(zaicodeAuditAutopilotOpenFindings(project).length, 1);
  assert.equal(zaicodeAuditAutopilotOpenFindings(project)[0]!.id, "core:F-2");
});

test("19. a finding that survives a verified remediation counts its attempts", () => {
  const state = campaign();
  const project = admit(state);
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("F-1"), finding("F-2")],
      resolvedFindingIds: ["core:F-1"],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  const entry = project.findings.find((candidate) => candidate.id === "core:F-2")!;
  assert.equal(entry.attempts, 1);
  assert.equal(entry.firstIteration, 1);
});

test("20. pause stops dispatch and resume restores it", () => {
  const state = campaign();
  admit(state);
  zaicodeAuditAutopilotRecordIteration(state, complete());
  assert.equal(zaicodeAuditAutopilotRunnable(state).length, 1);

  assert.equal(zaicodeAuditAutopilotPause(state, LATER), true);
  assert.equal(state.state, "PAUSED");
  assert.equal(zaicodeAuditAutopilotRunnable(state).length, 0, "a paused campaign dispatches nothing");

  assert.equal(zaicodeAuditAutopilotResume(state, LATER), true);
  assert.equal(state.state, "RUNNING");
  assert.equal(zaicodeAuditAutopilotRunnable(state).length, 1);
});

test("21. stop is final and cannot be resumed into work", () => {
  const state = campaign();
  const project = admit(state);
  assert.equal(zaicodeAuditAutopilotStop(state, LATER, "operator stopped the campaign"), true);
  assert.equal(state.state, "STOPPED");
  assert.equal(project.state, "STOPPED");
  assert.equal(zaicodeAuditAutopilotResume(state, LATER), false);
  assert.equal(zaicodeAuditAutopilotStop(state, LATER, "again"), false);
  const refused = zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId: "c2",
    runId: "r2",
    sourceIdentity: "src-2",
    at: LATER,
  });
  assert.equal(refused.admitted, false);
});

test("22. a multi-project campaign keeps running while one project still can", () => {
  const state = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "a", workspacePath: "/a", projectName: "A" },
      { workspaceKey: "b", workspacePath: "/b", projectName: "B" },
    ],
    now: NOW,
  });
  state.projects[0]!.state = "CLEAN_VERIFIED";
  assert.equal(zaicodeAuditAutopilotRollUp(state, LATER), "RUNNING");
  state.projects[1]!.state = "CLEAN_VERIFIED";
  assert.equal(zaicodeAuditAutopilotRollUp(state, LATER), "CLEAN_VERIFIED");
});

test("23. a grant with no valid ingress covers nothing", () => {
  const state = campaign();
  state.grants.wk = {
    authoritySource: "E-6774",
    scope: "continuous_maintenance",
    goalIngress: "forged",
    issuedAt: NOW,
  };
  const answer = zaicodeAuditAutopilotGrantCovers(state, "wk");
  assert.equal(answer.covered, false);
  assert.match(answer.reason, /goal ingress/);
});

test("24. a grant covers only its own projects, and only a real SAIPEN scope", () => {
  const state = campaign();
  state.grants.wk = {
    authoritySource: "E-6774",
    scope: "continuous_maintenance",
    goalIngress: "goal-0123456789abcdef",
    issuedAt: NOW,
  };
  assert.equal(zaicodeAuditAutopilotGrantCovers(state, "wk").covered, true);
  assert.equal(zaicodeAuditAutopilotGrantCovers(state, "other").covered, false);

  // SAIPEN's authority_until is a SCOPE, not a deadline. A value outside its
  // closed set is not a grant this module may read as permission.
  state.grants.wk = { ...state.grants.wk!, scope: "2026-10-24T00:30:00.000Z" };
  const unknown = zaicodeAuditAutopilotGrantCovers(state, "wk");
  assert.equal(unknown.covered, false);
  assert.match(unknown.reason, /not a SAIPEN grant scope/);

  // A checkpoint being due is exactly what a PERSISTENT grant survives, so it
  // must not turn into a refusal.
  state.grants.wk = { ...state.grants.wk!, scope: "goal_complete", checkpointDue: true };
  assert.equal(zaicodeAuditAutopilotGrantCovers(state, "wk").covered, true);
});

test("24c. authority recorded for one project never covers a sibling project", () => {
  // Two projects in ONE campaign. SAIPEN answered about "wk"'s directory, so
  // that answer says nothing about "wk2" and cannot be borrowed for it.
  const state = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-2",
    operatorActionId: "op-2",
    mode: "UNTIL_CLEAN",
    projects: [
      { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" },
      { workspaceKey: "wk2", workspacePath: "/repo2", projectName: "Other" },
    ],
    now: NOW,
  });
  state.grants.wk = {
    authoritySource: "E-6774",
    scope: "continuous_maintenance",
    goalIngress: "goal-0123456789abcdef",
    issuedAt: NOW,
  };
  assert.equal(zaicodeAuditAutopilotGrantCovers(state, "wk").covered, true);
  const sibling = zaicodeAuditAutopilotGrantCovers(state, "wk2");
  assert.equal(sibling.covered, false, "a sibling project must not inherit this authority");
  assert.match(sibling.reason, /no persistent grant/);
});

test("24d. coverage requires the project to exist before any grant is read", () => {
  const state = campaign();
  state.grants.wk = {
    authoritySource: "E-6774",
    scope: "continuous_maintenance",
    goalIngress: "goal-0123456789abcdef",
    issuedAt: NOW,
  };
  const answer = zaicodeAuditAutopilotGrantCovers(state, "not-in-this-campaign");
  assert.equal(answer.covered, false);
  assert.match(answer.reason, /no such project/);
});

test("24e. an older record without a grants map fails closed instead of throwing", () => {
  const state = campaign();
  // A file written before authority became per-project carries no map at all.
  delete (state as { grants?: unknown }).grants;
  const answer = zaicodeAuditAutopilotGrantCovers(state, "wk");
  assert.equal(answer.covered, false);
  assert.match(answer.reason, /no persistent grant/);
});

test("24b. an authority source that is not an event id covers nothing", () => {
  const state = campaign();
  state.grants.wk = {
    authoritySource: "trust me",
    scope: "continuous_maintenance",
    goalIngress: "goal-0123456789abcdef",
    issuedAt: NOW,
  };
  const answer = zaicodeAuditAutopilotGrantCovers(state, "wk");
  assert.equal(answer.covered, false);
  assert.match(answer.reason, /authority source/);
});

test("25. a project that cannot be found is refused rather than created", () => {
  const state = campaign();
  const refused = zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "nope",
    campaignId: "c1",
    runId: "r1",
    sourceIdentity: "src-1",
    at: NOW,
  });
  assert.equal(refused.admitted, false);
  assert.equal(refused.code, "PROJECT_UNKNOWN");
  assert.equal(state.projects.length, 1);
});

test("26. a clean re-audit closes a finding only on the revision the repair produced", () => {
  const state = campaign();
  const project = admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("CORE-1 Something is wrong")],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  admit(state, "c2", "r2", "src-2");
  // The repair produced src-2, and the new audit saw exactly src-2 and found
  // nothing: the defect did not survive a full re-audit of the repaired tree.
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ campaignId: "c2", runId: "r2", sourceIdentity: "src-2", findings: [], at: LATER }),
  );
  assert.equal(decision.code, "CLEAN_ITERATION");
  assert.equal(zaicodeAuditAutopilotOpenFindings(project).length, 0);
  assert.match(project.findings[0]!.resolution!, /not reproduced/);
});

test("27. a clean audit of different bytes never closes a finding", () => {
  const state = campaign();
  const project = admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("CORE-1 Something is wrong")],
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  admit(state, "c2", "r2", "src-2");
  // Someone edited the tree by hand afterwards. A clean audit of THAT tree says
  // nothing about whether the repair fixed the reported defect, so the finding
  // stays open and this cannot count as a clean iteration.
  const decision = zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ campaignId: "c2", runId: "r2", sourceIdentity: "src-3", findings: [], at: LATER }),
  );
  assert.notEqual(decision.code, "CLEAN_ITERATION");
  assert.equal(zaicodeAuditAutopilotOpenFindings(project).length, 1);
});

test("28. a reworded finding title keeps one identity", () => {
  const state = campaign();
  const project = admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      findings: [finding("CORE-1 Sessions keyed by name")],
      // A repair must be attempted before the iteration may close, otherwise
      // it stays open on purpose -- that is a different behaviour, covered by
      // its own test.
      remediation: { jobIds: ["j1"], applied: true },
      sourceIdentity: "src-2",
    }),
  );
  admit(state, "c2", "r2", "src-2");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({
      campaignId: "c2",
      runId: "r2",
      sourceIdentity: "src-2",
      findings: [finding("CORE-1 A renamed project loses history")],
      at: LATER,
    }),
  );
  // Same ticket number, different prose: one finding seen twice, not two.
  assert.equal(project.findings.length, 1);
  assert.equal(project.findings[0]!.id, "core:CORE-1");
  assert.equal(project.findings[0]!.lastIteration, 2);
});

test("29. the re-audit closure predicate needs all three facts, not any two", () => {
  const seenAt = (patch: Partial<ZaicodeAuditAutopilotIteration> = {}): ZaicodeAuditAutopilotIteration => ({
    iteration: 1,
    campaignId: "c1",
    runId: "r1",
    sourceIdentity: "src-1",
    completedSourceIdentity: "src-2",
    startedAt: NOW,
    completedAt: LATER,
    waveArtifacts: {},
    combinedSha256: "sha",
    findingIds: ["core:CORE-1"],
    remediationJobIds: ["j1"],
    remediationApplied: true,
    outcome: "findings",
    outcomeCode: "FINDINGS_REQUIRE_REMEDIATION",
    failure: null,
    ...patch,
  });

  assert.equal(zaicodeAuditAutopilotClosesOnReaudit(seenAt(), "src-2"), true);

  // Each fact alone is necessary: dropping any one of them must refuse closure.
  assert.equal(zaicodeAuditAutopilotClosesOnReaudit(undefined, "src-2"), false);
  assert.equal(
    zaicodeAuditAutopilotClosesOnReaudit(seenAt({ remediationJobIds: [] }), "src-2"),
    false,
    "no repair was dispatched, so silence proves nothing",
  );
  assert.equal(
    zaicodeAuditAutopilotClosesOnReaudit(seenAt({ completedSourceIdentity: "src-1" }), "src-1"),
    false,
    "the repair changed nothing, so re-auditing those bytes repeats the run",
  );
  assert.equal(
    zaicodeAuditAutopilotClosesOnReaudit(seenAt({ completedSourceIdentity: null }), "src-2"),
    false,
    "without a recorded post-repair revision there is nothing to match",
  );
  assert.equal(
    zaicodeAuditAutopilotClosesOnReaudit(seenAt(), "src-9"),
    false,
    "a clean audit of different bytes does not speak to this finding",
  );
});

test("30. a clean audit with no repair behind it closes nothing", () => {
  const state = campaign();
  const project = admit(state, "c1", "r1", "src-1");
  zaicodeAuditAutopilotRecordIteration(
    state,
    complete({ findings: [finding("CORE-1 Something is wrong")] }),
  );
  // The finding was reported and no repair was ever attempted, so the
  // iteration stays open by design and the ledger entry is untouched.
  const entry = project.findings[0]!;
  assert.equal(entry.resolved, false);
  assert.equal(entry.attempts, 0);
  assert.equal(zaicodeAuditAutopilotOpenFindings(project).length, 1);
});

test("31. a live campaign claims its workspace against a second campaign", () => {
  const first = campaign();
  const second = campaign();
  first.autopilotId = "a";
  second.autopilotId = "b";

  assert.equal(zaicodeAuditAutopilotWorkspaceConflict(second, "wk", [first]), first);
  // A campaign never conflicts with itself, or its own tick would deadlock.
  assert.equal(zaicodeAuditAutopilotWorkspaceConflict(first, "wk", [first]), null);
  // A different project is a different claim.
  assert.equal(zaicodeAuditAutopilotWorkspaceConflict(second, "other", [first]), null);
});

test("32. only a live or paused claim blocks; finished campaigns release it", () => {
  const rival = campaign();
  rival.autopilotId = "b";

  // PAUSED still holds: its open iteration resumes onto the same revision.
  zaicodeAuditAutopilotPause(rival, NOW);
  assert.equal(zaicodeAuditAutopilotWorkspaceConflict(campaign(), "wk", [rival]), rival);

  // Every terminal state releases the workspace.
  for (const state of ["STOPPED", "CLEAN_VERIFIED", "NO_PROGRESS", "BLOCKED"] as const) {
    const finished = campaign();
    finished.autopilotId = "b";
    finished.state = state;
    assert.equal(zaicodeAuditAutopilotWorkspaceConflict(campaign(), "wk", [finished]), null, state);
  }
});

test("33. a project that stopped inside a live campaign no longer claims its workspace", () => {
  const rival = campaign();
  rival.autopilotId = "b";
  zaicodeAuditAutopilotStop(rival, NOW, "operator");
  // Stop() also stops the projects, so the campaign-level state already
  // released them; this asserts the project-level rule independently.
  rival.state = "RUNNING";
  rival.projects[0]!.state = "STOPPED";
  assert.equal(zaicodeAuditAutopilotWorkspaceConflict(campaign(), "wk", [rival]), null);
});

test("34. an unrelated campaign in the list does not mask a real claim behind it", () => {
  const asker = campaign();
  asker.autopilotId = "a";
  // An unrelated running campaign that does NOT contain this workspace comes
  // first. The scan must keep looking instead of answering "no conflict" on its
  // behalf.
  const unrelated = campaign();
  unrelated.autopilotId = "b";
  unrelated.projects = [{ ...unrelated.projects[0]!, workspaceKey: "elsewhere" }];
  const owner = campaign();
  owner.autopilotId = "c";

  assert.equal(zaicodeAuditAutopilotWorkspaceConflict(asker, "wk", [unrelated, owner]), owner);
});

/**
 * T-431: when the audit's complete handoff is published to SAIPEN, the repair
 * belongs to SAIPEN's Work. The iteration still produced real findings, so it
 * closes as `findings` with an explicit delegated code -- and the project enters
 * a DURABLE WAIT rather than parking. Parking was the T-430 behaviour and it
 * ended every governed campaign after its first audit, which is the babysitting
 * the operator asked to remove. Recording this as a FAILED iteration would
 * misreport a successful audit.
 */
test("35. a published audit closes as delegated findings and enters a durable wait", () => {
  const state = campaign();
  admit(state);
  const decision = zaicodeAuditAutopilotDeferToExecutor(
    state,
    complete({ findings: [finding("CORE-1")] }),
    { rel: "audit/1.md", sha256: "d".repeat(64) },
    null,
  );
  assert.equal(decision.recorded, true, decision.reason);
  assert.equal(decision.code, "REMEDIATION_DELEGATED");
  assert.equal(decision.dispatchNext, false, "no second implementer is dispatched");

  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  const open = project.iterations.at(-1)!;
  assert.equal(open.outcome, "findings", "the audit found real defects");
  assert.equal(open.outcomeCode, "REMEDIATION_DELEGATED");
  assert.equal(open.failure, null, "a delegated repair is not a failure");
  assert.equal(open.combinedSha256, "sha256:combined", "the combined handoff is recorded");
  assert.equal(project.state, "WAITING_EXECUTOR", "the project waits on SAIPEN, not on itself");
  assert.equal(project.stop, null, "a wait is not a stop");
  assert.equal(project.executorWait?.layerRel, "audit/1.md");
  assert.equal(project.executorWait?.auditedSourceIdentity, "src-1");
  assert.equal(project.campaignId, null, "the closed audit is no longer claimed");
  assert.equal(state.state, "WAITING_EXECUTOR", "the campaign rolls up to the wait");
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace(project.state), true, "a wait still owns its tree");
});

test("36. a delegated iteration keeps every finding open: delegation is not proof of repair", () => {
  const state = campaign();
  admit(state);
  zaicodeAuditAutopilotDeferToExecutor(
    state,
    complete({ findings: [finding("CORE-1"), finding("W2-1", "second")] }),
    { rel: "audit/1.md", sha256: "d".repeat(64) },
    null,
  );
  const openFindings = zaicodeAuditAutopilotOpenFindings(zaicodeAuditAutopilotProject(state, "wk")!);
  assert.equal(openFindings.length, 2);
  assert.ok(openFindings.every((entry) => entry.resolved === false));
});

test("37. a delegation for a campaign that is not the open iteration is refused", () => {
  const state = campaign();
  admit(state);
  const decision = zaicodeAuditAutopilotDeferToExecutor(
    state,
    complete({ campaignId: "someone-else" }),
    { rel: "audit/1.md", sha256: "d".repeat(64) },
    null,
  );
  assert.equal(decision.recorded, false);
  assert.equal(decision.code, "ITERATION_UNKNOWN");
});

test("38. a live executor keeps the campaign waiting and only the counters move", () => {
  const state = waiting();
  const before = { ...zaicodeAuditAutopilotProject(state, "wk")!.executorWait! };
  for (const phase of ["pending", "working", "unknown"] as const) {
    const decision = zaicodeAuditAutopilotObserveExecutor(state, "wk", {
      phase,
      sourceIdentity: "src-1",
      detail: `executor says ${phase}`,
      at: LATER,
    });
    assert.equal(decision.recorded, true);
    assert.equal(decision.dispatchNext, false, `${phase} must never dispatch a fresh audit`);
    assert.equal(decision.code === "EXECUTOR_WORKING" || decision.code === "EXECUTOR_UNREACHABLE", true);
  }
  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.state, "WAITING_EXECUTOR");
  assert.equal(project.executorWait?.checks, 3, "every pass is persisted as evidence of life");
  assert.equal(project.executorWait?.unanswered, 1, "only the unanswered pass counts as unanswered");
  assert.equal(project.executorWait?.layerRel, before.layerRel, "the wait still names the same layer");
  assert.equal(project.executorWait?.since, before.since, "the wait started once and stays started");
});

test("39. a closed layer on unchanged bytes opens a bounded verified recovery, not an immediate block", () => {
  const state = waiting();
  const first = zaicodeAuditAutopilotObserveExecutor(state, "wk", {
    phase: "closed",
    sourceIdentity: "src-1",
    detail: "closed, nothing moved",
    at: LATER,
  });
  assert.equal(first.code, "EXECUTOR_NO_SOURCE_CHANGE");
  assert.equal(first.dispatchNext, true, "one false closure must not end supervision");
  let project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.state, "RUNNING");
  assert.equal(project.stop, null);
  assert.equal(project.executorWait, null, "the recovery iteration replaces the closed wait");
  assert.equal(project.noChangeRecoveries, 1);
  assert.match(project.strategyDirective ?? "", /EXECUTOR CLOSED WITHOUT MOVING THE SOURCE/u);
  assert.ok((project.strategyLevel ?? 0) >= 1);

  // Spend the rest of the bounded budget: the second false closure still buys
  // one verified attempt, and no more.
  zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId: "rc2",
    runId: "rr2",
    sourceIdentity: "src-1",
    at: LATER,
  });
  zaicodeAuditAutopilotDeferToExecutor(
    state,
    complete({
      campaignId: "rc2",
      runId: "rr2",
      findings: [finding("CORE-1")],
      sourceIdentity: "src-1",
    }),
    { rel: "audit/2.md", sha256: "d".repeat(64) },
    null,
  );
  const second = zaicodeAuditAutopilotObserveExecutor(state, "wk", {
    phase: "closed",
    sourceIdentity: "src-1",
    detail: "closed again, nothing moved",
    at: LATER,
  });
  assert.equal(second.code, "EXECUTOR_NO_SOURCE_CHANGE");
  assert.equal(second.dispatchNext, true);
  project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.state, "RUNNING", "the budget's last unit still buys one verified attempt");
  assert.equal(project.noChangeRecoveries, 2);

  zaicodeAuditAutopilotAdmitIteration(state, {
    workspaceKey: "wk",
    campaignId: "rc3",
    runId: "rr3",
    sourceIdentity: "src-1",
    at: LATER,
  });
  zaicodeAuditAutopilotDeferToExecutor(
    state,
    complete({ campaignId: "rc3", runId: "rr3", findings: [finding("CORE-1")], sourceIdentity: "src-1" }),
    { rel: "audit/3.md", sha256: "d".repeat(64) },
    null,
  );
  const blocked = zaicodeAuditAutopilotObserveExecutor(state, "wk", {
    phase: "closed",
    sourceIdentity: "src-1",
    detail: "closed a third time, nothing moved",
    at: LATER,
  });
  assert.equal(blocked.code, "EXECUTOR_NO_SOURCE_CHANGE");
  assert.equal(blocked.dispatchNext, false);
  project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.state, "BLOCKED");
  assert.match(project.stop?.reason ?? "", /no-source-change recovery exhausted/u);
});

test("40. a closed layer on moved bytes returns the project to RUNNING for a fresh audit", () => {
  const state = waiting();
  const decision = zaicodeAuditAutopilotObserveExecutor(state, "wk", {
    phase: "closed",
    sourceIdentity: "src-2",
    detail: "closed after a real repair",
    at: LATER,
  });
  assert.equal(decision.code, "EXECUTOR_CLOSED");
  assert.equal(decision.dispatchNext, true, "the new revision needs a full audit");
  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  assert.equal(project.state, "RUNNING");
  assert.equal(project.executorWait, null);
  assert.equal(state.state, "RUNNING");
  // The findings were attempted, never resolved: only a fresh audit can prove
  // them gone.
  assert.ok(project.findings.every((entry) => entry.resolved === false));
  assert.ok(project.findings.every((entry) => entry.attempts === 1));
});

/** A campaign parked in the wait a published audit produces. */
function waiting() {
  const state = campaign();
  admit(state);
  zaicodeAuditAutopilotDeferToExecutor(
    state,
    complete({ findings: [finding("CORE-1")] }),
    { rel: "audit/1.md", sha256: "d".repeat(64) },
    null,
  );
  return state;
}

test("41. Brick A: evaluateA3AutopilotPrecedence enforces deterministic 7-level precedence", () => {
  // Level 1: Emergency/global Stop wins over everything
  const s1 = evaluateA3AutopilotPrecedence({
    globalStop: true,
    projectEnabled: true,
    manualPause: true,
    saipenAuthorized: true,
  });
  assert.equal(s1.precedence, "GLOBAL_STOP");
  assert.equal(s1.effectiveStatus, "STOPPED");

  // Level 2: Project OFF wins over manual pause, authorization, and scheduling
  const s2 = evaluateA3AutopilotPrecedence({
    globalStop: false,
    projectEnabled: false,
    manualPause: true,
    saipenAuthorized: true,
  });
  assert.equal(s2.precedence, "PROJECT_OFF");
  assert.equal(s2.effectiveStatus, "DISABLED");

  // Level 3: Manual pause wins over authorization and ON
  const s3 = evaluateA3AutopilotPrecedence({
    globalStop: false,
    projectEnabled: true,
    manualPause: true,
    saipenAuthorized: true,
  });
  assert.equal(s3.precedence, "MANUAL_PAUSE");
  assert.equal(s3.effectiveStatus, "PAUSED");

  // Level 4: Missing authority blocks protected execution and reports WAITING_AUTHORIZATION
  const s4 = evaluateA3AutopilotPrecedence({
    globalStop: false,
    projectEnabled: true,
    manualPause: false,
    saipenAuthorized: false,
  });
  assert.equal(s4.precedence, "AUTHORIZATION_REQUIRED");
  assert.equal(s4.effectiveStatus, "WAITING_AUTHORIZATION");

  // Level 5: Provider unavailable reports BLOCKED_PROVIDER
  const s5 = evaluateA3AutopilotPrecedence({
    globalStop: false,
    projectEnabled: true,
    manualPause: false,
    saipenAuthorized: true,
    providerAvailable: false,
  });
  assert.equal(s5.precedence, "PROVIDER_UNAVAILABLE");
  assert.equal(s5.effectiveStatus, "BLOCKED_PROVIDER");

  // Level 6: Project ON with authorization reports RUNNING
  const s6 = evaluateA3AutopilotPrecedence({
    globalStop: false,
    projectEnabled: true,
    manualPause: false,
    saipenAuthorized: true,
    providerAvailable: true,
  });
  assert.equal(s6.precedence, "AUTOPILOT_ON");
  assert.equal(s6.effectiveStatus, "RUNNING");

  // Level 7: Default automatic scheduling
  const s7 = evaluateA3AutopilotPrecedence({
    globalStop: false,
    manualPause: false,
    saipenAuthorized: true,
    providerAvailable: true,
  });
  assert.equal(s7.precedence, "AUTOMATIC_SCHEDULING");
  assert.equal(s7.effectiveStatus, "SCHEDULED");
});

test("42. Brick C: complete lifecycle vocabulary has explicit transition rules", () => {
  assert.equal(zaicodeAuditAutopilotCanTransition("RUNNING", "PUBLISHING"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("PUBLISHING", "WAITING_EXECUTOR"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("WAITING_EXECUTOR", "RE_AUDITING"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("RE_AUDITING", "CLEAN_VERIFIED"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("CLEAN_VERIFIED", "QUIESCENT"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("QUIESCENT", "RE_AUDITING"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("QUIESCENT", "STOPPED"), true);
  assert.equal(zaicodeAuditAutopilotCanTransition("STOPPED", "RUNNING"), false);
});

test("43. Brick C: beginPublishing and beginReaudit transition states properly", () => {
  const state = campaign();
  assert.equal(zaicodeAuditAutopilotBeginPublishing(state, "wk", NOW), true);
  assert.equal(zaicodeAuditAutopilotProject(state, "wk")!.state, "PUBLISHING");
  assert.equal(state.state, "PUBLISHING");

  // RE_AUDITING transition
  assert.equal(zaicodeAuditAutopilotBeginReaudit(state, "wk", LATER), false); // from PUBLISHING not allowed
  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  project.state = "WAITING_EXECUTOR";
  assert.equal(zaicodeAuditAutopilotBeginReaudit(state, "wk", LATER), true);
  assert.equal(project.state, "RE_AUDITING");
  assert.equal(state.state, "RE_AUDITING");
});

test("44. Brick C: enterQuiescent preserves campaign history without repeated audit spins", () => {
  const state = campaign();
  const project = zaicodeAuditAutopilotProject(state, "wk")!;
  project.state = "CLEAN_VERIFIED";
  assert.equal(zaicodeAuditAutopilotEnterQuiescent(state, "wk", NOW), true);
  assert.equal(project.state, "QUIESCENT");
  assert.equal(state.state, "QUIESCENT");
  assert.equal(project.stop?.code, "QUIESCENT_VERIFIED");

  // Quiescent projects do not produce runnable or watchable work
  assert.equal(zaicodeAuditAutopilotRunnable(state).length, 0);
  assert.equal(zaicodeAuditAutopilotWatchable(state).length, 0);
});

test("45. Brick B: holdsWorkspace reflects all active working and waiting states", () => {
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("RUNNING"), true);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("PUBLISHING"), true);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("WAITING_EXECUTOR"), true);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("RE_AUDITING"), true);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("WAITING_AUTHORIZATION"), true);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("PAUSED"), true);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("QUIESCENT"), false);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("CLEAN_VERIFIED"), false);
  assert.equal(zaicodeAuditAutopilotHoldsWorkspace("STOPPED"), false);
});
