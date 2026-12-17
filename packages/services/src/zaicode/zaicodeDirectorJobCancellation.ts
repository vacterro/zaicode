import type { ZaicodeAuditAutopilotCampaign } from "@zcode/shared";
import type { ZaicodeAuditAutopilotDeps } from "./zaicodeAuditAutopilotPorts.js";

/**
 * The jobs a Director campaign started and must take back when the operator
 * withdraws the permission they stood on (OFF, Pause, Stop, a refused grant).
 */
export interface DirectorJobCancellation {
  deps: Pick<ZaicodeAuditAutopilotDeps, "jobs" | "audit" | "store" | "logger">;
  /** The service's bounded observation: an answer that never arrives cannot hold the lock. */
  bounded: <T>(label: string, operation: Promise<T>) => Promise<T>;
}

/** Cancel the read-only Direct Review jobs and free the audit slots they held. */
export async function cancelDirectReviewJobs(
  { deps, bounded }: DirectorJobCancellation,
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey?: string,
): Promise<void> {
  const cancel = deps.jobs.cancel;
  if (!cancel) return;
  await Promise.all(
    campaign.projects.map(async (project) => {
      const review = project.directorDirectReview;
      if (!review || (workspaceKey && workspaceKey !== project.workspaceKey)) return;
      try {
        const jobId =
          review.jobId ?? (await deps.audit.readDirectReviewRecord?.(review.reviewId))?.jobId;
        if (!jobId) return;
        const job = await bounded("Direct Review cancellation", cancel(jobId));
        if (job?.status !== "running" && review.slotLeaseId)
          deps.store.releaseAuditSlot({ leaseId: review.slotLeaseId });
      } catch (error) {
        deps.logger?.warn(
          `ZAICODE autopilot: Direct Review cancellation not confirmed for ${review.reviewId}`,
          error,
        );
      }
    }),
  );
}

/**
 * T43: a remediation job the Director queued stands on the authority it had
 * then. Once that ends the job must not start later from the queue; a job that
 * already runs is left to Stop, which cancels it at its own safe boundary.
 */
export async function cancelQueuedRepairJobs(
  { deps, bounded }: DirectorJobCancellation,
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey?: string,
): Promise<void> {
  const cancel = deps.jobs.cancel;
  if (!cancel) return;
  await Promise.all(
    campaign.projects.map(async (project) => {
      if (!project.campaignId || (workspaceKey && workspaceKey !== project.workspaceKey)) return;
      try {
        const audit = await bounded("repair job lookup", deps.audit.getCampaign(project.campaignId));
        const jobId = audit?.fixJobId ?? audit?.remediationJobId;
        if (!jobId) return;
        const job = await bounded("repair job read", deps.jobs.get(jobId));
        if (job?.status === "queued" || job?.status === "ready")
          await bounded("repair job cancellation", cancel(jobId));
      } catch (error) {
        deps.logger?.warn(
          `ZAICODE autopilot: queued repair of ${project.projectName} could not be cancelled`,
          error,
        );
      }
    }),
  );
}
