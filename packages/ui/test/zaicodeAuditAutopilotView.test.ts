import assert from "node:assert/strict";
import test from "node:test";
import {
  ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotGrant,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditAutopilotState,
} from "@zcode/shared";
import {
  zaicodeA3ProjectSummary,
  zaicodeAuditAutopilotEventHistory,
  zaicodeAuditAutopilotGrantSummary,
  zaicodeAuditAutopilotIsLive,
  zaicodeAuditAutopilotNeedsOperator,
  zaicodeAuditAutopilotRow,
  zaicodeAuditAutopilotRows,
  zaicodeAuditAutopilotStartPlan,
} from "../src/zaicode/zaicodeAuditAutopilotView.js";

/**
 * The A3 autopilot panel's own decisions (T-427, SRC-318), as pure functions.
 *
 * The panel is a control plane over state the parent already recorded, so what
 * is worth testing is exactly the translation: which state needs the operator,
 * whether a Start request is one the service would accept, and which projects
 * really hold verified authority. None of this may invent a verdict.
 */

const NOW = "2026-10-24T00:00:00.000Z";

function grant(over: Partial<ZaicodeAuditAutopilotGrant> = {}): ZaicodeAuditAutopilotGrant {
  return {
    authoritySource: "E-6774",
    scope: "continuous_maintenance",
    goalIngress: "goal-0123456789abcdef",
    issuedAt: NOW,
    ...over,
  };
}

function project(over: Partial<ZaicodeAuditAutopilotProject> = {}): ZaicodeAuditAutopilotProject {
  return {
    workspaceKey: "wk",
    workspacePath: "/repo",
    projectName: "Repo",
    state: "RUNNING",
    iteration: 0,
    campaignId: null,
    runId: null,
    sourceIdentity: null,
    executorWait: null,
    consecutiveClean: 0,
    lastOpenFindingFingerprint: null,
    repeatedFindingStreak: 0,
    iterations: [],
    findings: [],
    stop: null,
    ...over,
  };
}

function campaign(over: Partial<ZaicodeAuditAutopilotCampaign> = {}): ZaicodeAuditAutopilotCampaign {
  return {
    schemaVersion: ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
    autopilotId: "ap-1",
    operatorActionId: "op-1",
    mode: "UNTIL_CLEAN",
    maxIterations: null,
    cleanIterationsRequired: 2,
    state: "RUNNING",
    projects: [project()],
    grants: {},
    createdAt: NOW,
    updatedAt: NOW,
    stop: null,
    ...over,
  };
}

test("a project row states progress in the parent's own terms", () => {
  const row = zaicodeAuditAutopilotRow(
    project({
      iteration: 3,
      consecutiveClean: 1,
      findings: [
        { id: "core:CORE-1", waveId: "core", ticket: "CORE-1 x", firstIteration: 1, lastIteration: 2, attempts: 1, resolution: null, resolved: false },
        { id: "core:CORE-2", waveId: "core", ticket: "CORE-2 y", firstIteration: 1, lastIteration: 1, attempts: 0, resolution: "not reproduced", resolved: true },
      ],
    }),
    2,
  );
  assert.equal(row.iteration, "iteration 3");
  assert.equal(row.cleanStreak, "1 of 2 clean");
  assert.equal(row.openFindings, 1, "a resolved finding is not open");
  assert.equal(row.stateLabel, "running");
  assert.equal(row.stopReason, null);
  assert.equal(row.needsOperator, false);
});

test("a project that never opened an iteration says so instead of claiming one", () => {
  const row = zaicodeAuditAutopilotRow(project(), 2);
  assert.equal(row.iteration, "no iteration yet");
  // With no iteration and no joined campaign there is no elapsed time, model,
  // worker or artifact. Each must be null so the panel can say "not dispatched"
  // instead of printing a zero or a dash that reads like a real measurement.
  assert.equal(row.elapsed, null);
  assert.equal(row.model, null);
  assert.equal(row.worker, null);
  assert.equal(row.latestArtifact, null);
});

