/**
 * T-619 / SAIHANDOFF-25 Wave 5: assemble the full re-audit evidence package so
 * each Director re-audit actually reads and analyzes the previous SAIHANDOFF,
 * consumed input identity, executor's completed handback, source delta, and
 * objective verification receipts instead of running a disconnected generic scan.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ZCodeMessageWithParts,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditAutopilotProject,
  ZaicodeDirectorHandoffArtifact,
  ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotDeps } from "./zaicodeAuditAutopilotPorts.js";
import {
  listDirectorHandoffArtifacts,
  loadDirectorHandoffArtifact,
  updateDirectorHandoffArtifact,
} from "./zaicodeDirectorHandoff.js";
import { correlateSessionMessagesForRounds, type DirectorFeedbackRoundRef } from "./zaicodeDirectorConversations.js";

const execFileAsync = promisify(execFile);

export const DIRECTOR_REAUDIT_VERDICT_CATEGORIES = [
  "CONFIRMED_FIXED",
  "CLAIMED_FIXED_UNVERIFIED",
  "STILL_REPRODUCIBLE",
  "REGRESSION_INTRODUCED",
  "SUPERSEDED",
  "OUT_OF_SCOPE",
  "REQUIRES_OPERATOR_DECISION",
  "NO_REMAINING_OBJECTIVE_DEFECT",
] as const;

export type DirectorReauditVerdictCategory = (typeof DIRECTOR_REAUDIT_VERDICT_CATEGORIES)[number];

export interface DirectorReauditEvidencePackage {
  originalGoal: string | null;
  previousHandoff: ZaicodeDirectorHandoffArtifact | null;
  consumedInputIdentity: {
    targetSessionId: string | null;
    hostCommandId: string | null;
    pendingInputId: string | null;
    modelInputCommitId: string | null;
    executorTurnId: string | null;
  };
  executorHandback: {
    available: boolean;
    responseId: string | null;
    turnId: string | null;
    /** The FULL available final handback text; never a lossy excerpt. */
    text: string | null;
    reason: string;
    /** T-620: earlier assistant messages in the same turn that are NOT the terminal handback. */
    intermediateCount: number;
  };
  sourceChanges: {
    previousSourceIdentity: string | null;
    currentSourceIdentity: string;
    moved: boolean;
    diffStat: string | null;
  };
  workStatus: {
    linkedWorkIds: string[];
    openFindings: string[];
  };
  verificationReceipt: ZaicodeDirectorVerificationReceipt | null;
  unresolvedCriteria: string[];
  knownBlockers: string[];
}

/**
 * T-620 (§7): the last COMPLETED assistant message in a session, read directly
 * from the transcript when there is no Director round to correlate against
 * (the first audit of an already-working session). Interrupted and failed
 * messages are skipped: a crashed turn is not a handback.
 */
function lastCompletedAssistantHandback(
  messages: readonly ZCodeMessageWithParts[],
): { text: string; responseId: string | null; turnId: string | null } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const raw = messages[index] as unknown as Record<string, unknown> | undefined;
    if (!raw) continue;
    const info = (raw.info && typeof raw.info === "object" ? raw.info : raw.message) as
      | Record<string, unknown>
      | undefined;
    if (!info || info.role !== "assistant") continue;
    if (info.error || info.status === "interrupted" || info.status === "error") continue;
    const parts = Array.isArray(raw.parts) ? raw.parts : [];
    const text = parts
      .map((part) => (part as Record<string, unknown>)?.text)
      .filter((chunk): chunk is string => typeof chunk === "string" && chunk.trim().length > 0)
      .join("\n")
      .trim();
    if (!text) continue;
    const responseId = typeof info.messageId === "string" ? info.messageId : typeof info.id === "string" ? info.id : null;
    const turnId = typeof info.turnId === "string" ? info.turnId : null;
    return { text, responseId, turnId };
  }
  return null;
}

function extractGitSha(sourceIdentity: string | null | undefined): string | null {
  if (!sourceIdentity) return null;
  const match = /^git:([0-9a-f]{7,40})(?::|$)/i.exec(sourceIdentity.trim());
  if (match) return match[1]!;
  if (/^[0-9a-f]{7,40}$/i.test(sourceIdentity.trim())) return sourceIdentity.trim();
  return null;
}

