import assert from "node:assert/strict";
import test from "node:test";
import { zaicodeAuditAutopilotNewCampaign } from "@zcode/shared";
import { enrichDirectorHandback } from "../src/zaicode/zaicodeDirectorHandbackEnrichment.js";
import type { LifecycleAdmissionEvent } from "../src/zaicode/zaicodeDirectorRuntime.js";

test("the final response replaces a longer partial message and retains its own identity", () => {
  const workspace = { workspacePath: "/repo", workspaceKey: "wk", projectName: "project" };
  const at = new Date().toISOString();
  const project = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "test", operatorActionId: "test", mode: "UNTIL_CLEAN", now: at, projects: [workspace],
  }).projects[0]!;
  const partial: LifecycleAdmissionEvent = {
    workspaceKey: "wk", eventId: "turn:s:1", at, kind: "EXECUTOR_HAND_BACK", sourceIdentity: "rev",
    evidence: [], executorReplySummary: "still checking all the tools", executorReplyId: "partial",
  };
  assert.ok(enrichDirectorHandback(project, partial));
  const final = { ...partial, executorReplySummary: "Passed", executorReplyId: "final",
    executorReplyFinal: true, goalSummary: "Implement multiplication", executorGoalBound: true,
    evidence: ["executorToolReceipt call=test status=completed"] };
  assert.ok(enrichDirectorHandback(project, final));
  assert.equal(enrichDirectorHandback(project, partial), false);
  assert.equal(enrichDirectorHandback(project, final), false);
  assert.equal(project.lastExecutorReplyId, "final");
  assert.equal(project.lastExecutorReplySummary, "Passed");
  assert.deepEqual(project.lastExecutorToolReceipts, final.evidence);
});

test("a completion without a response cannot relabel a stored reply", () => {
  const project = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "test", operatorActionId: "test", mode: "UNTIL_CLEAN", now: new Date().toISOString(),
    projects: [{ workspacePath: "/repo", workspaceKey: "wk", projectName: "project" }],
  }).projects[0]!;
  project.lastExecutorReplyId = "known";
  project.lastExecutorReplySummary = "known response";
  assert.equal(enrichDirectorHandback(project, { kind: "EXECUTOR_HAND_BACK", eventId: "event", workspaceKey: "wk",
    at: "2026-12-01", evidence: [], sourceIdentity: null, executorReplyId: "other", executorReplyFinal: true }), false);
  assert.equal(project.lastExecutorReplyId, "known");
});
