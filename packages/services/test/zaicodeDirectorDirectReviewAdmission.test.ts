import assert from "node:assert/strict";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign, type ZaicodeAuditAutopilotCampaign } from "@zcode/shared";
import { directorDirectReviewAdmitted } from "../src/zaicode/zaicodeDirectorAutopilotHelpers.js";

const NOW = "2026-12-16T00:00:00.000Z";
const KEY = "wk";
const REVIEW = "direct-00000000-0000-4000-8000-000000000001";

function freshCampaign(): ZaicodeAuditAutopilotCampaign {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "camp",
    operatorActionId: "op",
    mode: "UNTIL_CLEAN",
    maxIterations: null,
    projects: [{ workspaceKey: KEY, workspacePath: "/repo", projectName: "Repo" }],
    now: NOW,
  });
  campaign.projects[0]!.directorDirectReview = {
    reviewId: REVIEW,
    jobId: null,
    scope: "seeded defect",
    sourceIdentity: "content:abc",
    cycleKey: "cycle",
    startedAt: NOW,
    slotLeaseId: null,
  };
  return campaign;
}

test("the first review of a fresh campaign is admitted before any SAIPEN grant is recorded", () => {
  const campaign = freshCampaign();
  assert.deepEqual(campaign.grants, {}, "a fresh campaign has no recorded grant");
  assert.equal(directorDirectReviewAdmitted(campaign, KEY, REVIEW), true);
});

test("only the live campaign's current review intent is admitted", () => {
  assert.equal(directorDirectReviewAdmitted(null, KEY, REVIEW), false, "unknown campaign");
  assert.equal(directorDirectReviewAdmitted(freshCampaign(), KEY, "direct-other"), false, "another review id");
  assert.equal(directorDirectReviewAdmitted(freshCampaign(), "other", REVIEW), false, "another workspace");
  const stopped = freshCampaign();
  stopped.state = "STOPPED";
  assert.equal(directorDirectReviewAdmitted(stopped, KEY, REVIEW), false, "stopped campaign");
  const paused = freshCampaign();
  paused.state = "PAUSED";
  assert.equal(directorDirectReviewAdmitted(paused, KEY, REVIEW), false, "paused campaign");
  const waiting = freshCampaign();
  waiting.projects[0]!.state = "WAITING_EXECUTOR";
  assert.equal(directorDirectReviewAdmitted(waiting, KEY, REVIEW), false, "project not running");
  const off = freshCampaign();
  off.projects[0]!.autopilotEnabled = false;
  assert.equal(directorDirectReviewAdmitted(off, KEY, REVIEW), false, "Director switched off for the project");
});
