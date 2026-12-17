import { formatModelPickerValue } from "@zcode/shared";
import { resolveSessionsDbPath } from "../paths.js";
import type { IZaicodeAuditService } from "./zaicodeAudits.js";
import type { IZaicodeJobService } from "./zaicodeJobs.js";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import { readSaipenMissionSnapshot } from "./zaicodeSaipenMissionCard.js";
import { readWorkspaceVerificationReceipt } from "./zaicodeDirectorVerification.js";
import { readZaicodeReviewUsage } from "./zaicodeStatsSources.js";
import {
  ZaicodeAuditAutopilotService,
  type ZaicodeAuditAutopilotAuditPort,
  type ZaicodeAuditAutopilotDeps,
  type ZaicodeAuditAutopilotGrantAnswer,
} from "./zaicodeAuditAutopilotService.js";
import type { ZaicodeAuditAutopilotJobsPort } from "./zaicodeAuditAutopilotPorts.js";

/**
 * SAIPEN 0.x issues no standing repair grant, so without an injected reader
 * repair work waits for the operator: an audit finding is evidence, never
 * permission.
 */
async function noStandingGrant(): Promise<ZaicodeAuditAutopilotGrantAnswer> {
  return { granted: false, detail: "SAIPEN 0.x issues no standing repair grant" };
}

/**
 * SAIPEN 0.x takes a finished audit as an inbox handoff and reports no layer
 * lifecycle, so no executor is ever proven to own a published layer.
 */
const noLayerOwner: ZaicodeAuditAutopilotDeps["readLayer"] = async (_workspacePath, _layerRel, sourceIdentity, at) => ({
  phase: "unknown",
  sourceIdentity,
  detail: "SAIPEN 0.x reports no audit layer lifecycle, so no executor can own this audit",
  at,
});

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
  sourceIdentityOf: (workspacePath: string, signal?: AbortSignal, options?: { fresh?: boolean }) => Promise<string>,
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
    // T-629: Director-owned campaigns are autonomous by construction. They carry
    // their own wave policy so a manual/global A3 preference cannot strand the
    // campaign between CORE, SECOND and PERFORMANCE.
    generate: (project, options) =>
      audits.generate(project, undefined, {
        batchAutoWaves: true,
        ...(options?.modelPolicy ? { modelPolicy: options.modelPolicy } : {}),
        ...(options?.directorPrompt ? { directorPrompt: options.directorPrompt } : {}),
        ...(options?.strategyDirective ? { strategyDirective: options.strategyDirective } : {}),
      }),
    work: (campaignId) => audits.work(campaignId),
    getCampaign: (campaignId) => audits.getCampaign(campaignId),
    cancel: (campaignId) => audits.cancel(campaignId),
    // Same wave, same campaign, next attempt: the audit service resets only the
    // stuck wave to pending and re-enqueues it, so the earlier waves' validated
    // artifacts stay binding evidence.
    retry: (campaignId) => audits.retry(campaignId),
    fixWithSaipen: (campaignId) => audits.fixWithSaipen(campaignId),
    readReport: (campaignId, waveId) => audits.readReport(campaignId, waveId),
    readCombined: (campaignId) => audits.readCombined(campaignId),
    // SAIHANDOFF-14 §4/§5 (T-686): the DIRECT REVIEW lane. One bounded
    // read-only mirror job per focused verification, plus the durable record
    // and report readers the settle needs to judge it.
    dispatchDirectReview: (input) => audits.dispatchDirectReview(input),
    readDirectReviewReport: (reviewId) => audits.readDirectReviewReport(reviewId),
    readDirectReviewRecord: (reviewId) => audits.readDirectReviewRecord(reviewId),
    ...(audits.getArtifactPaths
      ? { getArtifactPaths: (campaignId: string) => audits.getArtifactPaths!(campaignId) }
      : {}),
    sourceIdentityOf,
    invalidateSourceIdentity: (workspacePath) => audits.invalidateSourceIdentity?.(workspacePath),
  };
}

/**
 * `Required` is the contract here: the port's optional members exist for partial
 * test ports, and a member this binding forgets is silently never called (T32
 * shipped with `dispatchForOwner` unbound, so no Director review ever started).
 */
export function jobsPortOf(jobs: IZaicodeJobService): Required<ZaicodeAuditAutopilotJobsPort> {
  return {
    async get(jobId: string) {
      const job = await jobs.get(jobId);
      if (!job) return null;
      const usage = job.auditMetadata?.waveId === "direct" && job.sessionId && job.startedAt && job.finishedAt
        ? readZaicodeReviewUsage(resolveSessionsDbPath(), job.sessionId, job.startedAt, job.finishedAt)
        : null;
      return { status: job.status, finishedAt: job.finishedAt, modelCalls: usage?.calls ?? null, filesRead: usage?.filesRead ?? null,
        modelIdentity: formatModelPickerValue(job.actualModelSelection) || null };
    },
    cancel: (jobId: string) => jobs.cancel(jobId),
    dispatchForOwner: (jobId: string) => jobs.dispatchForOwner(jobId),
  };
}

