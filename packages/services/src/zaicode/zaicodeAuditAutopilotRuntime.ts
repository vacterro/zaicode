import type { IZaicodeAuditService } from "./zaicodeAudits.js";
import type { IZaicodeJobService } from "./zaicodeJobs.js";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import { readSaipenAuditLayer } from "./zaicodeSaipenAuditLayer.js";
import { readSaipenPersistentGrant } from "./zaicodeSaipenGrant.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotAuditPort,
  type ZaicodeAuditAutopilotDeps,
  type ZaicodeAuditAutopilotGrantAnswer,
} from "./zaicodeAuditAutopilotService.js";

/**
 * Bind the A3 autopilot to the services that already own the work.
 *
 * The orchestrator depends on narrow ports rather than on the concrete
 * services: it must be testable without a job queue, and it must not be able to
 * reach a capability it was never granted. This factory is the only place the
 * two meet, so the set of things the autopilot can do is exactly what is
 * listed here.
 */

export function auditPortOf(
  audits: IZaicodeAuditService,
  sourceIdentityOf: (workspacePath: string) => Promise<string>,
): ZaicodeAuditAutopilotAuditPort {
  return {
    // getState() reconciles every active campaign against its jobs before it
    // answers. That is what makes the wave statuses read afterwards current
    // rather than a snapshot from the previous poll.
    async settle() {
      await audits.getState();
    },
    // The published signature takes no run id, and the implementation defaults
    // to REPORTS_ONLY when there is none -- exactly the policy this parent
    // needs. It cannot pass FIX_WITH_SAIPEN through this port at all.
    generate: (project) => audits.generate(project),
    work: (campaignId) => audits.work(campaignId),
    getCampaign: (campaignId) => audits.getCampaign(campaignId),
    cancel: (campaignId) => audits.cancel(campaignId),
    // Same wave, same campaign, next attempt: the audit service resets only the
    // stuck wave to pending and re-enqueues it, so the earlier waves' validated
    // artifacts stay binding evidence.
    retry: (campaignId) => audits.retry(campaignId),
    fixWithSaipen: (campaignId) => audits.fixWithSaipen(campaignId),
    readReport: (campaignId, waveId) => audits.readReport(campaignId, waveId),
    sourceIdentityOf,
  };
}

export function jobsPortOf(jobs: IZaicodeJobService): {
  get(jobId: string): Promise<{ status: string } | null>;
} {
  return {
    async get(jobId) {
      const job = await jobs.get(jobId);
      return job ? { status: job.status } : null;
    },
  };
}

export interface ZaicodeAuditAutopilotRuntime {
  audits: IZaicodeAuditService;
  jobs: IZaicodeJobService;
  store: ZaicodeAuditAutopilotStore;
  sourceIdentityOf(workspacePath: string): Promise<string>;
  /** Ask SAIPEN for the workspace's standing grant. Defaults to the real reader. */
  readGrant?: (workspacePath: string) => Promise<ZaicodeAuditAutopilotGrantAnswer>;
  /** Read one published layer's lifecycle. Defaults to the real inbox reader. */
  readLayer?: ZaicodeAuditAutopilotDeps["readLayer"];
  now?: () => Date;
  logger?: ZaicodeAuditAutopilotDeps["logger"];
}

export function createZaicodeAuditAutopilot(
  runtime: ZaicodeAuditAutopilotRuntime,
): ZaicodeAuditAutopilotService {
  return new ZaicodeAuditAutopilotService({
    store: runtime.store,
    audit: auditPortOf(runtime.audits, runtime.sourceIdentityOf),
    jobs: jobsPortOf(runtime.jobs),
    readGrant: runtime.readGrant ?? ((workspacePath) => readSaipenPersistentGrant(workspacePath)),
    readLayer:
      runtime.readLayer ?? ((path, rel, identity, at) => readSaipenAuditLayer(path, rel, identity, at)),
    ...(runtime.now ? { now: runtime.now } : {}),
    ...(runtime.logger ? { logger: runtime.logger } : {}),
  });
}