test("a row joins the live Quick3 facts the operator asked to see", () => {
  const at = Date.parse("2026-10-24T02:00:00.000Z");
  const row = zaicodeAuditAutopilotRow(
    project({
      iteration: 1,
      campaignId: "camp-1",
      iterations: [
        {
          iteration: 1,
          campaignId: "camp-1",
          runId: "run-1",
          sourceIdentity: "git:aaa:1111",
          completedSourceIdentity: null,
          startedAt: "2026-10-24T00:00:00.000Z",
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
      ],
    }),
    2,
    {
      campaignId: "camp-1",
      modelIdentity: "t427-stub / SAIFREN",
      combined: null,
      delivery: null,
      waves: [{ reportFile: null, status: "pending" }],
      live: { jobId: "zaicode-job:abc" },
    },
    at,
  );
  assert.equal(row.elapsed, "2h 0m", "four minutes short of two hours would be wrong");
  assert.equal(row.model, "t427-stub / SAIFREN");
  assert.equal(row.worker, "zaicode-job:abc");
  assert.equal(row.latestArtifact, null, "no wave has written a report yet");
});

test("a published layer is the artifact a reader is looking for, above the combined file", () => {
  const row = zaicodeAuditAutopilotRow(
    project({
      iteration: 1,
      campaignId: "camp-1",
      iterations: [
        {
          iteration: 1,
          campaignId: "camp-1",
          runId: "run-1",
          sourceIdentity: "git:aaa:1111",
          completedSourceIdentity: "git:aaa:1111",
          startedAt: "2026-10-24T00:00:00.000Z",
          completedAt: "2026-10-24T00:00:30.000Z",
          waveArtifacts: {},
          combinedSha256: "c".repeat(64),
          findingIds: [],
          remediationJobIds: [],
          remediationApplied: false,
          outcome: "findings",
          outcomeCode: "REMEDIATION_DELEGATED",
          failure: null,
        },
      ],
    }),
    2,
    {
      campaignId: "camp-1",
      modelIdentity: null,
      combined: { file: "combined.md" },
      delivery: { rel: "audit/1.md" },
      waves: [{ reportFile: "wave-3.md", status: "complete" }],
    },
    Date.parse("2026-10-24T09:00:00.000Z"),
  );
  assert.equal(row.latestArtifact, "audit/1.md");
  assert.equal(row.elapsed, "30s", "a finished iteration reports the time it took, not time since");
});

test("the states that will not move on their own need the operator; RUNNING and CLEAN_VERIFIED do not", () => {
  // CLEAN_VERIFIED is an outcome the operator does not have to act on: the
  // campaign converged, which is what they asked for.
  const needs = (state: ZaicodeAuditAutopilotState) => zaicodeAuditAutopilotNeedsOperator(state);
  assert.equal(needs("BLOCKED"), true);
  assert.equal(needs("NO_PROGRESS"), true);
  assert.equal(needs("STOPPED"), true);
  assert.equal(needs("RUNNING"), false);
  assert.equal(needs("PAUSED"), false, "a paused campaign waits for the operator but is not stuck");
  assert.equal(needs("CLEAN_VERIFIED"), false);
});

test("every campaign holding its workspace is offered as live", () => {
  const live = (state: ZaicodeAuditAutopilotState) => zaicodeAuditAutopilotIsLive(campaign({ state }));
  assert.equal(live("RUNNING"), true);
  assert.equal(live("PUBLISHING"), true);
  assert.equal(live("RE_AUDITING"), true);
  assert.equal(live("WAITING_EXECUTOR"), true);
  assert.equal(live("WAITING_AUTHORIZATION"), true);
  assert.equal(live("PAUSED"), true);
  assert.equal(live("QUIESCENT"), false);
  assert.equal(live("CLEAN_VERIFIED"), false);
  assert.equal(live("NO_PROGRESS"), false);
  assert.equal(live("STOPPED"), false);
  assert.equal(live("BLOCKED"), false);
});

test("an until-clean start carries no cap, whatever the leftover bound field says", () => {
  const plan = zaicodeAuditAutopilotStartPlan({
    mode: "UNTIL_CLEAN",
    maxIterations: "99",
    projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.ok && plan.maxIterations, null, "until-clean must not inherit a bound");
});

test("a bounded start requires a whole positive number", () => {
  const at = (maxIterations: string) =>
    zaicodeAuditAutopilotStartPlan({
      mode: "BOUNDED",
      maxIterations,
      projects: [{ workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" }],
    });
  for (const bad of ["", "0", "-1", "2.5", "many", "   "]) {
    const plan = at(bad);
    assert.equal(plan.ok, false, `${JSON.stringify(bad)} must not be accepted`);
  }
  const good = at(" 4 ");
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.maxIterations, 4);
});

test("a start with no projects is refused before it reaches the service", () => {
  const plan = zaicodeAuditAutopilotStartPlan({ mode: "UNTIL_CLEAN", maxIterations: "", projects: [] });
  assert.equal(plan.ok, false);
  assert.equal(plan.ok === false ? plan.reasonId : "", "zaicode.auditAutopilot.planNoProjects");
});

test("the grant summary lists only projects that really hold authority", () => {
  const state = campaign({
    projects: [project({ workspaceKey: "a", projectName: "A" }), project({ workspaceKey: "b", projectName: "B" })],
    grants: { a: grant() },
  });
  const summary = zaicodeAuditAutopilotGrantSummary(state);
  assert.deepEqual(
    summary?.projects.map((entry) => entry.projectName),
    ["A"],
    "a half-covered campaign must not read as authorized",
  );
  assert.equal(summary?.checkpointDue, false);
});

test("a campaign with no verified grant has no summary at all", () => {
  assert.equal(zaicodeAuditAutopilotGrantSummary(campaign()), null);
});

test("a checkpoint due is surfaced but does not hide the coverage", () => {
  const summary = zaicodeAuditAutopilotGrantSummary(
    campaign({ grants: { wk: grant({ checkpointDue: true }) } }),
  );
  assert.equal(summary?.projects.length, 1);
  assert.equal(summary?.checkpointDue, true);
});

test("every project of a campaign gets its own row, in order", () => {
  const rows = zaicodeAuditAutopilotRows(
    campaign({
      projects: [
        project({ workspaceKey: "a", projectName: "A" }),
        project({ workspaceKey: "b", projectName: "B", state: "CLEAN_VERIFIED" }),
      ],
    }),
  );
  assert.deepEqual(
    rows.map((row) => [row.projectName, row.state]),
    [
      ["A", "RUNNING"],
      ["B", "CLEAN_VERIFIED"],
    ],
  );
});

test("a stopped project surfaces the parent's reason verbatim", () => {
  const row = zaicodeAuditAutopilotRow(
    project({
      state: "NO_PROGRESS",
      stop: { by: "no_progress", code: "NO_PROGRESS", reason: "2 consecutive iterations left exactly the same open findings", at: NOW },
    }),
    2,
  );
  assert.equal(row.stopReason, "2 consecutive iterations left exactly the same open findings");
  assert.equal(row.needsOperator, true);
});

test("a waiting project shows the layer it waits on, and is not an operator decision", () => {
  const row = zaicodeAuditAutopilotRow(
    project({
      state: "WAITING_EXECUTOR",
      iteration: 2,
      executorWait: {
        iteration: 2,
        layerRel: "audit/1.md",
        layerSha256: "d".repeat(64),
        workRef: "T-900",
        auditedSourceIdentity: "git:aaa:1111",
        since: NOW,
        lastCheckAt: NOW,
        checks: 3,
        unanswered: 0,
      },
    }),
    2,
  );
  assert.equal(row.stateLabel, "waiting for the SAIPEN executor");
  assert.equal(row.waitingOn, "audit/1.md (T-900), checked 3 time(s)");
  assert.equal(row.needsOperator, false, "the executor moves this, not the operator");
});

test("a waiting campaign is live: the operator may still pause or stop it", () => {
  assert.equal(zaicodeAuditAutopilotIsLive(campaign({ state: "WAITING_EXECUTOR" })), true);
  assert.equal(zaicodeAuditAutopilotNeedsOperator("WAITING_EXECUTOR"), false);
});

test("an iteration's resolved interactions show as policy events, never as approvals", () => {
  const events = zaicodeAuditAutopilotEventHistory(
    campaign({
      projects: [
        project({
          campaignId: "quick3-current",
          iterations: [
            {
              iteration: 1,
              campaignId: "quick3-earlier",
              runId: "run-1",
              sourceIdentity: "git:aaa:1111",
              completedSourceIdentity: "git:bbb:2222",
              startedAt: NOW,
              completedAt: NOW,
              waveArtifacts: {},
              combinedSha256: null,
              findingIds: [],
              remediationJobIds: [],
              remediationApplied: false,
              outcome: "clean",
              outcomeCode: null,
              failure: null,
            },
          ],
        }),
      ],
    }),
    [
      {
        interactionId: "perm_1",
        jobId: "job-1",
        campaignId: "quick3-earlier",
        waveId: "core",
        classification: "ROUTINE_WORKFLOW_CONFIRMATION",
        decisionSource: "workflow_policy",
        resolution: "continued_without_human_answer",
        timestamp: NOW,
        nextTransition: "await the wave artifact",
      },
      {
        interactionId: "perm_2",
        jobId: "job-2",
        campaignId: "quick3-current",
        waveId: "second",
        classification: "RESOLVABLE_TECHNICAL_CHOICE",
        decisionSource: "workflow_policy",
        resolution: "continued_without_human_answer",
        timestamp: NOW,
        nextTransition: "start the performance wave",
      },
      {
        interactionId: "perm_3",
        jobId: "job-9",
        campaignId: "someone-elses-campaign",
        waveId: "core",
        classification: "ROUTINE_WORKFLOW_CONFIRMATION",
        decisionSource: "workflow_policy",
        resolution: "continued_without_human_answer",
        timestamp: NOW,
        nextTransition: "not this campaign",
      },
    ],
  );

  // Both the open campaign and the closed iteration belong to this autopilot;
  // another campaign's decisions must not appear under it.
  assert.deepEqual(
    events.map((event) => event.wave),
    ["core", "second"],
  );
  for (const event of events) {
    assert.match(event.decidedBy, /workflow policy/u);
    assert.doesNotMatch(event.decidedBy, /approv/u, "policy is not a human approval");
  }
});


test("Brick D: zaicodeA3ProjectSummary reports default OFF intent and DISABLED status when not started", () => {
  const summary = zaicodeA3ProjectSummary("wk-1", "/repo1", []);
  assert.equal(summary.intent, "OFF");
  assert.equal(summary.effectiveStatus, "DISABLED");
  assert.equal(summary.authority, "None");
  assert.equal(summary.campaignId, null);
  assert.equal(summary.currentIteration, "none");
  assert.equal(summary.blocker, null);
  assert.match(summary.nextAction, /Toggle A3 Autopilot ON/);
});

test("Brick D: zaicodeA3ProjectSummary reports WAITING_AUTHORIZATION when ON without persistent grant (never false RUNNING)", () => {
  const c = campaign({
    autopilotId: "ap-test-1",
    projects: [project({ workspaceKey: "wk-1", workspacePath: "/repo1", autopilotEnabled: true })],
    grants: {},
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repo1", [c]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "WAITING_AUTHORIZATION");
  assert.equal(summary.effectiveStatusLabel, "waiting for authorization");
  assert.equal(summary.authority, "None (WAITING_AUTHORIZATION)");
  assert.equal(summary.campaignId, "ap-test-1");
  assert.match(summary.blocker!, /T-424 authority dependency/);
  assert.match(summary.nextAction, /Supply operator persistent grant/);
});

test("Brick D: zaicodeA3ProjectSummary reports RUNNING when ON with valid SAIPEN grant", () => {
  const c = campaign({
    autopilotId: "ap-test-2",
    projects: [project({ workspaceKey: "wk-1", workspacePath: "/repo1", autopilotEnabled: true, iteration: 1 })],
    grants: {
      "wk-1": grant({ authoritySource: "E-6774", scope: "continuous_maintenance" }),
    },
  });
  const summary = zaicodeA3ProjectSummary("wk-1", "/repo1", [c], [{ campaignId: "ap-test-2", live: { jobId: "job-wave-1" } }]);
  assert.equal(summary.intent, "ON");
  assert.equal(summary.effectiveStatus, "RUNNING");
  assert.equal(summary.currentIteration, "iteration 1");
  assert.match(summary.authority, /E-6774/);
  assert.equal(summary.blocker, null);
});

test("Brick D: zaicodeA3ProjectSummary preserves PAUSED and STOPPED over ON intent", () => {
  const cPaused = campaign({
    autopilotId: "ap-test-3",
    state: "PAUSED",
    projects: [project({ workspaceKey: "wk-1", workspacePath: "/repo1", autopilotEnabled: true, state: "PAUSED" })],
    grants: { "wk-1": grant() },
  });
  const sPaused = zaicodeA3ProjectSummary("wk-1", "/repo1", [cPaused]);
  assert.equal(sPaused.effectiveStatus, "PAUSED");

  const cStopped = campaign({
    autopilotId: "ap-test-4",
    state: "STOPPED",
    projects: [project({ workspaceKey: "wk-1", workspacePath: "/repo1", autopilotEnabled: true, state: "STOPPED" })],
    grants: { "wk-1": grant() },
  });
  const sStopped = zaicodeA3ProjectSummary("wk-1", "/repo1", [cStopped]);
  assert.equal(sStopped.effectiveStatus, "STOPPED");
});