export async function readGitDiffStatSafe(
  workspacePath: string,
  previousSourceIdentity: string | null,
  currentSourceIdentity: string,
): Promise<string | null> {
  const prevSha = extractGitSha(previousSourceIdentity);
  const currSha = extractGitSha(currentSourceIdentity);
  if (!prevSha || !currSha || prevSha === currSha) return null;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["diff", "--stat", `${prevSha}..${currSha}`],
      { cwd: workspacePath, timeout: 4000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    return trimmed ? trimmed.slice(0, 1500) : null;
  } catch {
    return null;
  }
}

/**
 * Assemble all authoritative evidence available before launching a Director
 * audit/re-audit iteration. Also correlates and records the executor's real
 * assistant reply onto the prior SAIHANDOFF artifact when readable.
 */
export async function assembleDirectorReauditContext(
  deps: ZaicodeAuditAutopilotDeps,
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  currentSourceIdentity: string,
  at: string,
): Promise<DirectorReauditEvidencePackage> {
  const storeRoot = deps.store.root();
  const previousHandoff =
    (project.latestHandoffId
      ? loadDirectorHandoffArtifact(storeRoot, campaign.autopilotId, project.latestHandoffId)
      : null) ??
    listDirectorHandoffArtifacts(storeRoot, [campaign], {
      autopilotId: campaign.autopilotId,
      workspaceKey: project.workspaceKey,
      limit: 1,
    })[0] ??
    null;

  const projectConfig = campaign.directorConfig?.projects.find(
    (entry) => entry.workspaceKey === project.workspaceKey,
  );
  const criteriaLines = (projectConfig?.acceptanceCriteria ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const targetSessionId = previousHandoff?.targetSessionId ?? project.lastExecutorSessionId ?? null;
  let modelInputCommitId = previousHandoff?.modelInputCommitId ?? null;
  let executorTurnId = previousHandoff?.executorTurnId ?? null;
  let executorResponseId = previousHandoff?.executorResponseId ?? project.lastExecutorReplyId ?? null;
  let executorReplyText = previousHandoff?.executorResponseSummary ?? project.lastExecutorReplySummary ?? null;
  let handbackReason = "no previous executor session bound";
  let intermediateCount = 0;

  if (targetSessionId && deps.readSessionMessages) {
    try {
      // T-620 (§7): 80 messages is not enough history to guarantee the final
      // handback is inside the window on a long-running executor session.
      const messages = await deps.readSessionMessages({
        workspacePath: project.workspacePath,
        sessionId: targetSessionId,
        limit: 400,
      });
      if (previousHandoff) {
        const round: DirectorFeedbackRoundRef = {
          directorCampaignId: campaign.autopilotId,
          auditCampaignId: previousHandoff.auditCampaignId,
          auditRunId: previousHandoff.auditRunId,
          handoffArtifactId: previousHandoff.handoffId,
          handoffDigest: previousHandoff.contentSha256,
          directorFeedbackId: previousHandoff.feedbackId ?? previousHandoff.handoffId,
          deliveryId: `director-delivery:${previousHandoff.auditRunId}`,
          hostCommandId: previousHandoff.hostCommandId,
          pendingInputId: previousHandoff.pendingInputId,
          sessionId: targetSessionId,
          goalGeneration: previousHandoff.goalGeneration,
          sourceIdentity: previousHandoff.sourceIdentity,
          workId: previousHandoff.linkedWorkIds[0] ?? null,
          workspaceKey: project.workspaceKey,
          workspacePath: project.workspacePath,
          at: previousHandoff.createdAt,
          recordedExecutorTurnId: previousHandoff.executorTurnId,
          recordedExecutorResponseId: previousHandoff.executorResponseId,
        };
        const correlated = correlateSessionMessagesForRounds(messages, [round]);
        const commitItem = correlated.find(
          (item) => item.kind === "MODEL_INPUT_COMMITTED" && item.handoffArtifactId === previousHandoff.handoffId,
        );
        // The TERMINAL handback is the LAST authoritative reply of this round,
        // not the first one: an executor may emit several intermediate
        // assistant messages inside one turn.
        const replies = correlated.filter(
          (item) =>
            item.actor === "EXECUTOR" &&
            item.kind === "EXECUTOR_REPLIED" &&
            item.correlationStatus === "AUTHORITATIVE" &&
            item.handoffArtifactId === previousHandoff.handoffId,
        );
        const replyItem = replies.at(-1);
        intermediateCount = Math.max(0, replies.length - 1);
        if (commitItem) {
          modelInputCommitId = commitItem.modelInputCommitId ?? commitItem.executorResponseId ?? modelInputCommitId;
          executorTurnId = commitItem.executorTurnId ?? executorTurnId;
        }
        if (replyItem) {
          executorResponseId = replyItem.executorResponseId ?? executorResponseId;
          executorTurnId = replyItem.executorTurnId ?? executorTurnId;
          executorReplyText = replyItem.body;
          handbackReason = `authoritatively correlated reply ${replyItem.executorResponseId ?? "(id-unrecorded)"}`;
          project.lastExecutorReplyId = executorResponseId;
          project.lastExecutorReplySummary = executorReplyText.slice(0, 600);
          updateDirectorHandoffArtifact(storeRoot, campaign.autopilotId, previousHandoff.handoffId, {
            modelInputCommitId,
            executorTurnId,
            executorResponseId,
            executorResponseSummary: executorReplyText.slice(0, 1200),
            deliveryState: "EXECUTOR_REPLIED",
            lifecycleStage: "REVIEW_PENDING",
            updatedAt: at,
          });
        } else {
          handbackReason = commitItem
            ? "feedback input committed, but no authoritatively correlated executor assistant reply observed yet"
            : "no authoritatively correlated executor reply found for previous handoff";
        }
      } else {
        // T-620 (§7, initial existing-session case): the first Director audit of
        // a session that was already working has no Director round to correlate
        // against, and must still read the executor's last completed report
        // instead of ignoring the history entirely.
        const initial = lastCompletedAssistantHandback(messages);
        if (initial) {
          executorReplyText = initial.text;
          executorResponseId = initial.responseId ?? executorResponseId;
          executorTurnId = initial.turnId ?? executorTurnId;
          handbackReason = `initial audit: latest completed executor report ${initial.responseId ?? "(id-unrecorded)"}`;
          project.lastExecutorReplyId = executorResponseId;
          project.lastExecutorReplySummary = initial.text.slice(0, 600);
        } else {
          handbackReason = "no previous SAIHANDOFF recorded and no completed executor report found";
        }
      }
    } catch (error) {
      handbackReason = `session ${targetSessionId} unreadable: ${error instanceof Error ? error.message : String(error)}`;
    }
  } else if (targetSessionId) {
    handbackReason = "host exposes no session message reader";
  }

  const prevSource = previousHandoff?.sourceIdentity ?? project.iterations.at(-1)?.sourceIdentity ?? null;
  const [diffStat, verificationReceipt] = await Promise.all([
    readGitDiffStatSafe(project.workspacePath, prevSource, currentSourceIdentity),
    deps.readVerificationEvidence
      ? deps.readVerificationEvidence(project.workspacePath, currentSourceIdentity).catch(() => null)
      : Promise.resolve(project.verificationReceipt ?? null),
  ]);

  const verifiedSet = new Set((verificationReceipt?.verifiedCriteria ?? []).map((c) => c.trim().toLowerCase()));
  const unresolvedCriteria = criteriaLines.filter((c) => !verifiedSet.has(c.trim().toLowerCase()));
  const knownBlockers = [
    ...(verificationReceipt?.blockers ?? []),
    ...(project.stop?.reason ? [project.stop.reason] : []),
  ];

  return {
    originalGoal: project.currentGoalSummary ?? previousHandoff?.originalGoal ?? (criteriaLines[0] ?? null),
    previousHandoff,
    consumedInputIdentity: {
      targetSessionId,
      hostCommandId: previousHandoff?.hostCommandId ?? null,
      pendingInputId: previousHandoff?.pendingInputId ?? null,
      modelInputCommitId,
      executorTurnId,
    },
    executorHandback: {
      available: Boolean(executorReplyText),
      responseId: executorResponseId,
      turnId: executorTurnId,
      text: executorReplyText,
      reason: handbackReason,
      intermediateCount,
    },
    sourceChanges: {
      previousSourceIdentity: prevSource,
      currentSourceIdentity,
      moved: Boolean(prevSource && prevSource !== currentSourceIdentity),
      diffStat,
    },
    workStatus: {
      linkedWorkIds: previousHandoff?.linkedWorkIds ?? [],
      openFindings: project.findings.filter((f) => !f.resolved).map((f) => `${f.id} (${f.ticket})`),
    },
    verificationReceipt,
    unresolvedCriteria,
    knownBlockers,
  };
}

/** Format the assembled re-audit evidence package for injection into `composeDirectorPrompt`. */
export function formatReauditEvidenceLines(pkg: DirectorReauditEvidencePackage): string[] {
  const lines: string[] = [
    `Original goal: ${pkg.originalGoal ?? "not explicitly recorded"}`,
    `Source transition: ${pkg.sourceChanges.previousSourceIdentity ?? "initial"} -> ${pkg.sourceChanges.currentSourceIdentity} (moved=${String(pkg.sourceChanges.moved)})`,
  ];
  if (pkg.sourceChanges.diffStat) {
    lines.push(`Source diff stat:\n${pkg.sourceChanges.diffStat}`);
  }
  if (pkg.previousHandoff) {
    lines.push(
      `Previous Director SAIHANDOFF: ${pkg.previousHandoff.handoffId} (#${pkg.previousHandoff.sequenceNumber}, digest=${pkg.previousHandoff.contentSha256.slice(0, 16)}, findings=${pkg.previousHandoff.findings.length})`,
      `Previous findings to re-verify: ${pkg.previousHandoff.findings.map((f) => `[${f.severity}] ${f.ticket}`).join("; ") || "none"}`,
      `Consumed input identity: session=${pkg.consumedInputIdentity.targetSessionId ?? "none"}, commandId=${pkg.consumedInputIdentity.hostCommandId ?? "none"}, commitId=${pkg.consumedInputIdentity.modelInputCommitId ?? "unconfirmed"}, turnId=${pkg.consumedInputIdentity.executorTurnId ?? "unconfirmed"}`,
    );
  }
  if (pkg.executorHandback.available && pkg.executorHandback.text) {
    // T-620 (§7): a substantive report does not fit in 2000 characters. Give the
    // audit a real budget, and when even that is exceeded say exactly how much
    // was omitted and where the immutable full text lives -- never silently cut
    // the evidence the verdict depends on.
    const HANDOFF_CONTEXT_BUDGET = 12000;
    const full = pkg.executorHandback.text;
    const body = full.length > HANDOFF_CONTEXT_BUDGET ? full.slice(0, HANDOFF_CONTEXT_BUDGET) : full;
    const intermediate =
      pkg.executorHandback.intermediateCount > 0
        ? `, ${pkg.executorHandback.intermediateCount} earlier intermediate message(s) not treated as the handback`
        : "";
    lines.push(
      `Executor completed handback (${pkg.executorHandback.responseId ?? "correlated"} / turn ${pkg.executorHandback.turnId ?? "unknown"}${intermediate}):\n${body}`,
    );
    if (body.length < full.length) {
      lines.push(
        `Handback excerpted: ${full.length - body.length} of ${full.length} characters omitted from this prompt. The immutable full report is canonical session message ${pkg.executorHandback.responseId ?? "(id-unrecorded)"}; read it before judging the claim.`,
      );
    }
  } else {
    lines.push(`Executor completed handback: unavailable (${pkg.executorHandback.reason})`);
  }
  if (pkg.workStatus.linkedWorkIds.length > 0 || pkg.workStatus.openFindings.length > 0) {
    lines.push(
      `Work status: tickets=[${pkg.workStatus.linkedWorkIds.join(", ") || "none"}], openFindings=[${pkg.workStatus.openFindings.join("; ") || "none"}]`,
    );
  }
  if (pkg.verificationReceipt) {
    lines.push(
      `Verification receipt: testsPassed=${String(pkg.verificationReceipt.testsPassed)} (${pkg.verificationReceipt.testReceiptRef ?? "no-ref"}), buildMatches=${String(pkg.verificationReceipt.buildMatches)} (${pkg.verificationReceipt.buildReceiptRef ?? "no-ref"}), ticketTerminal=${String(pkg.verificationReceipt.ticketTerminal)}`,
    );
  } else {
    lines.push("Verification receipt: none recorded for current source identity");
  }
  if (pkg.unresolvedCriteria.length > 0) {
    lines.push(`Unresolved acceptance criteria: ${pkg.unresolvedCriteria.join("; ")}`);
  }
  if (pkg.knownBlockers.length > 0) {
    lines.push(`Known blockers: ${pkg.knownBlockers.join("; ")}`);
  }
  if (pkg.previousHandoff) {
    lines.push(
      `RE-AUDIT VERDICT CONTRACT: For every prior finding and executor claim, verify against actual source and test receipts and distinguish: ${DIRECTOR_REAUDIT_VERDICT_CATEGORIES.join(", ")}. Reject any false DONE claim that leaves a reproducible defect or fails mandatory verification gates.`,
    );
  }
  return lines;
}
