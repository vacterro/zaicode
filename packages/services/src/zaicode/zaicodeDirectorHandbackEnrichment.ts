import type { ZaicodeAuditAutopilotProject } from "@zcode/shared";
import type { LifecycleAdmissionEvent } from "./zaicodeDirectorRuntime.js";

/** Called after binding session and completion identity. Returns true only for new evidence. */
export function enrichDirectorHandback(project: ZaicodeAuditAutopilotProject, event: LifecycleAdmissionEvent): boolean {
  let changed = false;
  const summary = event.executorReplySummary?.trim();
  const replyId = event.executorReplyId ?? null;
  if (summary && (!project.lastExecutorReplySummary ||
    (event.executorReplyFinal && !project.lastExecutorReplyFinal) ||
    (event.executorReplyFinal && !project.lastExecutorReplyId && replyId && summary === project.lastExecutorReplySummary))) {
    project.lastExecutorReplySummary = summary;
    project.lastExecutorReplyId = replyId;
    project.lastExecutorReplyFinal = event.executorReplyFinal === true;
    changed = true;
  }
  if (event.goalSummary && (!project.currentGoalSummary || (event.executorGoalBound && !project.lastExecutorGoalBound))) {
    project.currentGoalSummary = event.goalSummary;
    project.lastExecutorGoalBound = event.executorGoalBound === true;
    changed = true;
  }
  const receipts = new Set(project.lastExecutorToolReceipts);
  for (const receipt of event.evidence) {
    if (receipt.startsWith("executorToolReceipt ") && receipts.size < 256) receipts.add(receipt);
  }
  if (receipts.size !== (project.lastExecutorToolReceipts?.length ?? 0)) {
    project.lastExecutorToolReceipts = [...receipts];
    changed = true;
  }
  return changed;
}
