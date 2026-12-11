import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeAuditAutopilotCampaign, ZaicodeAuditAutopilotProject } from "@zcode/shared";
import { classifyDirectorLaneState } from "../src/zaicode/director/zaicodeDirectorLaneClassifier.js";

/**
 * T-686 / F32: the lane classifier must describe the LANE it is given.
 *
 * The campaign state is an aggregate: the roll-up picks one label for whichever
 * project needed it. Reading that aggregate here relabelled healthy lanes, so a
 * project waiting normally for its executor was drawn as WAITING_AUTHORIZATION
 * or FAILED because a sibling was blocked. These cases pin the per-project
 * precedence and keep the one genuinely global boundary (an operator Stop).
 */

const NOW = Date.parse("2026-11-30T13:00:00.000Z");

function project(overrides: Partial<ZaicodeAuditAutopilotProject> = {}): ZaicodeAuditAutopilotProject {
  return {
    workspaceKey: "wk-a",
    workspacePath: "/a",
    projectName: "A",
    state: "WAITING_EXECUTOR",
    iteration: 1,
    campaignId: null,
    runId: null,
    sourceIdentity: "src-1",
    executorWait: {
      iteration: 1,
      layerRel: "audit/round-1.md",
      layerSha256: "sha256:layer",
      workRef: null,
      auditedSourceIdentity: "src-1",
      since: "2026-11-30T12:00:00.000Z",
      lastCheckAt: "2026-11-30T12:50:00.000Z",
      checks: 3,
      unanswered: 0,
    },
    consecutiveClean: 0,
    lastOpenFindingFingerprint: null,
    repeatedFindingStreak: 0,
    iterations: [],
    findings: [],
    stop: null,
    ...overrides,
  };
}

function campaign(state: string, lane: ZaicodeAuditAutopilotProject): ZaicodeAuditAutopilotCampaign {
  return {
    autopilotId: "ap-1",
    state,
    projects: [lane],
    stop: null,
    directorStopReason: null,
  } as unknown as ZaicodeAuditAutopilotCampaign;
}

const classify = (state: string, lane: ZaicodeAuditAutopilotProject) =>
  classifyDirectorLaneState(campaign(state, lane), lane, undefined, NOW, undefined, false);

test("1. a lane waiting for its executor is not relabelled by a sibling's authority need", () => {
  assert.equal(classify("WAITING_AUTHORIZATION", project()).state, "WAITING_EXECUTOR");
});

test("2. a lane waiting for its executor is not relabelled by a sibling's no-progress streak", () => {
  assert.equal(classify("NO_PROGRESS", project()).state, "WAITING_EXECUTOR");
});

test("3. a clean lane is not drawn as failed because a sibling is blocked", () => {
  assert.equal(classify("BLOCKED", project({ state: "CLEAN_VERIFIED" })).state, "VERIFIED_CLEAN");
});

test("4. a lane's own block is still reported as failed", () => {
  const blocked = project({
    state: "BLOCKED",
    stop: { by: "blocked", code: "AUDIT_INCOMPLETE", reason: "audit never answered", at: "2026-11-30T12:00:00.000Z" },
  });
  assert.equal(classify("RUNNING", blocked).state, "FAILED");
});

test("5. a lane's own authority wait is still reported as an authority wait", () => {
  assert.equal(classify("WAITING_AUTHORIZATION", project({ state: "WAITING_AUTHORIZATION" })).state, "WAITING_AUTHORIZATION");
});

test("6. a healthy watching lane keeps its own watching state", () => {
  assert.equal(classify("BLOCKED", project({ state: "RUNNING", executorWait: null })).state, "WATCHING");
});

test("7. an operator Stop is genuinely global and still stops every lane", () => {
  assert.equal(classify("STOPPED", project({ state: "RUNNING", executorWait: null })).state, "STOPPED");
  assert.equal(classify("STOPPED", project({ state: "CLEAN_VERIFIED" })).state, "STOPPED");
});
