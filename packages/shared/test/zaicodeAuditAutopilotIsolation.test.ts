import assert from "node:assert/strict";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotPause,
  zaicodeAuditAutopilotRollUp,
  zaicodeAuditAutopilotRunnable,
  zaicodeAuditAutopilotStop as stopCampaign,
  zaicodeAuditAutopilotWatchable,
  type ZaicodeAuditAutopilotAwait,
  type ZaicodeAuditAutopilotCampaign,
} from "../src/zaicode-audit-autopilot.js";

/**
 * T-686 / F14 / F32: a mixed campaign must not contaminate its healthy lanes.
 *
 * The reported failure is concrete. Project A is waiting for its executor to
 * finish a published repair; project B needs an operator authority grant;
 * project C has a recoverable failure; project D converged. The campaign roll-up
 * ranked B's need above A's live wait and `watchable` then returned an EMPTY set
 * for the whole campaign, so A's completed executor work was never observed and
 * A could never reach verification. One blocked sibling silenced healthy work.
 *
 * These tests are deterministic and pure: no launcher, no clock, no provider.
 */

const NOW = "2026-11-30T13:00:00.000Z";
const LATER = "2026-11-30T13:10:00.000Z";

function executorWait(layerRel: string): ZaicodeAuditAutopilotAwait {
  return {
    iteration: 1,
    layerRel,
    layerSha256: `sha256:${layerRel}`,
    workRef: null,
    auditedSourceIdentity: "src-1",
    since: NOW,
    lastCheckAt: NOW,
    checks: 0,
    unanswered: 0,
  };
}

function newMixedCampaign(): ZaicodeAuditAutopilotCampaign {
  return zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-mixed",
    operatorActionId: "op-mixed",
    mode: "UNTIL_CLEAN",
    maxIterations: null,
    projects: [
      { workspaceKey: "wk-a", workspacePath: "/a", projectName: "A" },
      { workspaceKey: "wk-b", workspacePath: "/b", projectName: "B" },
      { workspaceKey: "wk-c", workspacePath: "/c", projectName: "C" },
      { workspaceKey: "wk-d", workspacePath: "/d", projectName: "D" },
    ],
    now: NOW,
  });
}

/** A waits on its executor, B needs authority, C is recoverably blocked, D is clean. */
function mixedCampaign(): ZaicodeAuditAutopilotCampaign {
  const campaign = newMixedCampaign();
  const [a, b, c, d] = campaign.projects;
  assert.ok(a && b && c && d, "the fixture must carry four projects");
  a.state = "WAITING_EXECUTOR";
  a.executorWait = executorWait("audit/round-1.md");
  b.state = "WAITING_AUTHORIZATION";
  c.state = "BLOCKED";
  c.stop = { by: "blocked", code: "AUDIT_INCOMPLETE", reason: "provider cooldown", at: NOW };
  d.state = "CLEAN_VERIFIED";
  return campaign;
}

const keys = (projects: readonly { workspaceKey: string }[]) => projects.map((project) => project.workspaceKey);

test("1. the aggregate label names the live wait, not a sibling's authority need", () => {
  const campaign = mixedCampaign();
  assert.equal(zaicodeAuditAutopilotRollUp(campaign, LATER), "WAITING_EXECUTOR");
});

test("2. a healthy executor wait stays observable while a sibling needs authority", () => {
  const campaign = mixedCampaign();
  zaicodeAuditAutopilotRollUp(campaign, LATER);
  assert.deepEqual(keys(zaicodeAuditAutopilotWatchable(campaign)), ["wk-a"]);
});

test("3. no project acquires a sibling's authority, a park, or a clean verdict", () => {
  const campaign = mixedCampaign();
  zaicodeAuditAutopilotRollUp(campaign, LATER);
  zaicodeAuditAutopilotWatchable(campaign);
  const byKey = new Map(campaign.projects.map((project) => [project.workspaceKey, project]));
  assert.equal(byKey.get("wk-a")?.state, "WAITING_EXECUTOR");
  assert.equal(byKey.get("wk-b")?.state, "WAITING_AUTHORIZATION");
  assert.equal(byKey.get("wk-c")?.state, "BLOCKED");
  assert.equal(byKey.get("wk-d")?.state, "CLEAN_VERIFIED");
  assert.deepEqual(keys(zaicodeAuditAutopilotRunnable(campaign)), [], "no project is dispatchable in this state");
});

test("4. an operator Stop or Pause is still a campaign-wide boundary", () => {
  const stopped = mixedCampaign();
  assert.equal(stopCampaign(stopped, LATER), true);
  assert.deepEqual(keys(zaicodeAuditAutopilotWatchable(stopped)), []);

  const paused = mixedCampaign();
  assert.equal(zaicodeAuditAutopilotPause(paused, LATER), true);
  assert.deepEqual(keys(zaicodeAuditAutopilotWatchable(paused)), []);
});

test("5. a dispatchable sibling keeps the campaign RUNNING and runnable", () => {
  const campaign = newMixedCampaign();
  const [a, b] = campaign.projects;
  assert.ok(a && b);
  b.state = "WAITING_AUTHORIZATION";
  assert.equal(zaicodeAuditAutopilotRollUp(campaign, LATER), "RUNNING");
  const runnable = keys(zaicodeAuditAutopilotRunnable(campaign));
  assert.ok(runnable.includes("wk-a"), "the dispatchable sibling is still dispatchable");
  assert.ok(!runnable.includes("wk-b"), "authority is per project: B is not dispatchable");
});

test("6. a converged campaign whose only remaining project needs authority is not re-labelled clean", () => {
  const campaign = newMixedCampaign();
  const [a, b, c, d] = campaign.projects;
  assert.ok(a && b && c && d);
  a.state = "CLEAN_VERIFIED";
  b.state = "WAITING_AUTHORIZATION";
  c.state = "CLEAN_VERIFIED";
  d.state = "CLEAN_VERIFIED";
  assert.equal(zaicodeAuditAutopilotRollUp(campaign, LATER), "WAITING_AUTHORIZATION");
  assert.deepEqual(keys(zaicodeAuditAutopilotWatchable(campaign)), []);
});