export interface ZaicodeAuditAutopilotRuntime {
  audits: IZaicodeAuditService;
  jobs: IZaicodeJobService;
  store: ZaicodeAuditAutopilotStore;
  sourceIdentityOf(workspacePath: string, signal?: AbortSignal, options?: { fresh?: boolean }): Promise<string>;
  /** The workspace's standing repair grant. Defaults to none (SAIPEN 0.x issues none). */
  readGrant?: (workspacePath: string) => Promise<ZaicodeAuditAutopilotGrantAnswer>;
  /** Read the SAIPEN mission, routing and autonomy state. Defaults to `saipen json` (SAIPEN 0.x). */
  readSaipenMission?: ZaicodeAuditAutopilotDeps["readSaipenMission"];
  /** Optional custom atomic per-resource lease manager. */
  resourceLeases?: ZaicodeAuditAutopilotDeps["resourceLeases"];
  /** Optional custom Director operational telemetry collector. */
  telemetry?: ZaicodeAuditAutopilotDeps["telemetry"];
  /** Read one published layer's lifecycle. Defaults to none (SAIPEN 0.x reports none). */
  readLayer?: ZaicodeAuditAutopilotDeps["readLayer"];
  /** Read a provenance-backed verification receipt for a project/source revision (D3). */
  readVerificationEvidence?: ZaicodeAuditAutopilotDeps["readVerificationEvidence"];
  /** Resolve that receipt into trusted facts; defaults to the trust resolver (D3). */
  resolveVerificationTrust?: ZaicodeAuditAutopilotDeps["resolveVerificationTrust"];
  /** T-612: host-owned executor session resolver; no session may be guessed. */
  resolveDirectorSession?: ZaicodeAuditAutopilotDeps["resolveDirectorSession"];
  /** T-619: canonical Host session-creation route for authorized CREATE_ELIGIBLE empty workspaces. */
  createDirectorExecutorSession?: ZaicodeAuditAutopilotDeps["createDirectorExecutorSession"];
  /** T-619: optional CommandInbox reader for lost-ACK retry reconciliation. */
  querySessionCommands?: ZaicodeAuditAutopilotDeps["querySessionCommands"];
  /** T-609: host binding for deferred Director session messages. */
  postDirectorSessionMessage?: ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"];
  /** T-619: read-only session event & message readers and Host-backed Director model chat route. */
  readSessionEvents?: ZaicodeAuditAutopilotDeps["readSessionEvents"];
  readSessionMessages?: ZaicodeAuditAutopilotDeps["readSessionMessages"];
  readExecutorHandback?: ZaicodeAuditAutopilotDeps["readExecutorHandback"];
  generateDirectorText?: ZaicodeAuditAutopilotDeps["generateDirectorText"];
  readDirectorPreferences?: ZaicodeAuditAutopilotDeps["readDirectorPreferences"];
  readDirectorExecutorActivity?: ZaicodeAuditAutopilotDeps["readDirectorExecutorActivity"];
  readDirectorOneshotBoundary?: ZaicodeAuditAutopilotDeps["readDirectorOneshotBoundary"];
  /** SAIHANDOFF XXVI §2: optional live resource-derived capacity for ADAPTIVE. */
  readAdaptiveCapacity?: ZaicodeAuditAutopilotDeps["readAdaptiveCapacity"];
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
    readGrant: runtime.readGrant ?? noStandingGrant,
    readSaipenMission:
      runtime.readSaipenMission ??
      ((workspacePath, options) => readSaipenMissionSnapshot(workspacePath, options)),
    ...(runtime.resourceLeases ? { resourceLeases: runtime.resourceLeases } : {}),
    ...(runtime.telemetry ? { telemetry: runtime.telemetry } : {}),
    readLayer: runtime.readLayer ?? noLayerOwner,
    readVerificationEvidence:
      runtime.readVerificationEvidence ??
      ((workspacePath, sourceIdentity) => readWorkspaceVerificationReceipt(workspacePath, sourceIdentity)),
    ...(runtime.resolveVerificationTrust
      ? { resolveVerificationTrust: runtime.resolveVerificationTrust }
      : {}),
    ...(runtime.resolveDirectorSession
      ? { resolveDirectorSession: runtime.resolveDirectorSession }
      : {}),
    ...(runtime.createDirectorExecutorSession
      ? { createDirectorExecutorSession: runtime.createDirectorExecutorSession }
      : {}),
    ...(runtime.querySessionCommands
      ? { querySessionCommands: runtime.querySessionCommands }
      : {}),
    ...(runtime.postDirectorSessionMessage
      ? { postDirectorSessionMessage: runtime.postDirectorSessionMessage }
      : {}),
    ...(runtime.readSessionEvents ? { readSessionEvents: runtime.readSessionEvents } : {}),
    ...(runtime.readSessionMessages ? { readSessionMessages: runtime.readSessionMessages } : {}),
    ...(runtime.readExecutorHandback ? { readExecutorHandback: runtime.readExecutorHandback } : {}),
    ...(runtime.generateDirectorText ? { generateDirectorText: runtime.generateDirectorText } : {}),
    ...(runtime.readDirectorPreferences ? { readDirectorPreferences: runtime.readDirectorPreferences } : {}),
    ...(runtime.readDirectorExecutorActivity ? { readDirectorExecutorActivity: runtime.readDirectorExecutorActivity } : {}),
    ...(runtime.readDirectorOneshotBoundary ? { readDirectorOneshotBoundary: runtime.readDirectorOneshotBoundary } : {}),
    ...(runtime.readAdaptiveCapacity ? { readAdaptiveCapacity: runtime.readAdaptiveCapacity } : {}),
    listAuditCampaigns: () => runtime.audits.getState().then((state) => state.campaigns),
    ...(runtime.now ? { now: runtime.now } : {}),
    ...(runtime.logger ? { logger: runtime.logger } : {}),
  });
}
