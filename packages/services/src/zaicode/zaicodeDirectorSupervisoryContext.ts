import {
  ZAICODE_DIRECTOR_SUPERVISORY_ACTIONS,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorMissionMode,
} from "@zcode/shared";
import { directorCommittedCalls } from "./zaicodeDirectorBudget.js";
import {
  formatCompactSaipenMissionContext,
  type ZaicodeSaipenMissionSnapshot,
} from "./zaicodeSaipenMissionFormat.js";

/** Build the durable, compaction-safe supervisory context for one decision turn. */
export function buildSupervisoryContextText(input: {
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  sourceIdentity: string;
  missionMode: ZaicodeDirectorMissionMode;
  previousHandoffSummary: string | null;
  saipenMission?: ZaicodeSaipenMissionSnapshot | null;
  at: string;
}): string {
  const { campaign, project, sourceIdentity, missionMode, previousHandoffSummary, saipenMission, at } = input;
  const cfg = campaign.directorConfig;
  const projCfg = cfg?.projects.find((entry) => entry.workspaceKey === project.workspaceKey);
  const openFindings = project.findings.filter((f) => !f.resolved);
  const priorStrategies = (project.strategyHistory ?? [])
    .slice(-4)
    .map((step) => `L${step.level}@${step.at}: ${step.directive}`)
    .join(" | ");
  const recentIterations = project.iterations
    .slice(-4)
    .map(
      (it) =>
        `iter#${it.iteration}(${it.outcome}/${it.outcomeCode ?? "none"}, findings=${it.findingIds.length}, src=${it.sourceIdentity}->${it.completedSourceIdentity ?? "open"})`,
    )
    .join("; ");
  const grant = campaign.grants?.[project.workspaceKey];
  const budget = campaign.directorBudget;

  return [
    `Timestamp: ${at}`,
    `Mission identity: ${campaign.autopilotId} (generation=${campaign.missionGeneration ?? 1}, mode=${campaign.mode})`,
    `Mission mode: ${missionMode}`,
    `Project: ${project.projectName} (${project.workspaceKey})`,
    `Workspace path: ${project.workspacePath}`,
    `Project state: ${project.state} | iteration=${project.iteration} | consecutiveClean=${project.consecutiveClean}/${campaign.cleanIterationsRequired}`,
    `Examination baseline: ${
      project.iteration > 0 || project.lastExecutorHandbackId || project.verificationReceipt
        ? `examined (iterations=${project.iteration}, handbacks=${project.lastExecutorHandbackId ? "yes" : "none"}, verification=${project.verificationReceipt ? "recorded" : "none"})`
        : "NOT ESTABLISHED (unexamined project: choose a read-only investigation, do not wait)"
    }`,
    `Available producers: audit=${
      project.campaignId ? `open (${project.campaignId}, iteration ${project.iteration})` : "none"
    }; executor=${
      project.lastExecutorSessionId
        ? `${project.lastExecutorSessionId} (${project.bindingReconciliationStatus?.status ?? "bound"})`
        : "none (Host can resolve/create one on an authorized corrective dispatch)"
    }; handoff=${project.latestHandoffId ?? "none"}; verification=${
      project.verificationReceipt
        ? `receipt on ${project.verificationReceipt.sourceIdentity}`
        : "none"
    }; directReview=${project.directorDirectReview ? "in flight" : "none"}; executorWait=${
      project.executorWait?.layerRel ?? "none"
    }`,
    `Original task/goal: ${project.currentGoalSummary?.slice(0, 4_000) ?? "(none recorded — do not invent requirements)"}`,
    `Acceptance criteria: ${projCfg?.acceptanceCriteria?.trim() || "(none specified)"}`,
    `Executor session: ${project.lastExecutorSessionId ?? "none"} (${project.bindingReconciliationStatus?.status ?? "unbound"})`,
    `Latest executor handback: ${project.lastExecutorReplyId ?? "none"} :: ${project.lastExecutorReplySummary?.slice(0, 8_000) ?? "none"}`,
    `Executor tool receipts: ${project.lastExecutorToolReceipts?.slice(-16).join("; ") || "none"}`,
    `Current source identity: ${sourceIdentity} (previously audited: ${project.sourceIdentity ?? project.iterations.at(-1)?.sourceIdentity ?? "none"})`,
    `Verification receipt: ${
      project.verificationReceipt
        ? `src=${project.verificationReceipt.sourceIdentity}, tests=${String(project.verificationReceipt.testsPassed)}, build=${String(project.verificationReceipt.buildMatches)}`
        : "none"
    }`,
    `Unresolved findings (${openFindings.length}): ${
      openFindings.map((f) => `${f.id} [attempts=${f.attempts}] ${f.ticket}`).join("; ") || "none"
    }`,
    `Recent iterations: ${recentIterations || "none"}`,
    `Latest direct review: ${project.lastDirectReviewOutcome?.detail ?? "none"}`,
    `Prior strategy failures/escalations: level=${project.strategyLevel ?? 0}, active=${project.strategyDirective ?? "none"}, history=${priorStrategies || "none"}`,
    `No-change recoveries: ${project.noChangeRecoveries ?? 0}`,
    `Previous handoff: ${previousHandoffSummary ?? "none"}`,
    `Pending operations: auditCampaign=${project.campaignId ?? "none"}, executorWait=${project.executorWait?.layerRel ?? "none"}, feedbackRetry=${project.pendingFeedbackRetry?.handoffId ?? "none"}`,
    `Effective authority: ${grant ? `${grant.authoritySource} (${grant.scope}, goal=${grant.goalIngress})` : "unverified/none"}`,
    ...(saipenMission?.governed ? [formatCompactSaipenMissionContext(saipenMission)] : []),
    `Resource limits: callsUsed=${budget ? directorCommittedCalls(budget) : 0}/${budget?.unlimitedModelCalls ? "unlimited" : (budget?.modelCallLimit ?? "default")}, costCeiling=${cfg?.budgets.costCeiling ?? "none"}`,
    `Available actions: ${ZAICODE_DIRECTOR_SUPERVISORY_ACTIONS.join(", ")}`,
    `Authorized review specialist: ${cfg?.modelPolicy.specialists?.[project.workspaceKey]?.expertise ?? "none"}`,
  ].join("\n");
}
