import assert from "node:assert/strict";
import test from "node:test";
import {
  zaicodeAuditAutopilotNewCampaign,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
import { admitLifecycleEvent } from "../src/zaicode/zaicodeDirectorRuntime.js";

/**
 * SAIHANDOFF-12 §6 (T-686): a converged project must not keep presenting an
 * old certification as if it described the current source. A failed executor
 * terminal is recorded as a fact without claiming completion, and only a
 * source that moved away from the certified revision reopens the review --
 * never a rebind, never a completion, never a blind reopen on an unchanged
 * source.
 */

const NOW = "2026-12-03T14:00:00.000Z";
const WORKSPACE = { workspaceKey: "wk", workspacePath: "/repo", projectName: "Repo" };

function directorConfig(): ZaicodeDirectorConfig {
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

function convergedCampaign(state: "CLEAN_VERIFIED" | "QUIESCENT" = "CLEAN_VERIFIED"): ZaicodeAuditAutopilotCampaign {
  const campaign = zaicodeAuditAutopilotNewCampaign({
    autopilotId: "ap-stale", operatorActionId: "op-stale", mode: "UNTIL_CLEAN",
    directorConfig: directorConfig(),
    projects: [WORKSPACE], now: NOW,
  });
  const project = campaign.projects[0]!;
  project.lastExecutorSessionId = "sess-bound";
  project.state = state;
  project.consecutiveClean = 2;
  project.iterations = [1, 2].map((index) => ({
    iteration: index,
    campaignId: `ac-clean-${index}`,
    runId: `run-clean-${index}`,
    sourceIdentity: "sha256:certified",
    completedSourceIdentity: "sha256:certified",
    startedAt: NOW, completedAt: NOW,
    waveArtifacts: {}, combinedSha256: `combined-${index}`,
    findingIds: [], remediationJobIds: [], remediationApplied: false,
    outcome: "clean" as const, outcomeCode: null, failure: null,
  }));
  project.iteration = 2;
  campaign.state = state;
  return campaign;
}

function failedTerminal(campaign: ZaicodeAuditAutopilotCampaign, observedSource: string | null) {
  return admitLifecycleEvent(campaign, campaign.projects[0]!, {
    eventId: `session-turn:sess-bound:turn-failed-${observedSource ?? "none"}`,
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: WORKSPACE.workspaceKey,
    sourceIdentity: observedSource,
    outcome: "failed",
    sourceOrigin: "remediation",
    executorSessionId: "sess-bound",
    executorReplySummary: "the model turn failed",
    goalSummary: null,
    evidence: ["sessionTurn turn.failed session=sess-bound"],
  });
}

test("C1. SAIHANDOFF-12 §6: a failed turn on a moved source reopens the stale review", async () => {
  const campaign = convergedCampaign();
  const admission = failedTerminal(campaign, "sha256:moved");
  assert.equal(admission.admitted, true, "the terminal fact is recorded");
  assert.equal(admission.scheduleReview, true, "the certification no longer describes the current source");
  assert.equal(admission.record?.state, "WAITING_FOR_EXECUTOR", "no completion is claimed");
  assert.equal(admission.reason, "the certified revision no longer describes the current source; review reopened");
});

test("C2. SAIHANDOFF-12 §6: a failed turn on the unchanged source records the fact without reopening", async () => {
  const campaign = convergedCampaign();
  const admission = failedTerminal(campaign, "sha256:certified");
  assert.equal(admission.admitted, true);
  assert.equal(admission.scheduleReview, false, "the certification still describes the current source");
  assert.equal(admission.record?.state, "WAITING_FOR_EXECUTOR");
});

test("C3. SAIHANDOFF-12 §6: an unverifiable observed source never reopens", async () => {
  for (const observed of [null, "unknown", "partial:abc"] as const) {
    const campaign = convergedCampaign();
    const admission = failedTerminal(campaign, observed);
    assert.equal(admission.scheduleReview, false, `no reopen for ${String(observed)}`);
    assert.equal(admission.admitted, true);
  }
});

test("C4. SAIHANDOFF-12 §6: a completed turn still schedules the review directly", async () => {
  const campaign = convergedCampaign();
  const admission = admitLifecycleEvent(campaign, campaign.projects[0]!, {
    eventId: "session-turn:sess-bound:turn-done",
    at: NOW,
    kind: "EXECUTOR_HAND_BACK",
    workspaceKey: WORKSPACE.workspaceKey,
    sourceIdentity: "sha256:moved",
    outcome: "completed",
    sourceOrigin: "remediation",
    executorSessionId: "sess-bound",
    goalSummary: "finished the task",
    evidence: ["sessionTurn turn.completed session=sess-bound"],
  });
  assert.equal(admission.admitted, true);
  assert.equal(admission.scheduleReview, true, "a completed turn reopens convergence as before");
});

test("C5. SAIHANDOFF-12 §6: a paused campaign never admits the failed terminal", async () => {
  const campaign = convergedCampaign();
  campaign.state = "PAUSED";
  const admission = failedTerminal(campaign, "sha256:moved");
  assert.equal(admission.admitted, false, `paused campaign refuses (${admission.reason})`);
  assert.equal(admission.scheduleReview, false);
});

test("C6. SAIHANDOFF-12 §6: a quiescent watching project reopens on a moved source too", async () => {
  const campaign = convergedCampaign("QUIESCENT");
  const admission = failedTerminal(campaign, "sha256:moved");
  assert.equal(admission.admitted, true);
  assert.equal(admission.scheduleReview, true);
});
