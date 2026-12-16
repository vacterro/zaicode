/* oxlint-disable eslint(max-lines) -- A3 活动、wave 队列和 Auto 恢复共用持久化锁与原子写入边界；拆开会增加重复调度风险。 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ZAICODE_AUDIT_PROFILE,
  ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT,
  ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT,
  ZAICODE_AUDIT_DELIVERY_MAX_BYTES,
  ZAICODE_AUDIT_DELIVERY_PRODUCER,
  ZAICODE_AUDIT_DELIVERY_VERSION,
  buildZaicodeAuditDeliveryBody,
  buildZaicodeQuick3WavePrompt,
  classifyZaicodeAuditDeliveryFailure,
  countZaicodeOpenBoardTickets,
  createZaicodeAuditBatchId,
  formatZaicodeModelLabel,
  formatModelPickerValue,
  normalizeZaicodeAutoProjects,
  normalizeZaicodeReviewerEnabledMode,
  normalizeZaicodeReviewerMode,
  parseZaicodeAuditEnqueueAnswer,
  parseModelPickerValue,
  renderZaicodeAuditEnvelope,
  resolveZaicodeAutoPolicy,
  resolveZaicodeReviewerPolicy,
  shouldStartZaicodeAuditCampaign,
  synthesizeZaicodeAuditCombined,
  zaicodeAuditCampaignIsActive,
  zaicodeAuditCombinedFileName,
  zaicodeAuditDeliveryIsCommitted,
  zaicodeAuditDeliveryIsRetryable,
  zaicodeAuditDeliveryItemId,
  zaicodeAuditDeliveryOperationId,
  zaicodeAuditDeliveryRetryDelayMs,
  zaicodeAuditEnqueueFailure,
  zaicodeAuditIdempotencyKey,
  zaicodeAuditProfileManifestHash,
  zaicodeAuditQuick3Wave,
  zaicodeAuditRemediationOwner,
  zaicodeAuditWaveFileName,
  validateZaicodeAuditArtifact,
  ZAICODE_AUDIT_ROLE_CONTRACT,
  ZAICODE_DIRECT_REVIEW_REPORT_SUFFIX,
  type ModelSelection,
  type ZaicodeAuditBatch,
  type ZaicodeAuditDeliveryFailureClass,
  type ZaicodeAuditEnqueueAnswer,
  type ZaicodeAuditPostAuditPolicy,
  type ZaicodeAuditBatchAdmissionResult,
  type ZaicodeAuditBatchModelPolicy,
  type ZaicodeAuditBatchProjectAdmission,
  type ZaicodeAuditCampaign,
  type ZaicodeAuditCampaignWaveState,
  type ZaicodeAuditWorker,
  type ZaicodeAuditorView,
  type ZaicodeAuditsReport,
  type ZaicodeAutoPolicy,
  type ZaicodeAutoProjects,
  type ZaicodeReviewerEnabledMode,
  type ZaicodeReviewerMode,
  type ZaicodeReviewerPolicy,
  type ZaicodeJob,
} from "@zcode/shared";
import { collectWorkspaceSourceIdentity } from "@zcode/shared/node";
import { getAppConfigDir } from "../paths.js";
import type { IZaicodeAgentService } from "./zaicodeAgents.js";
import type { IZaicodeAuditService } from "./zaicodeAudits.js";
import type { IZaicodeJobService } from "./zaicodeJobs.js";
import { preserveRejectedAuditReport } from "./zaicodeAuditRejectedReports.js";
import { SourceObservationCache } from "./sourceObservationCache.js";
import {
  resolveSaipenHome,
  resolveSaipenLauncher,
  runLauncherDefault,
} from "./zaicodeSaipenOwnership.js";
import { projectHasSaipen, projectHasSaipen0 } from "./zaicodeSaipenSwitch.js";
import { deliverSaipen0HandoffPreferringSaipen } from "./zaicodeSaipen0Inbox.js";

/**
 * ZAICODE A3 audit service (T-66, SRC-049; Wave 5 = the Quick3 contract).
 * AUDAPACK's campaign machine on ZAICODE's own durable queue, not a prompt
 * pasted into chat: a campaign is three waves, each an ordinary queue job
 * (lease, retry, parallelism come with the queue), whose output is judged by
 * the Quick3 report gate and whose combined handoff is synthesized only after
 * all three artifacts are durable and hash-verified.
 *
 * Three rules the whole class exists to keep:
 *
 * 1. A wave advances on a VALIDATED artifact, never on a finished job. The
 *    gate never repairs: a report without its terminal line is rejected with a
 *    reason, not fixed, because a marker this service injected would make the
 *    gate agree with a report the model never wrote.
 * 2. A wave is dispatched exactly once per attempt, and a crash never produces
 *    a second Core. The dispatch intent is persisted BEFORE the queue write,
 *    and the job title is derived from (campaign, wave, attempt), so recovery
 *    adopts the job that exists instead of sending another.
 * 3. A failure retries the SAME wave. The wave index is never advanced by a
 *    failure -- progress is the count of saved, hash-verified artifacts.
 */


/**
 * A publication writes a whole audit through one launcher call, so it gets
 * more room than a status query. Still bounded: a wedged interpreter must not
 * hold the campaign's writer lock for the rest of the session.
 */
const SAIPEN_DELIVERY_TIMEOUT_MS = 60_000;

interface ZaicodeAuditServiceDeps {
  jobService: IZaicodeJobService;
  agentService: IZaicodeAgentService;
  /**
   * T-398: the wave's own last sign of life. The queue's `heartbeat_at` is the
   * host lease (one timer renews every running row of a host), so the supervisor
   * must read the session projection instead. Optional: a host that cannot
   * supply it reports `unknown`, never a borrowed zero.
   */
  sessionActivityAt?: (target: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
  }) => number | null;
  /**
   * T-619: optional read-only session live signal reader so `live` carries
   * provider-level inference and active tool evidence rather than only job status.
   */
  sessionLiveSignals?: (target: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
  }) => Promise<{
    providerRequestInFlight: boolean;
    providerSignal?: import("@zcode/shared").ZaicodeDirectorProviderSignal;
    activeToolName: string | null;
    activeToolCallId: string | null;
    modelOutputPreview: string | null;
    lastEventAt: number | null;
  } | null>;
  /** Test/host hook: where campaign state and reports live. */
  rootDir?: () => string;
  directReviewAdmission?: (input: { autopilotId: string; workspaceKey: string; reviewId: string }) => boolean;
  /** Test hook for the SAIPEN board reader. */
  readBoard?: (workspacePath: string) => string | null;
  /**
   * T-430: publish one completed combined artifact to the project's canonical
   * SAIPEN audit inbox. Injected so a test can answer without a launcher, and
   * so the host decides whether delivery is possible at all; the production
   * default spawns the real launcher.
   */
  deliverAudit?: (
    request: ZaicodeAuditDeliveryRequest,
  ) => Promise<ZaicodeAuditEnqueueAnswer>;
  logger?: { warn(message: string, error?: unknown): void; info?(message: string): void };
}

/** Everything the producer hands to one publication attempt. */
interface ZaicodeAuditDeliveryRequest {
  workspacePath: string;
  /** The exact bytes, for a hook that answers without reading the file. */
  body: string;
  /**
   * The same bytes on disk. SAIPEN reads `--file` and never links to it, so the
   * staged copy may live in this application's profile directory; what it must
   * NOT be is the only copy of the report, which is why the combined artifact is
   * written first and this staging file is derived from it.
   *
   * A file rather than `--text`: Windows caps a command line at 32767
   * characters, so the text transport silently cannot carry a real audit.
   */
  bodyPath: string;
  producerOperationId: string;
  producerItemId: string;
}

interface SmartProject {
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
  disabled?: boolean;
  runningSessions?: number;
  /** SAIPEN's read model explicitly reports every ticket closed. */
  noWorkConfirmed?: boolean;
}

interface SmartSettings {
  smartMode: boolean;
  autoProjects: ZaicodeAutoProjects;
  autoAudits: boolean;
  /** T-737: explicit global Reviewer mode; null keeps the legacy autoAudits rung. */
  reviewerMode: ZaicodeReviewerMode | null;
  reviewerLastEnabledMode: ZaicodeReviewerEnabledMode | null;
  /** T-628: automatic SubSAIPEN collect; OFF unless the operator turns it on. */
  autoCollect: boolean;
  maxCycles: number;
  runId: string | null;
  /**
   * SRC-151:R008: the global "generate the next wave by itself" switch. Absent
   * means ON, so every campaign that exists today keeps advancing exactly as
   * before and only an operator who turns it off sees a different behaviour.
   */
  autoWaves: boolean;
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export class ZaicodeAuditService implements IZaicodeAuditService {
  private readonly writeLocks = new Map<string, Promise<void>>();
  private readonly batchAdmissionLocks = new Map<string, Promise<unknown>>();
  private smartProjects: SmartProject[] = [];
  private auditAgentId: string | null = null;

  /** Completed source-identity scans per workspace, and how many were partial. */
  private readonly sourceScanCounts = new Map<string, { scans: number; partial: number }>();
  // T-723 §4/§5: an unchanged authoritative workspace is re-observed after a
  // bounded age, not on every heartbeat. A partial observation is probed
  // against its own limitation paths and rescans the moment one changes.
  private readonly sourceObservations = new SourceObservationCache(async (workspacePath, signal, fresh) => {
    const started = performance.now();
    const work = { filesEnumerated: 0, statOperations: 0, bytesHashed: 0, bytesReused: 0 };
    const identity = await collectWorkspaceSourceIdentity(workspacePath, { signal, fresh, withDirty: false, work });
    const counts = this.sourceScanCounts.get(workspacePath) ?? { scans: 0, partial: 0 };
    counts.scans += 1;
    if (!identity.authoritative) counts.partial += 1;
    this.sourceScanCounts.delete(workspacePath);
    this.sourceScanCounts.set(workspacePath, counts);
    if (this.sourceScanCounts.size > 128) {
      const oldest = this.sourceScanCounts.keys().next().value;
      if (oldest !== undefined) this.sourceScanCounts.delete(oldest);
    }
    if (!identity.authoritative && (counts.partial & (counts.partial - 1)) === 0) {
      this.deps.logger?.warn("ZAICODE audit source identity is partial", {
        workspacePath, limitations: identity.limitations.slice(0, 32),
        fresh, durationMs: Math.round(performance.now() - started), ...work,
        scans: counts.scans, partialScans: counts.partial,
      });
    }
    if (!identity.identity) {
      return { identity: "unknown", authoritative: false, limitations: identity.limitations };
    }
    return {
      identity: identity.authoritative ? identity.identity : `partial:${identity.identity}`,
      authoritative: identity.authoritative,
      limitations: identity.limitations,
    };
  });
  private remediationAgentId: string | null = null;
  private smartSweepRunning = false;
  private readonly reviewerDisabledListeners = new Set<
    (workspaceKey: string | null) => Promise<void> | void
  >();
  private reviewerPolicyListener: (() => void) | null = null;
  private auditLoopDispatchFilter: ((job: ZaicodeJob) => Promise<boolean> | boolean) | null = null;

  constructor(private readonly deps: ZaicodeAuditServiceDeps) {
    this.deps.jobService.setDispatchFilter?.((job) => this.canDispatchJob(job));
    this.deps.jobService.setBatchCapacityResolver?.((batchId) => {
      const batch = this.findBatchDirect(batchId);
      return batch?.workerCapacity ?? null;
    });
  }

  /**
   * T-813: told after each write that can change a REV decision, in either
   * direction, so running agents learn it without waiting for their next start.
   */
  setReviewerPolicyListener(listener: () => void): void {
    this.reviewerPolicyListener = listener;
  }

  /** Writes settings that carry the REV decision, then announces them. */
  private writeReviewerSettings(settings: SmartSettings): void {
    ZaicodeAuditService.writeJsonAtomic(this.settingsPath(), settings);
    this.reviewerPolicyListener?.();
  }

  /**
   * T-752: allow sibling Host services (such as ZaicodeAuditLoopService) to stop
   * active automatic Reviewer runs whenever project or global policy flips to OFF.
   */
  setReviewerDisabledListener(
    listener: (workspaceKey: string | null) => Promise<void> | void,
  ): () => void {
    this.reviewerDisabledListeners.add(listener);
    return () => {
      this.reviewerDisabledListeners.delete(listener);
    };
  }

  /**
   * T-752: extend the single authoritative Host job-dispatch filter so automatic
   * AuditLoop jobs are also refused at dispatch when REV is OFF.
   */
  setAuditLoopDispatchFilter(
    filter: ((job: ZaicodeJob) => Promise<boolean> | boolean) | null,
  ): void {
    this.auditLoopDispatchFilter = filter;
  }

  private root(): string {
    return this.deps.rootDir?.() ?? join(getAppConfigDir(), "zaicode-audits");
  }

  private campaignDir(campaignId: string): string {
    return join(this.root(), campaignId);
  }

  private campaignFile(campaignId: string): string {
    return join(this.campaignDir(campaignId), "campaign.json");
  }

  private batchesDir(): string {
    return join(this.root(), "batches");
  }

  private batchFile(batchId: string): string {
    return join(this.batchesDir(), `${batchId}.json`);
  }

  private settingsPath(): string {
    return join(this.root(), "settings.json");
  }

  private static safeName(name: string): string {
    return name.replace(/[^\w.-]+/g, "_").slice(0, 48) || "project";
  }

  /** Wave artifact names come from the profile, not from a hand-built string. */
  private static waveFileNameFor(projectName: string, waveId: string): string {
    return zaicodeAuditWaveFileName(ZaicodeAuditService.safeName(projectName), waveId);
  }

  private static waveFileName(campaign: ZaicodeAuditCampaign, waveId: string): string {
    return ZaicodeAuditService.waveFileNameFor(campaign.projectName, waveId);
  }

  private static combinedFileName(campaign: ZaicodeAuditCampaign): string {
    return zaicodeAuditCombinedFileName(ZaicodeAuditService.safeName(campaign.projectName));
  }

  private static writeJsonAtomic(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  }

  /** The combined handoff is durable evidence, so it is written atomically too. */
  private static writeTextAtomic(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, path);
  }

  private static readJson<T>(path: string): T | null {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      return null;
    }
  }

  /** One writer per campaign; reconcile is called from the poller and IPC alike. */
  private withCampaign<T>(campaignId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.writeLocks.get(campaignId) ?? Promise.resolve();
    const next = previous.then(run, run);
    this.writeLocks.set(
      campaignId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  private withBatchAdmission<T>(requestId: string, run: () => Promise<T>): Promise<T> {
    const previous = (this.batchAdmissionLocks.get(requestId) ?? Promise.resolve()) as Promise<unknown>;
    let cleanupPromise: Promise<unknown>;
    const next = previous.then(run, run);
    cleanupPromise = next
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.batchAdmissionLocks.get(requestId) === cleanupPromise) {
          this.batchAdmissionLocks.delete(requestId);
        }
      });
    this.batchAdmissionLocks.set(requestId, cleanupPromise);
    return next;
  }

  /**
   * Newest first. Every active campaign always reconciles; finished ones are
   * capped to the newest HISTORY_CAP so the list (and the renderer mirror)
   * cannot grow without bound — old campaign dirs and reports stay on disk.
   */
  private static readonly HISTORY_CAP = 30;

  private loadCampaigns(includeAll = false): ZaicodeAuditCampaign[] {
    const root = this.root();
    if (!existsSync(root)) return [];
    const campaigns: ZaicodeAuditCampaign[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const campaign = ZaicodeAuditService.readJson<ZaicodeAuditCampaign>(join(root, entry.name, "campaign.json"));
      // v1 (the pre-Quick3 record) still loads so its history stays readable;
      // the service never writes one back.
      if (campaign && (campaign.schemaVersion === 1 || campaign.schemaVersion === 2) && (includeAll || !campaign.archivedAt)) campaigns.push(campaign);
    }
    campaigns.sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
    const active = campaigns.filter(zaicodeAuditCampaignIsActive);
    const finished = campaigns.filter((campaign) => !zaicodeAuditCampaignIsActive(campaign)).slice(0, includeAll ? undefined : ZaicodeAuditService.HISTORY_CAP);
    return [...active, ...finished].sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
  }

  /**
   * Authoritative campaign lookup by ID: reads the exact durable campaign file
   * directly without applying UI history caps or directory scans.
   */
  private findCampaign(campaignId: string): ZaicodeAuditCampaign | null {
    const file = this.campaignFile(campaignId);
    if (!existsSync(file)) return null;
    const campaign = ZaicodeAuditService.readJson<ZaicodeAuditCampaign>(file);
    if (campaign && (campaign.schemaVersion === 1 || campaign.schemaVersion === 2)) {
      return campaign;
    }
    return null;
  }

  private findBatchDirect(batchId: string): ZaicodeAuditBatch | null {
    const file = this.batchFile(batchId);
    if (!existsSync(file)) return null;
    const batch = ZaicodeAuditService.readJson<ZaicodeAuditBatch>(file);
    if (batch && batch.schemaVersion === 1) return batch;
    return null;
  }

  private async canDispatchJob(job: ZaicodeJob): Promise<boolean> {
    if (job.title.startsWith("AuditLoop ") && this.auditLoopDispatchFilter) {
      return await this.auditLoopDispatchFilter(job);
    }
    const meta = job.auditMetadata ?? (() => {
      const match = /\[([a-zA-Z0-9_-]+)#\d+\]/.exec(job.title);
      return match?.[1] ? { campaignId: match[1], waveId: "core", attempt: 0, batchId: undefined } : null;
    })();
    if (!meta || !meta.campaignId) return true;
    const campaignId = meta.campaignId;
    if (meta.waveId === "direct" || campaignId.startsWith("direct-")) {
      // SAIHANDOFF-14 §4/§5 (T-686): the DIRECT REVIEW lane has no A3 campaign
      // on disk; the durable direct-review record is its dispatch owner.
      // Refuse only when the record is missing or names a different job --
      // a stale replay of a superseded review must not run.
      const record = await this.readDirectReviewRecord(campaignId);
      if (!record || (record.jobId !== job.id &&
          (record.jobId !== null || record.workspaceKey !== job.workspaceKey || record.agentId !== job.agentId))) {
        this.deps.logger?.warn(
          `ZAICODE audits: direct review job ${job.id} refused dispatch (record ${campaignId} missing or stale).`,
        );
        return false;
      }
      if (this.deps.directReviewAdmission?.({ autopilotId: record.autopilotId, workspaceKey: job.workspaceKey, reviewId: campaignId }) === false) return false;
      return Boolean(record.sourceIdentity && record.sourceIdentity !== "unknown" &&
        !record.sourceIdentity.startsWith("partial:") &&
        record.sourceIdentity === await this.sourceIdentityOf(job.workspacePath, undefined, { fresh: true }));
    }
    const campaign = this.findCampaign(campaignId);
    if (!campaign) {
      this.deps.logger?.warn(
        `ZAICODE audits: audit job ${job.id} refused dispatch. Campaign ${campaignId} missing from disk.`,
      );
      return false;
    }

    if (
      campaign.smartRunId &&
      resolveZaicodeReviewerPolicy(this.readSmartSettings(), campaign.workspaceKey).mode === "off"
    ) {
      this.deps.logger?.info?.(
        `ZAICODE audits: automatic Reviewer job ${job.id} refused dispatch because REV is OFF for ${campaign.projectName}.`,
      );
      return false;
    }

    if (job.workspaceKey && campaign.workspaceKey !== job.workspaceKey) {
      this.deps.logger?.warn(
        `ZAICODE audits: job ${job.id} workspaceKey mismatch: job=${job.workspaceKey}, campaign=${campaign.workspaceKey}.`,
      );
      return false;
    }
    if (job.workspacePath && campaign.workspacePath !== job.workspacePath) {
      this.deps.logger?.warn(
        `ZAICODE audits: job ${job.id} workspacePath mismatch: job=${job.workspacePath}, campaign=${campaign.workspacePath}.`,
      );
      return false;
    }

    if (meta.waveId) {
      const waveState = campaign.waves.find((w) => w.waveId === meta.waveId);
      if (!waveState) {
        this.deps.logger?.warn(
          `ZAICODE audits: job ${job.id} refers to non-existent wave ${meta.waveId} in campaign ${campaignId}.`,
        );
        return false;
      }
      if (
        meta.attempt !== undefined &&
        waveState.attempt !== undefined &&
        meta.attempt !== waveState.attempt &&
        !(meta.attempt === 0 && waveState.attempt === 1)
      ) {
        this.deps.logger?.warn(
          `ZAICODE audits: job ${job.id} attempt ${meta.attempt} is stale (campaign current attempt: ${waveState.attempt}).`,
        );
        return false;
      }
    }

    const declaredBatchId = ("batchId" in meta ? meta.batchId : undefined) ?? campaign.batchId;

    if (!declaredBatchId) {
      // Standalone audit
      if (campaign.status === "cancelled" || campaign.status === "complete") {
        return false;
      }
      return true;
    }

    // Batch-owned audit job: verify durable owner lineage and batch lifecycle
    if (campaign.batchId !== declaredBatchId) {
      this.deps.logger?.warn(
        `ZAICODE audits: orphan batch-owned job ${job.id} refused dispatch. Campaign ${campaignId} mismatched with batch ${declaredBatchId}.`,
      );
      return false;
    }

    const batch = this.findBatchDirect(declaredBatchId);
    if (!batch) {
      this.deps.logger?.warn(
        `ZAICODE audits: orphan batch-owned job ${job.id} refused dispatch. Parent batch ${declaredBatchId} missing from disk.`,
      );
      return false;
    }

    const campaignRegistered = batch.campaignIds.includes(campaignId);
    const projectAdmission = batch.projects.find((p) => p.workspaceKey === campaign.workspaceKey);
    if (!projectAdmission) {
      this.deps.logger?.warn(
        `ZAICODE audits: unlinked batch-owned job ${job.id} refused dispatch. Workspace ${campaign.workspaceKey} not found in batch ${declaredBatchId} projects.`,
      );
      return false;
    }

    if (projectAdmission.workspacePath && campaign.workspacePath !== projectAdmission.workspacePath) {
      this.deps.logger?.warn(
        `ZAICODE audits: batch-owned job ${job.id} path disagreement: campaign=${campaign.workspacePath}, batchAdmission=${projectAdmission.workspacePath}.`,
      );
      return false;
    }

    if (projectAdmission.campaignId && projectAdmission.campaignId !== campaignId) {
      this.deps.logger?.warn(
        `ZAICODE audits: batch-owned job ${job.id} campaign mismatch for workspace ${campaign.workspaceKey}: campaign=${campaignId}, admission=${projectAdmission.campaignId}.`,
      );
      return false;
    }

    if (!campaignRegistered) {
      this.deps.logger?.warn(
        `ZAICODE audits: uncommitted batch-owned job ${job.id} refused dispatch. Campaign ${campaignId} not settled into batch.campaignIds.`,
      );
      return false;
    }

    if (batch.status !== "running" && batch.status !== "admitting") {
      return false;
    }

    if (campaign.status === "cancelled" || campaign.status === "complete" || campaign.status === "blocked") {
      return false;
    }

    if (batch.workerCapacity) {
      const workers = await this.getActiveWorkers();
      const runningInThisBatch = workers.filter((w) => w.batchId === batch.batchId).length;
      if (runningInThisBatch >= batch.workerCapacity) {
        return false;
      }
    }
    return true;
  }

  private saveCampaign(campaign: ZaicodeAuditCampaign): void {
    campaign.updatedAt = new Date().toISOString();
    ZaicodeAuditService.writeJsonAtomic(this.campaignFile(campaign.campaignId), campaign);
  }

  private readSmartSettings(): SmartSettings {
    const raw = ZaicodeAuditService.readJson<Partial<SmartSettings>>(this.settingsPath());
    const maxCycles = Number.isInteger(raw?.maxCycles) ? Math.max(1, Math.min(10, raw!.maxCycles!)) : 10;
    return {
      smartMode: raw?.smartMode === true,
      autoProjects: normalizeZaicodeAutoProjects(raw?.autoProjects),
      autoAudits: raw?.autoAudits !== false,
      reviewerMode: normalizeZaicodeReviewerMode(raw?.reviewerMode) ?? null,
      reviewerLastEnabledMode: normalizeZaicodeReviewerEnabledMode(raw?.reviewerLastEnabledMode) ?? null,
      // T-628: an older settings file has no such field and means OFF.
      autoCollect: (raw as { autoCollect?: unknown } | null)?.autoCollect === true,
      maxCycles,
      runId: typeof raw?.runId === "string" && raw.runId ? raw.runId : null,
      autoWaves: (raw as { autoWaves?: unknown } | null)?.autoWaves !== false,
    };
  }

  private countOpenBoardTickets(workspacePath: string): number | null {
    const board = this.deps.readBoard
      ? this.deps.readBoard(workspacePath)
      : (() => {
          const path = join(workspacePath, ".saipen", "BOARD.md");
          return projectHasSaipen(workspacePath) && existsSync(path) ? readFileSync(path, "utf8") : null;
        })();
    return board === null ? null : countZaicodeOpenBoardTickets(board);
  }

  private async runningJobCount(): Promise<number> {
    try {
      const result = await this.deps.jobService.list({ status: "running" });
      return result.jobs.length;
    } catch (error) {
      this.deps.logger?.warn("ZAICODE audits: running-count read failed", error);
      return Number.MAX_SAFE_INTEGER;
    }
  }

  /**
   * What is being audited, frozen for the whole campaign: HEAD plus a digest
   * of the dirty state. A project that is not a repository says so rather than
   * inventing an identity, and a later Fix job records the drift against this.
   *
   * Public so the autopilot parent compares revisions with exactly this notion
   * instead of growing a second, subtly different one.
   */
  async sourceIdentityOf(
    workspacePath: string,
    signal?: AbortSignal,
    options: { fresh?: boolean } = {},
  ): Promise<string> {
    // T-659: content identity, not `git status`. The same dirty file list prints
    // the same status line for every content, so the old `git:<head>:<status>`
    // value could not invalidate stale audit evidence. The shared helper hashes
    // the actual source bytes (nested repositories included); a partial scan is
    // reported as `partial:` and can never satisfy a goal-scoped audit binding.
    // SAIHANDOFF-14 §4: `fresh` is the consequential-verification path and
    // bypasses both this cache and the per-file digest cache.
    try {
      const observation = await this.sourceObservations.observe(workspacePath, { signal, fresh: options.fresh });
      return observation.identity;
    } catch {
      signal?.throwIfAborted();
      return "unknown";
    }
  }

  /** A known source mutation: the next observation may not reuse this one. */
  invalidateSourceIdentity(workspacePath?: string): void {
    this.sourceObservations.invalidate(workspacePath);
  }

  /** Resolve (once) the agent that runs audit waves: an existing auditor, or one from the template. */
  private async ensureAuditAgent(): Promise<string | null> {
    if (this.auditAgentId) return this.auditAgentId;
    try {
      const { agents } = await this.deps.agentService.list();
      const existing = agents.find((agent) => agent.role === "auditor");
      if (existing) {
        this.auditAgentId = existing.id;
        return existing.id;
      }
      const created = await this.deps.agentService.createFromTemplate("zaicode-template:auditor");
      this.auditAgentId = created.id;
      return created.id;
    } catch (error) {
      this.deps.logger?.warn("ZAICODE audits: could not resolve an auditor agent", error);
      return null;
    }
  }

  private async resolveAuditAgentForModel(
    requestedModel?: string | null,
    policy?: ZaicodeAuditBatchModelPolicy | null,
    requireExactSelection = false,
  ): Promise<{ ok: true; agentId: string; effectiveModel: string } | { ok: false; reason: string }> {
    const defaultAgentId = requireExactSelection ? null : await this.ensureAuditAgent();
    if (!requestedModel) {
      if (!defaultAgentId) return { ok: false, reason: "No default auditor agent available" };
      return { ok: true, agentId: defaultAgentId, effectiveModel: "default" };
    }

    try {
      if (requestedModel.startsWith("unavailable") || requestedModel.includes(":unavailable")) {
        throw new Error(`Model ${requestedModel} is unavailable`);
      }
      const { agents } = await this.deps.agentService.list();
      const existing = agents.find(
        (agent) =>
          agent.role === "auditor" &&
          (requireExactSelection ? formatModelPickerValue(agent.modelSelection) === requestedModel :
            agent.modelRef === requestedModel ||
            formatZaicodeModelLabel(agent.modelSelection, agent) === requestedModel ||
            agent.modelSelection?.modelId === requestedModel),
      );
      if (existing) {
        return { ok: true, agentId: existing.id, effectiveModel: requestedModel };
      }

      let providerRef: string | undefined;
      let modelRef: string = requestedModel;
      let modelSelection: ModelSelection | undefined;
      try {
        if (requestedModel.includes("/")) {
          modelSelection = parseModelPickerValue(requestedModel);
          providerRef = modelSelection.providerId;
          modelRef = modelSelection.modelId;
        }
      } catch {
        // Not a slash-delimited picker string; use bare modelRef
      }
      if (requireExactSelection && !modelSelection) throw new Error("Missing qualified Director model selection");

      const created = await this.deps.agentService.createFromTemplate(
        "zaicode-template:auditor",
        `Auditor (${requestedModel})`,
      );
      await this.deps.agentService.update(created.id, {
        modelRef,
        providerRef,
        modelSelection,
      });
      return { ok: true, agentId: created.id, effectiveModel: requestedModel };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.deps.logger?.warn(`ZAICODE audits: could not configure auditor for ${requestedModel}: ${reason}`);
      if (policy?.allowFallback) {
        const fallbackTarget = policy.fallbackModel ?? "default";
        if (policy.fallbackModel && policy.fallbackModel !== requestedModel) {
          const fallbackRes = await this.resolveAuditAgentForModel(policy.fallbackModel, { allowFallback: false });
          if (fallbackRes.ok) {
            return { ok: true, agentId: fallbackRes.agentId, effectiveModel: fallbackRes.effectiveModel };
          }
        }
        if (defaultAgentId) {
          return { ok: true, agentId: defaultAgentId, effectiveModel: fallbackTarget };
        }
      }
      return {
        ok: false,
        reason: `Model ${requestedModel} configuration failed: ${reason}`,
      };
    }
  }

  private async ensureAuditAgentForModel(requestedModel?: string | null): Promise<string | null> {
    const res = await this.resolveAuditAgentForModel(requestedModel, { allowFallback: true });
    return res.ok ? res.agentId : null;
  }

  private async ensureRemediationAgent(): Promise<string | null> {
    if (this.remediationAgentId) return this.remediationAgentId;
    try {
      const { agents } = await this.deps.agentService.list();
      const existing = agents.find((agent) => agent.role === "implementer");
      const agent = existing ?? await this.deps.agentService.createFromTemplate("zaicode-template:implementer");
      this.remediationAgentId = agent.id;
      return agent.id;
    } catch (error) {
      this.deps.logger?.warn("ZAICODE audits: could not resolve an implementer agent", error);
      return null;
    }
  }

  /**
   * Put one wave on the queue, exactly once for this attempt.
   *
   * The intent is persisted BEFORE the queue write. A crash in between leaves
   * a wave marked running with no job id; recovery re-enters here with the SAME
   * attempt, and the derived title finds the job that may or may not exist —
   * adopting it if it does, creating it if it does not. Either way exactly one
   * Core goes out.
   */
  /**
   * T-244 / SRC-160:R004: a rejected cancel is the queue saying the runtime stop really
   * failed — it keeps the worker's handle and writes `cancel_stop_failed` on the row, and
   * `ZaicodeJobService.retry` refuses that row for exactly that reason. Treating such a
   * refusal as "stopped" would move the campaign on (or launch the next wave) over a live
   * worker, so the wave keeps its job id and records why nothing happened; the caller
   * stays where it is.
   */
  private async stopWaveJob(jobId: string, state: ZaicodeAuditCampaign["waves"][number]): Promise<boolean> {
    try {
      await this.deps.jobService.cancel(jobId);
      return true;
    } catch (error) {
      state.rejectReason = `the running task could not be stopped: ${error instanceof Error ? error.message : String(error)}`;
      return false;
    }
  }

  private async enqueueWave(campaign: ZaicodeAuditCampaign, waveIndex: number): Promise<void> {
    const state = campaign.waves[waveIndex];
    const wave = state ? zaicodeAuditQuick3Wave(state.waveId) : null;
    if (!state || !wave) return;

    if (
      campaign.smartRunId &&
      resolveZaicodeReviewerPolicy(this.readSmartSettings(), campaign.workspaceKey).mode === "off"
    ) {
      if (state.jobId && !(await this.stopWaveJob(state.jobId, state))) {
        this.saveCampaign(campaign);
        return;
      }
      state.rejectReason = "independent Reviewer is OFF";
      campaign.status = "cancelled";
      this.saveCampaign(campaign);
      return;
    }

    if (campaign.batchId) {
      const batch = this.findBatchDirect(campaign.batchId);
      if (batch && batch.status === "paused") {
        campaign.status = "planned";
        campaign.autoAdvanceHeld = true;
        this.saveCampaign(campaign);
        return;
      }
    }

    const waveId = wave.id as "core" | "second" | "performance";
    const requestedModel =
      campaign.modelPolicy?.waveModels?.[waveId] ??
      campaign.modelPolicy?.defaultModel ??
      null;
    const modelResolution = await this.resolveAuditAgentForModel(requestedModel, campaign.modelPolicy);
    if (!modelResolution.ok) {
      state.status = "blocked";
      state.rejectReason = modelResolution.reason;
      campaign.status = "blocked";
      this.saveCampaign(campaign);
      return;
    }
    const { agentId, effectiveModel } = modelResolution;

    // A wave already marked running is a recovery of the same dispatch, not a
    // new one. Only a genuinely new attempt increments.
    const recovering = state.status === "running" && (state.attempt ?? 0) > 0;
    const attempt = recovering ? state.attempt! : (state.attempt ?? 0) + 1;

    const dir = this.campaignDir(campaign.campaignId);
    const reportFile = state.reportFile ?? ZaicodeAuditService.waveFileName(campaign, wave.id);
    const now = new Date().toISOString();

    state.attempt = attempt;
    state.reportFile = reportFile;
    state.idempotencyKey = zaicodeAuditIdempotencyKey(campaign.runId ?? campaign.campaignId, wave.id);
    state.status = "running";
    state.startedAt ??= now;
    state.rejectReason = null;
    campaign.currentWaveIndex = waveIndex;
    campaign.status = "running";
    campaign.startedAt ??= now;
    if (requestedModel) {
      campaign.modelIdentity = requestedModel;
    }
    campaign.effectiveModelIdentity = effectiveModel;
    this.saveCampaign(campaign);

    const predecessor =
      waveIndex > 0 ? campaign.waves[waveIndex - 1] ?? null : null;
    const prompt = buildZaicodeQuick3WavePrompt({
      waveId: wave.id,
      projectName: campaign.projectName,
      projectPath: campaign.workspacePath,
      sourceIdentity: campaign.sourceIdentity ?? "unknown",
      ...(campaign.runId ? { runId: campaign.runId } : {}),
      reportFile: join(dir, reportFile),
      ...(predecessor?.reportFile ? { predecessorArtifactName: predecessor.reportFile } : {}),
      ...(predecessor?.resultSha256 ? { predecessorSha256: predecessor.resultSha256 } : {}),
      ...(campaign.directorPrompt?.text ? { directorPrompt: campaign.directorPrompt.text } : {}),
      ...(campaign.strategyDirective ? { strategyDirective: campaign.strategyDirective } : {}),
      // T-686 §10: a corrective attempt is told what was refused and where the
      // refused bytes are preserved, so it fixes that defect instead of
      // re-deriving an audit that merely happens to pass.
      ...(state.repairReason ? { repairReason: state.repairReason } : {}),
      ...(state.rejectedReports?.length
        ? { rejectedReportFile: state.rejectedReports.at(-1)!.file }
        : {}),
      attempt,
    });

    // The attempt is IN the title, so a retry is a genuinely new job while the
    // lookup below still finds this attempt's job instead of a second copy.
    const title = `A3 ${wave.ordinal}/3 ${wave.title} — ${campaign.projectName} [${campaign.campaignId}#${attempt}]`;
    const existing = await this.deps.jobService.list({ workspaceKey: campaign.workspaceKey });
    const job =
      existing.jobs.find(
        (candidate) =>
          (candidate.auditMetadata &&
            candidate.auditMetadata.campaignId === campaign.campaignId &&
            candidate.auditMetadata.waveId === wave.id &&
            candidate.auditMetadata.attempt === attempt) ||
          candidate.title === title,
      ) ??
      (await this.deps.jobService.create({
        workspaceKey: campaign.workspaceKey,
        workspacePath: campaign.workspacePath,
        agentId,
        title,
        instructions: prompt,
        auditMetadata: {
          campaignId: campaign.campaignId,
          ...(campaign.directorPrompt ? { directorMirror: true as const } : {}),
          batchId: campaign.batchId ?? null,
          waveId: wave.id,
          attempt,
        },
      }));

    state.jobId = job.id;
    // SRC-060: the read model answers "which model", and the campaign is the
    // only durable place a panel can read it from. The job knows its agent; the
    // campaign now writes it down too.
    state.agentId = job.agentId ?? agentId;
    this.saveCampaign(campaign);
  }

  /**
   * Write `<Project>__00_AUDIT_ALL_3.md` from the three durable artifacts.
   * Deterministic: same artifacts, same bytes, same digest. Refused -- never
   * patched over -- when a wave artifact is missing or no longer matches the
   * hash the campaign recorded.
   */
  private synthesizeCombined(campaign: ZaicodeAuditCampaign): { ok: boolean; reason?: string } {
    const dir = this.campaignDir(campaign.campaignId);
    const contents: Record<string, string> = {};
    const digests: Record<string, string> = {};
    for (const wave of campaign.waves) {
      if (wave.status !== "complete" || !wave.reportFile) continue;
      const text = existsSync(join(dir, wave.reportFile)) ? readFileSync(join(dir, wave.reportFile), "utf8") : "";
      contents[wave.waveId] = text;
      digests[wave.waveId] = sha256Of(text);
    }

    const result = synthesizeZaicodeAuditCombined({
      state: {
        runId: campaign.runId ?? campaign.campaignId,
        projectId: campaign.workspaceKey,
        projectName: campaign.projectName,
        profileId: campaign.profileId,
        profileVersion: campaign.profileVersion ?? ZAICODE_AUDIT_PROFILE.version,
        manifestHash: campaign.manifestHash ?? zaicodeAuditProfileManifestHash(),
        sourceIdentity: campaign.sourceIdentity ?? "unknown",
        modelIdentity: campaign.modelIdentity ?? "unknown",
        waves: campaign.waves.map((wave) => ({
          waveId: wave.waveId,
          ordinal: ZAICODE_AUDIT_PROFILE.waves.find((entry) => entry.id === wave.waveId)?.ordinal ?? 0,
          status: wave.status === "complete" ? ("saved" as const) : ("pending" as const),
          attempt: wave.attempt ?? 0,
          idempotencyKey: wave.idempotencyKey ?? "",
          ...(wave.resultSha256 ? { artifactSha256: wave.resultSha256 } : {}),
          ...(wave.reportFile ? { artifactFile: wave.reportFile } : {}),
        })),
        cancelled: campaign.status === "cancelled",
      },
      contents,
      digests,
      sha256: sha256Of,
      synthesizedAt: new Date().toISOString(),
    });

    if (!result.ok || result.markdown === undefined || result.sha256 === undefined) {
      return { ok: false, reason: result.reason ?? "the combined artifact could not be synthesized" };
    }
    const file = ZaicodeAuditService.combinedFileName(campaign);
    // Durable BEFORE the campaign claims it: a crash here leaves the campaign
    // unfinished and it re-synthesizes, rather than reporting a file that
    // is not there.
    ZaicodeAuditService.writeTextAtomic(join(dir, file), result.markdown);
    campaign.combined = {
      file,
      kind: ZAICODE_AUDIT_PROFILE.combinedKind,
      sha256: result.sha256,
      synthesizedAt: new Date().toISOString(),
    };
    campaign.finalHandoffFile = file;
    return { ok: true };
  }

  /**
   * The canonical SAIPEN inbox for this project.
   *
   * `<project>/audit/`. SAIPEN owns the name and the numbering inside it; this
   * application only ever asks the producer API for the next layer. Read from
   * the project the audit describes -- never from the application's profile
   * directory, which another harness on another machine cannot see.
   */
  private canonicalInboxPath(campaign: ZaicodeAuditCampaign): string {
    return join(campaign.workspacePath, "audit");
  }

  /**
   * Publish the finished combined handoff into the project's own SAIPEN inbox.
   *
   * This is the delivery half of the campaign's completion boundary: the
   * combined artifact was always durable, but only inside this application's
   * profile directory, so the report was consumable only by whoever could open
   * this application. Everything below follows from that: the receiving agent
   * may be a different harness on a different machine, and the only thing it
   * shares with this one is the project tree.
   *
   * The sequence is the durable one, in order:
   *   1. build the body and hash it (nothing written yet);
   *   2. persist `pending` with the deterministic operation id;
   *   3. only then call the producer;
   *   4. accept the answer only if it proves a committed layer with our bytes;
   *   5. persist the receipt, or the classified failure for the next pass.
   *
   * A crash between (2) and (4) is safe: the retry reuses the same operation id,
   * so SAIPEN returns the layer it already owns instead of allocating another.
   */
  private async publishCombined(campaign: ZaicodeAuditCampaign): Promise<{ ok: boolean; reason?: string }> {
    if (!campaign.combined) return { ok: false, reason: "the combined artifact is not durable yet" };
    const owner = zaicodeAuditRemediationOwner(campaign.postAuditPolicy);
    campaign.remediationOwner = owner;
    // SAIPEN 0.0.1: there is no 8.x `audit enqueue` producer API; the combined
    // handoff is written into the project's 0.x inbox (`audit/ingest/`).
    if (projectHasSaipen0(campaign.workspacePath)) return this.publishCombinedSaipen0(campaign);
    // An inbox only exists where SAIPEN governs the project. A non-SAIPEN
    // workspace keeps exactly the behaviour it had before this ticket: the
    // combined artifact is the handoff, and there is no second authority to
    // notify. Recording a permanent `NOT_SAIPEN_PROJECT` failure there would be
    // noise dressed up as a defect.
    if (!projectHasSaipen(campaign.workspacePath)) return { ok: true };
    const existing = campaign.delivery;
    if (existing?.state === "delivered") return { ok: true };

    const runId = campaign.runId ?? campaign.campaignId;
    const operationId = zaicodeAuditDeliveryOperationId(campaign.campaignId, runId);
    const itemId = zaicodeAuditDeliveryItemId(campaign.campaignId, campaign.sourceIdentity ?? "unknown");

    // A retry reuses the identity it persisted. Deriving it again would be the
    // same string today, but it would also silently start a NEW generation if
    // the derivation ever changed -- and an audit published twice under two
    // identities is exactly the duplicate this method exists to prevent.
    const persistedOperationId = existing?.producerOperationId ?? operationId;

    if (existing?.state === "failed" && existing.failureClass) {
      if (!zaicodeAuditDeliveryIsRetryable(existing.failureClass)) {
        return { ok: false, reason: `${existing.failureClass}: ${existing.failure ?? "delivery refused"}` };
      }
      // The controller polls; without a wait this becomes a launcher spawn per
      // minute for the same unreachable installation.
      const notBefore = existing.nextAttemptAt ? Date.parse(existing.nextAttemptAt) : 0;
      if (Number.isFinite(notBefore) && notBefore > Date.now()) {
        return { ok: false, reason: `${existing.failureClass}: retry deferred until ${existing.nextAttemptAt}` };
      }
    }

    const dir = this.campaignDir(campaign.campaignId);
    const combinedPath = join(dir, campaign.combined.file);
    if (!existsSync(combinedPath)) {
      const failure = `the combined artifact ${campaign.combined.file} is not on disk`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "LAYER_MISSING", failure);
      return { ok: false, reason: failure };
    }
    const combinedMarkdown = readFileSync(combinedPath, "utf8");
    if (sha256Of(combinedMarkdown) !== campaign.combined.sha256) {
      const failure = `the combined artifact ${campaign.combined.file} no longer matches the digest the campaign recorded`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "DIGEST_MISMATCH", failure);
      return { ok: false, reason: failure };
    }

    const waves = campaign.waves.map((wave) => ({
      waveId: wave.waveId,
      ordinal: ZAICODE_AUDIT_PROFILE.waves.find((entry) => entry.id === wave.waveId)?.ordinal ?? 0,
      title: zaicodeAuditQuick3Wave(wave.waveId)?.title ?? wave.waveId,
      artifactSha256: wave.resultSha256 ?? sha256Of(""),
    }));
    // The timestamp is NOT "now". It is the moment the combined artifact was
    // synthesized, which is frozen in the campaign and cannot move between two
    // passes. SAIPEN refuses a retry whose bytes differ from the ones the
    // operation first enqueued (`CONFLICT`, "a retry cannot change the audit
    // body"), so a body rebuilt from wall-clock time would turn every retry
    // after a failure into a permanent refusal -- the audit would sit in
    // `failed` forever while SAIPEN kept its first, unreadable attempt.
    const generatedAt = campaign.combined.synthesizedAt;
    const body = buildZaicodeAuditDeliveryBody({
      envelope: renderZaicodeAuditEnvelope({
        producerVersion: ZAICODE_AUDIT_DELIVERY_VERSION,
        producerItemId: itemId,
        createdAt: generatedAt,
        observedProject: campaign.projectName,
        findings: campaign.findings ?? 0,
      }),
      combinedMarkdown,
      projectName: campaign.projectName,
      projectPath: campaign.workspacePath,
      sourceIdentity: campaign.sourceIdentity ?? "unknown",
      campaignId: campaign.campaignId,
      runId,
      iterationIdentity: `${runId} @ ${campaign.sourceIdentity ?? "unknown"}`,
      profileId: campaign.profileId,
      profileVersion: campaign.profileVersion ?? ZAICODE_AUDIT_PROFILE.version,
      manifestHash: campaign.manifestHash ?? zaicodeAuditProfileManifestHash(),
      modelIdentity: campaign.modelIdentity ?? "unknown",
      waves,
      findings: campaign.findings ?? 0,
      owner,
      generatedAt,
    });

    // The bound is checked here, before the spawn, so an oversized audit fails
    // with its own name instead of as an opaque launcher refusal. It is NOT
    // truncated: half an audit handed over as a whole one is worse than none.
    const bodyBytes = Buffer.byteLength(body, "utf8");
    if (bodyBytes > ZAICODE_AUDIT_DELIVERY_MAX_BYTES) {
      const failure = `the audit body is ${bodyBytes} bytes; SAIPEN's layer bound is ${ZAICODE_AUDIT_DELIVERY_MAX_BYTES}`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "OVERSIZE", failure);
      return { ok: false, reason: `OVERSIZE: ${failure}` };
    }

    const bodySha256 = sha256Of(body);
    const waveSha256: Record<string, string> = {};
    for (const wave of campaign.waves) {
      if (wave.resultSha256) waveSha256[wave.waveId] = wave.resultSha256;
    }

    // INTENT FIRST. Everything after this line may crash; this record is what
    // makes the next pass a retry instead of a second audit.
    campaign.remediationOwner = owner;
    campaign.delivery = {
      state: "pending",
      producerOperationId: persistedOperationId,
      producerItemId: itemId,
      producer: ZAICODE_AUDIT_DELIVERY_PRODUCER,
      bodySha256,
      layer: null,
      layerSha256: null,
      rel: null,
      idempotent: false,
      attemptedAt: generatedAt,
      deliveredAt: null,
      failure: null,
      failureClass: null,
      attempts: (existing?.attempts ?? 0) + 1,
      nextAttemptAt: null,
      waveSha256,
      combinedSha256: campaign.combined.sha256,
      sourceIdentity: campaign.sourceIdentity ?? "unknown",
    };
    this.saveCampaign(campaign);

    // The staged bytes are what SAIPEN reads. Written here so the receipt's
    // `bodySha256` describes the exact file the launcher consumed, and named
    // after the operation so a restart finds the same copy rather than
    // rebuilding it.
    const stagedPath = join(dir, `${persistedOperationId}.audit-body.md`);
    ZaicodeAuditService.writeTextAtomic(stagedPath, body);

    let answer: ZaicodeAuditEnqueueAnswer;
    try {
      answer = await this.deliverAudit({
        workspacePath: campaign.workspacePath,
        body,
        bodyPath: stagedPath,
        producerOperationId: persistedOperationId,
        producerItemId: itemId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const classified = classifyZaicodeAuditDeliveryFailure({ message, saipenCode: null });
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, classified, message);
      return { ok: false, reason: `${classified}: ${message}` };
    }

    if (
      !zaicodeAuditDeliveryIsCommitted({
        ok: answer.ok,
        layer: answer.layer,
        sha256: answer.sha256,
        present: answer.present,
        bodySha256,
      })
    ) {
      const detail = answer.detail ?? answer.code ?? "SAIPEN did not prove a committed layer";
      const classified = classifyZaicodeAuditDeliveryFailure({ message: detail, saipenCode: answer.code });
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, classified, detail);
      return { ok: false, reason: `${classified}: ${detail}` };
    }

    campaign.delivery = {
      ...campaign.delivery,
      state: "delivered",
      layer: answer.layer,
      layerSha256: answer.sha256,
      rel: answer.rel ?? `audit/${answer.layer}.md`,
      idempotent: answer.idempotent === true,
      deliveredAt: new Date().toISOString(),
      failure: null,
      failureClass: null,
      nextAttemptAt: null,
    };
    this.saveCampaign(campaign);
    this.deps.logger?.info?.(
      `ZAICODE audits: ${campaign.projectName} handoff published as ${campaign.delivery.rel} (sha256 ${bodySha256})`,
    );
    return { ok: true };
  }

  /**
   * SAIPEN 0.0.1 handoff delivery: the combined audit goes into the project's
   * 0.x inbox (`<project>/audit/ingest/`) as a new UTC-named Markdown file,
   * written atomically and never replacing an existing waiting/taken/archived
   * name, by SAIPEN's own `saipen handoff send` when the 0.0.1 binary is
   * installed (0.0.1 has no `audit enqueue` producer API).
   */
  private async publishCombinedSaipen0(campaign: ZaicodeAuditCampaign): Promise<{ ok: boolean; reason?: string }> {
    if (!campaign.combined) return { ok: false, reason: "the combined artifact is not durable yet" };
    const owner = zaicodeAuditRemediationOwner(campaign.postAuditPolicy);
    campaign.remediationOwner = owner;
    const existing = campaign.delivery;
    if (existing?.state === "delivered") return { ok: true };

    const runId = campaign.runId ?? campaign.campaignId;
    const operationId = zaicodeAuditDeliveryOperationId(campaign.campaignId, runId);
    const itemId = zaicodeAuditDeliveryItemId(campaign.campaignId, campaign.sourceIdentity ?? "unknown");
    const persistedOperationId = existing?.producerOperationId ?? operationId;

    const dir = this.campaignDir(campaign.campaignId);
    const combinedPath = join(dir, campaign.combined.file);
    if (!existsSync(combinedPath)) {
      const failure = `the combined artifact ${campaign.combined.file} is not on disk`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "LAYER_MISSING", failure);
      return { ok: false, reason: failure };
    }
    const combinedMarkdown = readFileSync(combinedPath, "utf8");
    if (sha256Of(combinedMarkdown) !== campaign.combined.sha256) {
      const failure = `the combined artifact ${campaign.combined.file} no longer matches the digest the campaign recorded`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "DIGEST_MISMATCH", failure);
      return { ok: false, reason: failure };
    }

    const waves = campaign.waves.map((wave) => ({
      waveId: wave.waveId,
      ordinal: ZAICODE_AUDIT_PROFILE.waves.find((entry) => entry.id === wave.waveId)?.ordinal ?? 0,
      title: zaicodeAuditQuick3Wave(wave.waveId)?.title ?? wave.waveId,
      artifactSha256: wave.resultSha256 ?? sha256Of(""),
    }));
    const generatedAt = campaign.combined.synthesizedAt;
    const body = buildZaicodeAuditDeliveryBody({
      envelope: renderZaicodeAuditEnvelope({
        producerVersion: ZAICODE_AUDIT_DELIVERY_VERSION,
        producerItemId: itemId,
        createdAt: generatedAt,
        observedProject: campaign.projectName,
        findings: campaign.findings ?? 0,
      }),
      combinedMarkdown,
      projectName: campaign.projectName,
      projectPath: campaign.workspacePath,
      sourceIdentity: campaign.sourceIdentity ?? "unknown",
      campaignId: campaign.campaignId,
      runId,
      iterationIdentity: `${runId} @ ${campaign.sourceIdentity ?? "unknown"}`,
      profileId: campaign.profileId,
      profileVersion: campaign.profileVersion ?? ZAICODE_AUDIT_PROFILE.version,
      manifestHash: campaign.manifestHash ?? zaicodeAuditProfileManifestHash(),
      modelIdentity: campaign.modelIdentity ?? "unknown",
      waves,
      findings: campaign.findings ?? 0,
      owner,
      generatedAt,
    });
    const bodyBytes = Buffer.byteLength(body, "utf8");
    if (bodyBytes > ZAICODE_AUDIT_DELIVERY_MAX_BYTES) {
      const failure = `the audit body is ${bodyBytes} bytes; SAIPEN's layer bound is ${ZAICODE_AUDIT_DELIVERY_MAX_BYTES}`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "OVERSIZE", failure);
      return { ok: false, reason: `OVERSIZE: ${failure}` };
    }
    const bodySha256 = sha256Of(body);
    const waveSha256: Record<string, string> = {};
    for (const wave of campaign.waves) {
      if (wave.resultSha256) waveSha256[wave.waveId] = wave.resultSha256;
    }

    // SAIPEN's own `handoff send` when the 0.0.1 binary is installed; the
    // standalone no-replace writer only without it.
    const delivered = await deliverSaipen0HandoffPreferringSaipen({
      projectPath: campaign.workspacePath,
      text: body,
      title: `${campaign.projectName} audit ${runId}`,
      at: new Date(generatedAt),
    });
    if (!delivered.ok) {
      const failure = `SAIPEN 0.0.1 inbox delivery failed (${delivered.code}): ${delivered.detail}`;
      this.recordDeliveryFailure(campaign, persistedOperationId, itemId, "SAIPEN_UNAVAILABLE", failure);
      return { ok: false, reason: failure };
    }

    campaign.delivery = {
      state: "delivered",
      producerOperationId: persistedOperationId,
      producerItemId: itemId,
      producer: ZAICODE_AUDIT_DELIVERY_PRODUCER,
      bodySha256,
      layer: null,
      layerSha256: null,
      rel: delivered.rel,
      idempotent: delivered.existing === true,
      attemptedAt: generatedAt,
      deliveredAt: new Date().toISOString(),
      failure: null,
      failureClass: null,
      attempts: (existing?.attempts ?? 0) + 1,
      nextAttemptAt: null,
      waveSha256,
      combinedSha256: campaign.combined.sha256,
      sourceIdentity: campaign.sourceIdentity ?? "unknown",
    };
    this.saveCampaign(campaign);
    this.deps.logger?.info?.(
      `ZAICODE audits: ${campaign.projectName} handoff delivered to the SAIPEN 0.0.1 inbox as ${delivered.rel} (sha256 ${bodySha256})`,
    );
    return { ok: true };
  }

  /**
   * Persist one failed attempt without claiming delivery.
   *
   * The attempt counter only rises, and the next retry time is derived from it,
   * so a persistent failure backs off instead of spawning a launcher every poll.
   * `delivered` is never set here under any circumstances.
   */
  private recordDeliveryFailure(
    campaign: ZaicodeAuditCampaign,
    producerOperationId: string,
    producerItemId: string,
    failureClass: ZaicodeAuditDeliveryFailureClass,
    failure: string,
  ): void {
    // The attempt count is NOT incremented here. `publishCombined` raises it
    // exactly once, when it persists the intent, so this failure inherits the
    // count of the attempt that just happened. Adding one here would count the
    // same attempt twice on every pass and walk the backoff a step too fast;
    // and a failure detected BEFORE the intent (a missing artifact, source
    // digest drift, an oversize body) never started an attempt at all, so it
    // must leave the count where it was.
    const previous = campaign.delivery;
    const attempts = previous?.attempts ?? 0;
    const retryable = zaicodeAuditDeliveryIsRetryable(failureClass);
    const nextAttemptAt = retryable
      ? new Date(Date.now() + zaicodeAuditDeliveryRetryDelayMs(Math.max(1, attempts))).toISOString()
      : null;
    campaign.delivery = {
      state: "failed",
      producerOperationId: previous?.producerOperationId ?? producerOperationId,
      producerItemId: previous?.producerItemId ?? producerItemId,
      producer: ZAICODE_AUDIT_DELIVERY_PRODUCER,
      // Empty until bytes were actually handed over: the field describes what
      // SAIPEN read, and a pre-intent failure has nothing to describe.
      bodySha256: previous?.bodySha256 ?? "",
      layer: null,
      layerSha256: null,
      rel: null,
      idempotent: false,
      attemptedAt: new Date().toISOString(),
      deliveredAt: null,
      failure,
      failureClass,
      attempts,
      nextAttemptAt,
      waveSha256: previous?.waveSha256 ?? {},
      combinedSha256: previous?.combinedSha256 ?? campaign.combined?.sha256 ?? "",
      sourceIdentity: previous?.sourceIdentity ?? campaign.sourceIdentity ?? "unknown",
    };
    this.saveCampaign(campaign);
    this.deps.logger?.warn(
      `ZAICODE audits: ${campaign.projectName} handoff delivery failed (${failureClass}): ${failure}`,
    );
  }

  /**
   * One publication attempt, through SAIPEN's public producer command.
   *
   * Deliberately the CLI and not a copied allocator: `saipen audit enqueue` is
   * the only supported writer, it owns the layer numbering, the idempotence map
   * and the crash-safe place. Anything implemented here instead would be a
   * second allocator and would drift from the one the receiving harness uses.
   *
   * The body travels as `--file`, and the file is this application's staged
   * copy of bytes it already hashed. Not `--text`: Windows caps a command line
   * at 32767 characters, so the text transport cannot carry a real audit and
   * would fail exactly on the reports that matter most.
   */
  private async deliverAudit(request: ZaicodeAuditDeliveryRequest): Promise<ZaicodeAuditEnqueueAnswer> {
    if (this.deps.deliverAudit) return this.deps.deliverAudit(request);

    if (!projectHasSaipen(request.workspacePath)) {
      return zaicodeAuditEnqueueFailure(
        "NOT_SAIPEN_PROJECT",
        `${request.workspacePath} has no .saipen/ memory, so it has no canonical audit inbox`,
      );
    }
    const home = await resolveSaipenHome(request.workspacePath);
    const launcher = home ? resolveSaipenLauncher(home) : null;
    if (!launcher) {
      return zaicodeAuditEnqueueFailure(
        "SAIPEN_UNAVAILABLE",
        `the SAIPEN launcher could not be resolved (home=${home ?? "none"})`,
      );
    }

    // The project is named explicitly, so an ambient SAIPEN_PROJECT_ROOT that
    // belongs to whatever project launched this desktop must not outrank it.
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.SAIPEN_PROJECT_ROOT;
    delete env.SAIPEN_PROJECT_LINEAGE;

    let output: string;
    try {
      output = await runLauncherDefault(
        launcher,
        [
          "audit",
          "enqueue",
          "--producer",
          ZAICODE_AUDIT_DELIVERY_PRODUCER,
          "--operation-id",
          request.producerOperationId,
          "--item-id",
          request.producerItemId,
          "--file",
          request.bodyPath,
          "--json",
          "--project-root",
          request.workspacePath,
        ],
        request.workspacePath,
        SAIPEN_DELIVERY_TIMEOUT_MS,
        env,
      );
    } catch (error) {
      return zaicodeAuditEnqueueFailure(
        "SAIPEN_UNAVAILABLE",
        `the SAIPEN launcher could not be run: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return parseZaicodeAuditEnqueueAnswer(output);
  }

  /**
   * The Quick3 wave gate. A completed job advances the campaign only when its
   * report file is on disk AND passes structural validation: this wave's
   * terminal line as the LAST line, its done marker, this run and this project,
   * the predecessor's hash, and either correctly formed findings or that
   * wave's exact no-findings sentence. Anything else is `partial`, the
   * campaign is `blocked`, and the reason is shown — never injected.
   */
  private async reconcileCampaign(campaign: ZaicodeAuditCampaign): Promise<void> {
    if (campaign.status === "cancelled") return;
    const automaticReviewerOff =
      Boolean(campaign.smartRunId) &&
      resolveZaicodeReviewerPolicy(this.readSmartSettings(), campaign.workspaceKey).mode === "off";
    if (campaign.status === "complete") {
      if (automaticReviewerOff) return;
      // T-430: a finished audit whose handoff is not yet in the project's own
      // inbox is still outstanding work -- the campaign is done, the DELIVERY is
      // not. Retried here rather than only at completion so a restart, an
      // offline SAIPEN installation or a crashed publication converges without
      // anyone pressing anything. `publishCombined` is idempotent per operation
      // id and backs off on its own, so this cannot become a duplicate audit.
      if (campaign.combined && campaign.delivery?.state !== "delivered") {
        await this.publishCombined(campaign);
      }
      return;
    }
    if (automaticReviewerOff) {
      if (campaign.status === "planned") {
        // Leave a planned campaign parked without starting or enqueueing any wave while REV is OFF.
        return;
      }
      const currentState = campaign.waves[campaign.currentWaveIndex];
      if (currentState?.jobId) {
        const runningJob = await this.deps.jobService.get(currentState.jobId).catch(() => null);
        if (
          runningJob &&
          !["completed", "failed", "cancelled"].includes(runningJob.status) &&
          !(await this.stopWaveJob(currentState.jobId, currentState))
        ) {
          this.saveCampaign(campaign);
          return;
        }
      }
      if (currentState) {
        currentState.rejectReason = "independent Reviewer is OFF";
      }
      campaign.status = "cancelled";
      this.saveCampaign(campaign);
      return;
    }
    // Generate-first: a planned campaign waits in the review queue until work().
    // The one exception is a campaign the wave switch parked (R008): the
    // switch going back on releases it. A campaign the operator planned by hand
    // has no hold flag, so it still waits for their own Continue.
    if (campaign.status === "planned") {
      const batch = campaign.batchId ? this.findBatchDirect(campaign.batchId) : null;
      if (batch && batch.status === "paused") return;
      // T-629: a campaign-scoped policy wins over the batch and the global
      // switch. A Director-owned autonomous campaign must not be parked by an
      // unrelated manual A3 preference.
      const autoWaves = campaign.batchAutoWaves ?? (batch ? batch.autoWaves : this.readSmartSettings().autoWaves);
      if (!campaign.autoAdvanceHeld || !autoWaves) return;
      campaign.autoAdvanceHeld = false;
      campaign.status = "running";
      this.saveCampaign(campaign);
    }
    const state = campaign.waves[campaign.currentWaveIndex];
    if (!state) return;
    if (!state.jobId) {
      await this.enqueueWave(campaign, campaign.currentWaveIndex);
      return;
    }
    const job = await this.deps.jobService.get(state.jobId);
    if (!job) return;
    if (job.status === "queued" || job.status === "ready" || job.status === "running" || job.status === "waiting") {
      state.status = job.status === "running" ? "running" : "pending";
      return;
    }

    const dir = this.campaignDir(campaign.campaignId);
    const reportPath = join(dir, state.reportFile ?? "");
    const exists = existsSync(reportPath);
    const text = exists ? readFileSync(reportPath, "utf8") : "";

    if (job.status === "completed") {
      const predecessor = campaign.waves[campaign.currentWaveIndex - 1] ?? null;
      const verdict = validateZaicodeAuditArtifact(text, {
        projectName: campaign.projectName,
        runId: campaign.runId ?? "",
        waveId: state.waveId,
        ...(predecessor?.resultSha256 ? { predecessorSha256: predecessor.resultSha256 } : {}),
        artifactSha256: sha256Of(text),
        artifactExists: exists,
      });

      if (!verdict.valid) {
        // T-133: a blocked campaign is re-read on every pass (every minute), so an artifact that lands late still
        // advances it. Judged the same as last time, nothing changed: no second warning, no rewrite of the file.
        // Two stuck campaigns logged 2,880 identical warnings a day and rewrote their JSON as often.
        if (campaign.status === "blocked" && state.status === "partial" && state.rejectReason === verdict.detail) return;
        state.status = "partial";
        state.rejectReason = verdict.detail;
        campaign.status = "blocked";
        this.saveCampaign(campaign);
        this.deps.logger?.warn(`ZAICODE audits: wave ${state.waveId} rejected (${verdict.reason}) for ${campaign.projectName}`);
        return;
      }

      state.status = "complete";
      state.resultSha256 = sha256Of(text);
      state.rejectReason = null;
      // The correction succeeded: this attempt no longer carries a repair
      // instruction, and a later rejection must name its own reason.
      state.repairReason = null;
      state.completedAt = new Date().toISOString();
      state.findings = verdict.tickets.length;
      campaign.findings = campaign.waves.reduce((sum, wave) => sum + (wave.findings ?? 0), 0);

      const nextIndex = campaign.currentWaveIndex + 1;
      if (nextIndex < campaign.waves.length) {
        campaign.waves[nextIndex]!.status = "pending";
        // Check batch pause first: hold progression if batch is paused
        const batch = campaign.batchId ? this.findBatchDirect(campaign.batchId) : null;
        if (batch && batch.status === "paused") {
          campaign.currentWaveIndex = nextIndex;
          campaign.autoAdvanceHeld = true;
          campaign.status = "planned";
          this.saveCampaign(campaign);
          return;
        }
        // SRC-151:R008: this is the one place a wave is generated without being
        // asked for. With the switch off the campaign parks as `planned`
        // -- the state that already means "waiting in the review queue" -- so the
        // card's own Continue is what starts the next wave, and nothing else
        // changes: the finished artifact stays exactly as validated.
        // T-629: campaign-scoped policy outranks the batch and the global switch.
        const autoWaves = campaign.batchAutoWaves ?? (batch ? batch.autoWaves : this.readSmartSettings().autoWaves);
        if (!autoWaves) {
          campaign.currentWaveIndex = nextIndex;
          campaign.autoAdvanceHeld = true;
          campaign.status = "planned";
          this.saveCampaign(campaign);
          return;
        }
        campaign.autoAdvanceHeld = false;
        this.saveCampaign(campaign);
        await this.enqueueWave(campaign, nextIndex);
        return;
      }

      // All three validated. The combined handoff is the campaign's whole
      // point, so a campaign is `complete` only once it is on disk.
      const combined = this.synthesizeCombined(campaign);
      if (!combined.ok) {
        campaign.status = "blocked";
        state.rejectReason = combined.reason ?? "the combined artifact could not be synthesized";
        this.saveCampaign(campaign);
        this.deps.logger?.warn(`ZAICODE audits: combined handoff refused for ${campaign.projectName}: ${combined.reason}`);
        return;
      }
      campaign.status = "complete";
      this.saveCampaign(campaign);
      // T-430: completion means the audit is DELIVERED to the project's own
      // inbox, not merely durable inside this profile directory. Publication
      // runs after the campaign is provably complete and owns its own durable
      // record, so a refusal here cannot make a finished audit look unfinished
      // -- it leaves `delivery.state = failed`, and the next pass retries under
      // the same operation identity.
      await this.publishCombined(campaign);
      return;
    }

    // failed / stopped / blocked
    if (state.status === "blocked" && campaign.status === "blocked") return;
    state.status = "blocked";
    campaign.status = "blocked";
    this.saveCampaign(campaign);
  }

  /**
   * The wave's own last sign of life, or null when no host projection can say.
   * Deliberately not `job.heartbeatAt`: that column is the host's execution
   * lease, renewed for every running row on one 30s timer, so it answers
   * "is the host alive", not "did this wave do anything".
   */
  private readSessionActivityAt(
    campaign: ZaicodeAuditCampaign,
    job: { sessionId?: string; workspaceIdentity?: string },
  ): number | null {
    if (!this.deps.sessionActivityAt || !job.sessionId) return null;
    // The sessions-index key is `workspaceIdentity || workspacePath`, and the
    // campaign's workspaceKey was built the same way -- so when it differs from
    // the path it IS the identity. The job itself may not carry one.
    const identity =
      job.workspaceIdentity ??
      (campaign.workspaceKey !== campaign.workspacePath ? campaign.workspaceKey : undefined);
    try {
      const at = this.deps.sessionActivityAt({
        workspacePath: campaign.workspacePath,
        ...(identity ? { workspaceIdentity: identity } : {}),
        sessionId: job.sessionId,
      });
      return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
    } catch (error) {
      this.deps.logger?.warn(
        `ZAICODE audits: no session activity for campaign ${campaign.campaignId}`,
        error,
      );
      return null;
    }
  }

  private async reconcileAll(): Promise<void> {
    // T-430: a completed campaign normally leaves this pass alone -- there is no
    // wave left to judge. The one exception is a handoff that never reached the
    // project's inbox: that is unfinished delivery work on a finished audit, and
    // it converges here or nowhere. Archived campaigns are excluded (the
    // operator put them away), and so is any workspace SAIPEN does not govern,
    // because there is no inbox there to deliver into.
    const pendingDelivery = (campaign: ZaicodeAuditCampaign): boolean =>
      campaign.status === "complete" &&
      !campaign.archivedAt &&
      Boolean(campaign.combined) &&
      campaign.delivery?.state !== "delivered" &&
      (projectHasSaipen(campaign.workspacePath) || projectHasSaipen0(campaign.workspacePath));
    for (const { campaignId } of this.loadCampaigns(true).filter(
      (campaign) => zaicodeAuditCampaignIsActive(campaign) || pendingDelivery(campaign),
    )) {
      // Re-read under the lock: the list was read before it, and a cancel() or
      // work() that held the lock meanwhile has written a newer state.
      try {
        await this.withCampaign(campaignId, async () => {
          const campaign = this.findCampaign(campaignId);
          if (campaign) {
            await this.reconcileCampaign(campaign);
            // A successful pass clears any previously recorded reconcile failure.
            if (campaign.reconcileError) {
              campaign.reconcileError = null;
              this.saveCampaign(campaign);
            }
          }
        });
      } catch (error) {
        // T-403: never swallow a reconcile failure silently. Record it on the
        // campaign so the UI/store can observe it, and log with the campaign id.
        // The loop continues so sibling campaigns still reconcile this pass.
        const message = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn(
          `ZAICODE audits: reconcile failed for campaign ${campaignId}: ${message}`,
        );
        const campaign = this.findCampaign(campaignId);
        if (campaign) {
          campaign.reconcileError = message;
          try {
            this.saveCampaign(campaign);
          } catch {
            // best effort: the log line above is the durable evidence
          }
        }
      }
    }
  }

  async getState(): Promise<{
    campaigns: ZaicodeAuditCampaign[];
    smartMode: boolean;
    autoProjects: ZaicodeAutoProjects;
    autoAudits: boolean;
    reviewerMode: ZaicodeReviewerMode | null;
    reviewerLastEnabledMode: ZaicodeReviewerEnabledMode | null;
    autoCollect: boolean;
    maxCycles: number;
    runId: string | null;
    autoWaves: boolean;
    auditor: ZaicodeAuditorView | null;
  }> {
    await this.reconcileAll();
    const agents = await this.deps.agentService.list().then((result) => result.agents).catch(() => []);
    const agentById = new Map(agents.map((agent) => [agent.id, agent]));
    const modelOf = (agent: (typeof agents)[number] | undefined) =>
      agent ? formatZaicodeModelLabel(agent.modelSelection, agent) : null;
    const campaigns = await Promise.all(this.loadCampaigns().map(async (campaign) => {
      let next: ZaicodeAuditCampaign = campaign;
      if (campaign.fixJobId || campaign.remediationJobId) {
        const jobId = (campaign.fixJobId ?? campaign.remediationJobId)!;
        try {
          const job = await this.deps.jobService.get(jobId);
          next = {
            ...next,
            remediationStatus: job ? job.status : null,
            remediationReadError: null,
          };
          if (campaign.remediationReadError) {
            campaign.remediationReadError = null;
            this.saveCampaign(campaign);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.deps.logger?.warn(
            `ZAICODE audits: remediation job read failed for campaign ${campaign.campaignId} (job ${jobId}): ${message}`,
            error,
          );
          next = {
            ...next,
            remediationStatus: campaign.remediationStatus ?? "running",
            remediationReadError: message,
            reconcileError: campaign.reconcileError ?? message,
          };
          campaign.remediationStatus = next.remediationStatus;
          campaign.remediationReadError = message;
          campaign.reconcileError = next.reconcileError;
          this.saveCampaign(campaign);
        }
      }
      // SRC-060: where the current wave runs, since when, on which model.
      const jobId = campaign.status === "running" ? campaign.waves[campaign.currentWaveIndex]?.jobId : null;
      if (jobId) {
        const job = await this.deps.jobService.get(jobId).catch(() => null);
        if (job) {
          const agent = agentById.get(job.agentId);
          const terminal =
            job.status === "completed" ||
            job.status === "failed" ||
            job.status === "cancelled" ||
            job.status === "blocked";
          const signals =
            !terminal && job.sessionId && this.deps.sessionLiveSignals
              ? await this.deps.sessionLiveSignals({
                  workspacePath: campaign.workspacePath,
                  sessionId: job.sessionId,
                }).catch(() => null)
              : null;
          const baseActivity = this.readSessionActivityAt(campaign, job);
          const lastActivityAt =
            signals?.lastEventAt != null
              ? Math.max(baseActivity ?? 0, signals.lastEventAt)
              : baseActivity;
          next = {
            ...next,
            live: {
              jobId: job.id,
              status: job.status,
              sessionId: job.sessionId ?? null,
              startedAt: job.startedAt ?? null,
              heartbeatAt: job.heartbeatAt ?? null,
              lastActivityAt,
              attempt: job.attempt,
              agentName: agent?.name ?? null,
              model: formatZaicodeModelLabel(job.actualModelSelection) ?? modelOf(agent),
              terminal,
              ...(signals
                ? {
                    providerRequestInFlight: signals.providerRequestInFlight,
                    ...(signals.providerSignal ? { providerSignal: signals.providerSignal } : {}),
                    activeToolName: signals.activeToolName,
                    activeToolCallId: signals.activeToolCallId,
                    modelOutputPreview: signals.modelOutputPreview,
                  }
                : {}),
            },
          };
        }
      }
      return next;
    }));
    const auditor = agents.find((agent) => agent.role === "auditor");
    return {
      campaigns,
      ...this.readSmartSettings(),
      auditor: auditor ? { agentId: auditor.id, name: auditor.name, model: modelOf(auditor) } : null,
    };
  }

  async getCampaign(campaignId: string): Promise<ZaicodeAuditCampaign | null> {
    return this.findCampaign(campaignId);
  }

  /**
   * SAIHANDOFF-14 §4/§5 (T-686): dispatch ONE bounded read-only DIRECT REVIEW
   * investigation into the Director's private mirror lane. Genuinely distinct
   * from generate(): no 3-wave campaign, no iteration, no convergence counting.
   * The report follows the CORE wave conventions (same validator, same finding
   * fields), so its tickets enter the ordinary finding-admission path; the
   * ledger namespaces them under the `direct` wave id. Read-only by instruction
   * AND by tool policy: the audit lane's policy already removes session tools,
   * and the prompt forbids workspace mutation -- the only sanctioned write is
   * the report artifact beside this review's own record.
   */
  async dispatchDirectReview(input: Parameters<IZaicodeAuditService["dispatchDirectReview"]>[0]) {
    if (!/^direct-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(input.reviewId)) return null;
    return this.withCampaign(input.reviewId, () => this.dispatchDirectReviewLocked(input));
  }

  private async dispatchDirectReviewLocked(input: Parameters<IZaicodeAuditService["dispatchDirectReview"]>[0]) {
    const { reviewId } = input;
    if (this.deps.directReviewAdmission?.(input) === false) return null;
    const dir = this.campaignDir(reviewId);
    const recordPath = join(dir, "direct-review.json");
    const existing = await this.readDirectReviewRecord(reviewId);
    if (existing && (existing.autopilotId !== input.autopilotId || existing.sourceIdentity !== input.sourceIdentity ||
        existing.scope !== input.scope)) return null;
    const { jobs } = await this.deps.jobService.list({ workspaceKey: input.workspaceKey });
    const admitted = jobs.find((job) => job.auditMetadata?.campaignId === reviewId && job.auditMetadata.waveId === "direct");
    if (admitted && existing) {
      ZaicodeAuditService.writeJsonAtomic(recordPath, { ...existing, jobId: admitted.id, status: "running" });
      return { reviewId, jobId: admitted.id, modelId: existing.modelId };
    }
    if (admitted || existing?.jobId) return null;
    let agent = await this.resolveAuditAgentForModel(input.modelId, null, true);
    if (!agent.ok && input.fallbackModelId && input.fallbackModelId !== input.modelId) {
      agent = await this.resolveAuditAgentForModel(input.fallbackModelId, null, true);
    }
    if (!agent.ok) return null;
    const sourceIdentity = await this.sourceIdentityOf(input.workspacePath, undefined, { fresh: true });
    if (sourceIdentity !== input.sourceIdentity || !sourceIdentity ||
        sourceIdentity === "unknown" || sourceIdentity.startsWith("partial:")) return null;
    const reportFile = `${ZaicodeAuditService.safeName(input.projectName)}${ZAICODE_DIRECT_REVIEW_REPORT_SUFFIX}`;
    const reportPath = join(dir, reportFile);
    const wave = zaicodeAuditQuick3Wave("core")!;
    const prompt = [
      "# DIRECT REVIEW (read-only)",
      "",
      "## Your role",
      ...ZAICODE_AUDIT_ROLE_CONTRACT.map((line) => `- ${line}`),
      "- You are NOT running a three-wave audit. This is ONE bounded direct review of the scope below.",
      "- Investigate by reading: source files, diffs, existing reports, regression results, prior corrective instructions.",
      "- Do not modify the audited workspace. The ONLY file you may write is the report named below.",
      "",
      "## This review",
      `- Project: ${input.projectName} (${input.workspacePath})`,
      `- Source identity: ${sourceIdentity}`,
      `- Run id: ${reviewId}`,
      `- Focused scope: ${input.scope}`,
      ...(input.directive ? [`- Director directive: ${input.directive}`] : []),
      ...(input.goal ? [`- Current objective: ${input.goal}`] : []),
      ...(input.criteria ? [`- Acceptance criteria: ${input.criteria}`] : []),
      ...input.requirements.map((requirement, index) => `- Requirement ${index + 1}: ${requirement}`),
      ...input.priorFindings.map(({ id, ticket }) => `- Prior finding ${id}: ${ticket}`),
      "",
      "## How the report is judged",
      // The artifact gate is the CORE wave's, so tickets carry the CORE prefix;
      // the finding ledger still namespaces them under the `direct` wave id,
      // which keeps their origin distinct from a full A3 iteration's waves.
      `- File every finding under a ticket titled exactly \`${wave.ticketPrefix}N\` -- for example \`${wave.ticketPrefix}1\`.`,
      `- Each finding must carry these fields, in this order: ${wave.findingFields.join(", ")}.`,
      `- If you verify nothing, the report must contain exactly this line: \`${wave.noFindingsMarker}\`, so the artifact gate that judges the CORE report accepts it verbatim.`,
      `- The report must state the run id \`${reviewId}\` verbatim, or it is rejected as the wrong run.`,
      `- It must contain the line \`${wave.terminalLine}\` -- the last line of the report.`,
      `- It must contain \`${wave.doneMarker}\` followed by what would make this review provably complete.`,
      "- For each prior finding, add a separate line `PRIOR_FINDING <id> <disposition>: <evidence>` before the final STATUS. Use CONFIRMED_FIXED, STILL_REPRODUCIBLE, NOT_REPRODUCED_WITH_APPLICABLE_EVIDENCE, NOT_EXAMINED, or INSUFFICIENT_EVIDENCE. Closing evidence must name the inspected file and line and explain what that source or an observed test result proves.",
      "- On a clean report, add `VERIFIED_REQUIREMENT <number>: <file:line and applicable verification evidence>` for each numbered requirement independently verified within this scope. Omit unexamined requirements.",
      "Write the report to this exact file, creating it, as markdown:",
      reportPath,
      "",
    ].join("\n");
    const title = `DIRECT REVIEW — ${input.projectName} [${reviewId}]`;
    const intent = {
      schema: "zaicode-direct-review/1",
      reviewId,
      jobId: null,
      workspaceKey: input.workspaceKey,
      agentId: agent.agentId,
      scope: input.scope,
      startedAt: input.at,
      autopilotId: input.autopilotId,
      sourceIdentity,
      modelId: agent.effectiveModel,
      reportFile,
      status: "admitting",
    };
    ZaicodeAuditService.writeJsonAtomic(recordPath, intent);
    const job = await this.deps.jobService.create({
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      agentId: agent.agentId,
      title,
      instructions: prompt,
      auditMetadata: {
        campaignId: reviewId,
        directorMirror: true,
        batchId: null,
        waveId: "direct",
        attempt: 1,
      },
    });
    ZaicodeAuditService.writeJsonAtomic(recordPath, { ...intent, jobId: job.id, status: "running" });
    return { reviewId, jobId: job.id, modelId: agent.effectiveModel };
  }

  /** Read a direct review's durable record (null when the id is unknown). */
  async readDirectReviewRecord(reviewId: string): Promise<{
    reviewId: string; jobId: string | null; scope: string; startedAt: string;
    autopilotId: string; sourceIdentity: string | null; reportFile: string; modelId?: string;
    workspaceKey?: string; agentId?: string;
  } | null> {
    const metaPath = join(this.campaignDir(reviewId), "direct-review.json");
    if (!existsSync(metaPath)) return null;
    try {
      return JSON.parse(readFileSync(metaPath, "utf8"));
    } catch {
      return null;
    }
  }

  /** Read a completed direct review's report artifact (null until it lands). */
  async readDirectReviewReport(reviewId: string): Promise<string | null> {
    const record = await this.readDirectReviewRecord(reviewId);
    if (!record) return null;
    const reportPath = join(this.campaignDir(reviewId), record.reportFile);
    return existsSync(reportPath) ? readFileSync(reportPath, "utf8") : null;
  }

  async generate(
    input: SmartProject,
    smartRunId?: string,
    batchOptions?: {
      batchId?: string;
      modelPolicy?: ZaicodeAuditBatchModelPolicy;
      directorPrompt?: { text: string; binding: import("@zcode/shared").ZaicodeDirectorPolicyBinding };
      batchAutoWaves?: boolean;
      postAuditPolicy?: ZaicodeAuditPostAuditPolicy;
      /** T-659: the goal this campaign audits, so its verdict is goal-scoped. */
      goalBinding?: { goalId: string; objective: string; objectiveSha256: string };
      /** T-686 §9: host-selected escalation strategy carried by every wave. */
      strategyDirective?: string;
    },
  ): Promise<ZaicodeAuditCampaign | null> {
    const now = new Date().toISOString();
    const initialRequestedModel =
      batchOptions?.modelPolicy?.waveModels?.core ??
      batchOptions?.modelPolicy?.defaultModel ??
      null;
    const agent = await this.ensureAuditAgentForModel(initialRequestedModel);
    const agentDef = agent
      ? (await this.deps.agentService.list().then((result) => result.agents).catch(() => []))
          .find((entry) => entry.id === agent)
      : null;
    const modelIdentity = initialRequestedModel ?? (agentDef ? formatZaicodeModelLabel(agentDef.modelSelection, agentDef) : null);
    const campaign: ZaicodeAuditCampaign = {
      schemaVersion: 2,
      campaignId: randomUUID(),
      profileId: ZAICODE_AUDIT_PROFILE.id,
      profileVersion: ZAICODE_AUDIT_PROFILE.version,
      manifestHash: zaicodeAuditProfileManifestHash(),
      runId: randomUUID(),
      // Frozen now, judged against it for all three waves: a mid-campaign edit
      // cannot retroactively excuse a report that was invalid all along.
      sourceIdentity: await this.sourceIdentityOf(input.workspacePath, undefined, { fresh: true }),
      modelIdentity,
      ...(smartRunId ? { smartRunId } : {}),
      ...(batchOptions?.batchId ? { batchId: batchOptions.batchId } : {}),
      ...(batchOptions?.modelPolicy ? { modelPolicy: batchOptions.modelPolicy } : {}),
      ...(batchOptions?.directorPrompt ? { directorPrompt: batchOptions.directorPrompt } : {}),
      ...(batchOptions?.strategyDirective ? { strategyDirective: batchOptions.strategyDirective } : {}),
      ...(batchOptions?.goalBinding ? { goalBinding: batchOptions.goalBinding } : {}),
      ...(typeof batchOptions?.batchAutoWaves === "boolean" ? { batchAutoWaves: batchOptions.batchAutoWaves } : {}),
      ...(batchOptions?.postAuditPolicy ? { postAuditPolicy: batchOptions.postAuditPolicy } : {
        // T-737: an automatic campaign repairs only in AUTO. ADVISORY admits
        // the read-only review and leaves the findings as a report.
        postAuditPolicy:
          smartRunId && resolveZaicodeReviewerPolicy(this.readSmartSettings(), input.workspaceKey).mode === "auto"
            ? "FIX_WITH_SAIPEN"
            : "REPORTS_ONLY",
      }),
      projectName: input.projectName,
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      status: "planned",
      createdAt: now,
      updatedAt: now,
      currentWaveIndex: 0,
      waves: ZAICODE_AUDIT_PROFILE.waves.map((wave) => ({
        waveId: wave.id,
        status: "pending",
        jobId: null,
        reportFile: ZaicodeAuditService.waveFileNameFor(input.projectName, wave.id),
        resultSha256: null,
        completedAt: null,
        attempt: 0,
        idempotencyKey: zaicodeAuditIdempotencyKey("", wave.id),
        findings: 0,
        rejectReason: null,
      })),
      finalHandoffFile: null,
      combined: null,
      findings: 0,
      fixJobId: null,
    };
    // The run id is only known here, so the per-wave keys are written now that
    // it exists rather than carrying a placeholder.
    campaign.waves = campaign.waves.map((wave) => ({
      ...wave,
      idempotencyKey: zaicodeAuditIdempotencyKey(campaign.runId!, wave.waveId),
    }));
    mkdirSync(this.campaignDir(campaign.campaignId), { recursive: true });
    ZaicodeAuditService.writeJsonAtomic(this.campaignFile(campaign.campaignId), campaign);
    return campaign;
  }

  async work(campaignId: string): Promise<ZaicodeAuditCampaign | null> {
    return this.withCampaign(campaignId, async () => {
      const campaign = this.findCampaign(campaignId);
      if (!campaign || campaign.status !== "planned") return campaign;
      await this.enqueueWave(campaign, campaign.currentWaveIndex);
      return this.findCampaign(campaignId) ?? campaign;
    });
  }

  async start(input: SmartProject, smartRunId?: string): Promise<ZaicodeAuditCampaign | null> {
    const campaign = await this.generate(input, smartRunId);
    if (!campaign) return null;
    return (await this.work(campaign.campaignId)) ?? campaign;
  }

  /**
   * Retry the wave the campaign is stopped at. The wave index does not move:
   * a failure is not progress, and a campaign whose Core was invalid twice is
   * still 0/3. The attempt number is what changes.
   */
  async retry(campaignId: string): Promise<ZaicodeAuditCampaign | null> {
    return this.withCampaign(campaignId, async () => {
      const campaign = this.findCampaign(campaignId);
      if (!campaign || campaign.status !== "blocked") return campaign;
      const state = campaign.waves[campaign.currentWaveIndex];
      if (!state) return campaign;
      if (
        campaign.smartRunId &&
        resolveZaicodeReviewerPolicy(this.readSmartSettings(), campaign.workspaceKey).mode === "off"
      ) {
        if (state.jobId && !(await this.stopWaveJob(state.jobId, state))) {
          this.saveCampaign(campaign);
          return this.findCampaign(campaignId) ?? campaign;
        }
        state.rejectReason = "independent Reviewer is OFF";
        campaign.status = "cancelled";
        this.saveCampaign(campaign);
        return this.findCampaign(campaignId) ?? campaign;
      }
      const lastAttempt = state.attempt ?? 0;
      // T-686 §10: bounded corrective repair. Attempts count 1..LIMIT; a report
      // refused on the last admissible attempt is a real terminal block, named.
      if (lastAttempt >= ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT) {
        state.rejectReason = `${state.rejectReason ?? "rejected"} (corrective attempts exhausted: ${lastAttempt}/${ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT})`;
        this.saveCampaign(campaign);
        return this.findCampaign(campaignId) ?? campaign;
      }
      if (state.jobId && !(await this.stopWaveJob(state.jobId, state))) {
        this.saveCampaign(campaign);
        return this.findCampaign(campaignId) ?? campaign;
      }
      // A refused report that reached disk is preserved FIRST: the corrective
      // attempt writes the canonical report path, so the evidence must exist
      // under `rejected/` before this call can overwrite it.
      const preserved = preserveRejectedAuditReport({
        campaignDir: this.campaignDir(campaign.campaignId),
        reportFile: state.reportFile,
        attempt: lastAttempt,
        reason: state.rejectReason ?? "the validator refused the previous report",
        at: new Date().toISOString(),
      });
      if (preserved) {
        state.rejectedReports = [...(state.rejectedReports ?? []), preserved];
      }
      state.repairReason = preserved
        ? `${preserved.reason} (the refused report is preserved at ${preserved.file})`
        : (state.rejectReason ?? "the validator refused the previous report");
      state.status = "pending";
      state.jobId = null;
      state.rejectReason = null;
      campaign.status = "running";
      this.saveCampaign(campaign);
      await this.enqueueWave(campaign, campaign.currentWaveIndex);
      return this.findCampaign(campaignId) ?? campaign;
    });
  }

  async cancel(campaignId: string): Promise<ZaicodeAuditCampaign | null> {
    return this.withCampaign(campaignId, async () => {
      const campaign = this.findCampaign(campaignId);
      if (!campaign || campaign.status === "complete" || campaign.status === "cancelled") return campaign;
      const state = campaign.waves[campaign.currentWaveIndex];
      if (state?.jobId && !(await this.stopWaveJob(state.jobId, state))) {
        // The worker would not stop, so the work is still going: the campaign is not
        // cancelled and nothing new is launched.
        this.saveCampaign(campaign);
        return this.findCampaign(campaignId) ?? campaign;
      }
      campaign.status = "cancelled";
      this.saveCampaign(campaign);
      return campaign;
    });
  }

  async archive(campaignId: string): Promise<ZaicodeAuditCampaign | null> {
    return this.withCampaign(campaignId, async () => {
      const campaign = ZaicodeAuditService.readJson<ZaicodeAuditCampaign>(this.campaignFile(campaignId));
      if (!campaign || campaign.archivedAt) return campaign;
      if (campaign.status === "running") throw new Error("Stop this audit before archiving it.");
      const jobIds = [...new Set([...campaign.waves.map((wave) => wave.jobId), campaign.fixJobId, campaign.remediationJobId].filter((id): id is string => Boolean(id)))];
      const jobs = await Promise.all(jobIds.map((id) => this.deps.jobService.get(id)));
      if (jobs.some((job) => job?.status === "running")) throw new Error("Stop the audit's running task before archiving it.");
      if (jobs.some((job) => job?.error?.startsWith("cancel_stop_failed:"))) throw new Error("Retry cancellation before archiving this audit.");
      // 旧 planned/blocked 任务仍可能排队；取消成功后才隐藏，报告和活动记录不删除。
      for (const job of jobs) {
        if (job && !["completed", "failed", "cancelled"].includes(job.status)) await this.deps.jobService.cancel(job.id);
      }
      if (campaign.status === "planned" || campaign.status === "blocked") campaign.status = "cancelled";
      campaign.archivedAt = new Date().toISOString();
      this.saveCampaign(campaign);
      return campaign;
    });
  }

  async readReport(campaignId: string, waveId: string): Promise<string | null> {
    const campaign = this.findCampaign(campaignId);
    const state = campaign?.waves.find((wave) => wave.waveId === waveId);
    if (!state?.reportFile) return null;
    const path = join(this.campaignDir(campaignId), state.reportFile);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  /** The combined handoff's markdown, or null while it does not exist yet. */
  async readCombined(campaignId: string): Promise<string | null> {
    const campaign = this.findCampaign(campaignId);
    if (!campaign?.combined) return null;
    const path = join(this.campaignDir(campaignId), campaign.combined.file);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  /** Exact durable artifact paths on disk for verified wave reports and the combined handoff. */
  async getArtifactPaths(campaignId: string): Promise<{
    dir: string;
    combinedPath: string | null;
    wavePaths: Record<string, string>;
  } | null> {
    const campaign = this.findCampaign(campaignId);
    if (!campaign) return null;
    const dir = this.campaignDir(campaignId);
    const wavePaths: Record<string, string> = {};
    for (const wave of campaign.waves) {
      if (!wave.reportFile) continue;
      const p = join(dir, wave.reportFile);
      if (existsSync(p)) wavePaths[wave.waveId] = p;
    }
    const combinedCandidate = campaign.combined?.file ? join(dir, campaign.combined.file) : null;
    return {
      dir,
      combinedPath: combinedCandidate && existsSync(combinedCandidate) ? combinedCandidate : null,
      wavePaths,
    };
  }

  /**
   * "Fix with SAIPEN": the audit is over, the repair is a SEPARATE step, and it
   * consumes the exact combined artifact by path AND digest. The audit
   * artifacts are never edited. The drift between the audited source identity
   * and the source as it is now is recorded on the campaign, so the
   * implementation agent is told what it is about to change.
   */
  async fixWithSaipen(campaignId: string): Promise<ZaicodeAuditCampaign | null> {
    return this.withCampaign(campaignId, async () => {
      const campaign = this.findCampaign(campaignId);
      if (!campaign) return null;
      if (campaign.status !== "complete" || !campaign.combined) {
        throw new Error("the combined audit artifact is not ready yet");
      }
      if (campaign.fixJobId) return campaign;

      // T-430 / single-owner rule.
      //
      // Once the audit has been published into a SAIPEN-governed project, SAIPEN
      // owns the findings: it admits the Work, and whoever runs it must be that
      // Work's admitted executor. A ZAICODE queue job created here would be a
      // SECOND implementer of the same findings -- it would edit the same tree
      // against the same report, with no shared claim and no shared closure
      // evidence. So for that case this method refuses, and says where the work
      // now lives. Nothing is dispatched and no job id is recorded, so a caller
      // cannot mistake this for a started repair.
      //
      // A project SAIPEN does not govern keeps the old behaviour exactly: there
      // is no second authority to hand ownership to, and the audit's own combined
      // artifact is the whole handoff.
      if (campaign.remediationOwner === "SAIPEN_OWNED" && campaign.delivery?.state === "delivered") {
        throw new Error(
          `the audit is published to SAIPEN as ${campaign.delivery.rel}; SAIPEN owns these findings now. ` +
            "Continue the project's SAIPEN workflow to have its Work admitted and run by an authorized executor " +
            "instead of starting a second, uncoordinated implementer here.",
        );
      }

      const agentId = await this.ensureRemediationAgent();
      if (!agentId) throw new Error("no implementer agent is available for the fix");

      const reportPath = join(this.campaignDir(campaignId), campaign.combined.file);
      const atFix = await this.sourceIdentityOf(campaign.workspacePath, undefined, { fresh: true });
      const audited = campaign.sourceIdentity ?? "unknown";
      campaign.sourceDrift = { audited, atFix, changed: audited !== atFix, recordedAt: new Date().toISOString() };

      const title = `A3 FIX ${campaign.campaignId}`;
      const existing = await this.deps.jobService.list({ workspaceKey: campaign.workspaceKey });
      const found = existing.jobs.find((candidate) => candidate.title === title);
      const job =
        found ??
        (await this.deps.jobService.create({
          workspaceKey: campaign.workspaceKey,
          workspacePath: campaign.workspacePath,
          agentId,
          title,
          instructions: [
            `Implement the verified findings from the A3 audit of ${campaign.projectName} (${campaign.workspacePath}).`,
            "",
            `The audit input is exactly this file: ${reportPath}`,
            `  sha256 ${campaign.combined.sha256} (kind ${campaign.combined.kind})`,
            `  audited source identity: ${audited}`,
            `  source identity now:     ${atFix}${audited === atFix ? " (unchanged)" : " (DRIFTED — verify each finding against the current source before changing anything)"}`,
            "",
            "Verify every finding against the current source BEFORE changing code: an audit finding is a claim, not a fact.",
            "Use the project's SAIPEN workflow when present. Work through the findings, keep BOARD and STATE current, and report exact evidence.",
            "If a finding is invalid or unsafe, record why and continue with the remaining findings.",
            "Do not edit the audit artifacts — they are the evidence. Do not start another audit.",
          ].join("\n"),
        }));

      campaign.fixJobId = job.id;
      campaign.remediationJobId = job.id;
      this.saveCampaign(campaign);
      return this.findCampaign(campaignId) ?? campaign;
    });
  }

  /**
   * Smart mode's automatic repair, the same path the operator's button takes:
   * one durable implementation job, found by title before it is created, so a
   * crash cannot hand the same findings to two agents.
   */
  private async smartRemediationGate(campaign: ZaicodeAuditCampaign): Promise<"ready" | "waiting" | "stop"> {
    if (campaign.status !== "complete" || !campaign.combined) return "stop";
    if ((campaign.findings ?? 0) === 0) return "stop";
    // T-737: the live Reviewer mode is authoritative, not the mode a campaign
    // was born under. ADVISORY/OFF keep the completed report and dispatch no
    // automatic repair, even for an old FIX_WITH_SAIPEN campaign.
    const reviewer = resolveZaicodeReviewerPolicy(this.readSmartSettings(), campaign.workspaceKey);
    if (reviewer.mode !== "auto") {
      this.deps.logger?.info?.(
        `ZAICODE audits: ${campaign.projectName} keeps ${campaign.findings} finding(s) as a report (REV ${reviewer.mode.toUpperCase()})`,
      );
      return "stop";
    }
    // REPORTS_ONLY is the explicit post-audit default: repair is never inherited
    // silently; the operator must press "Fix with SAIPEN" on the combined handoff.
    const batch = campaign.batchId ? this.findBatchDirect(campaign.batchId) : null;
    const policy = campaign.postAuditPolicy ?? batch?.postAuditPolicy ?? "REPORTS_ONLY";
    if (policy === "REPORTS_ONLY") return "stop";
    // T-430: an automatically repaired campaign is SAIPEN_OWNED once its handoff
    // is in the project's inbox. SAIPEN now holds the findings as its own Work,
    // so there is nothing for this engine to dispatch -- and it cannot observe
    // when that Work closes, which means it also must not start the next audit
    // cycle over a tree another executor may be editing. Reporting "waiting"
    // is the honest answer: the campaign is finished, the repair is not ours.
    if (campaign.remediationOwner === "SAIPEN_OWNED" && campaign.delivery?.state === "delivered") {
      this.deps.logger?.info?.(
        `ZAICODE audits: ${campaign.projectName} findings are owned by SAIPEN (${campaign.delivery.rel}); Auto dispatches no second implementer`,
      );
      return "waiting";
    }
    if (!campaign.fixJobId) {
      await this.fixWithSaipen(campaign.campaignId).catch((error) => {
        this.deps.logger?.warn(`ZAICODE audits: could not start the fix for ${campaign.projectName}`, error);
      });
      return "waiting";
    }
    const job = await this.deps.jobService.get(campaign.fixJobId);
    if (!job) return "stop";
    if (job.status === "completed") return "ready";
    if (job.status === "failed" || job.status === "cancelled" || job.status === "blocked") {
      this.deps.logger?.warn(`ZAICODE audits: fix ${job.status} for ${campaign.projectName}`);
      return "stop";
    }
    return "waiting";
  }

  async setSmartMode(enabled: boolean): Promise<{ smartMode: boolean }> {
    const current = this.readSmartSettings();
    ZaicodeAuditService.writeJsonAtomic(this.settingsPath(), {
      ...current,
      smartMode: enabled,
      runId: enabled && !current.smartMode ? randomUUID() : current.runId,
    });
    return { smartMode: enabled };
  }

  async setAutoAudits(enabled: boolean): Promise<{ autoAudits: boolean }> {
    // AUTO 的项目续跑与 A3 审计准入必须分开，关闭审计不能关闭已有工作。
    this.writeReviewerSettings({ ...this.readSmartSettings(), autoAudits: enabled });
    if (!enabled) await this.enforceReviewerOff(null);
    return { autoAudits: enabled };
  }

  async setAutoCollect(enabled: boolean): Promise<{ autoCollect: boolean }> {
    // T-628: Collect has its own switch. Turning AUTO off, or turning this off,
    // never touches goal continuation, retry or the A3 admission above.
    ZaicodeAuditService.writeJsonAtomic(this.settingsPath(), { ...this.readSmartSettings(), autoCollect: enabled });
    return { autoCollect: enabled };
  }

  async setProjectAutoSettings(
    workspaceKey: string,
    patch: Partial<ZaicodeAutoPolicy> | null,
  ): Promise<{ autoProjects: ZaicodeAutoProjects }> {
    const key = workspaceKey.trim();
    if (!key) throw new Error("Select a current project before editing its AUTO settings.");
    if (patch !== null && (!patch || typeof patch !== "object" || Array.isArray(patch) ||
      Object.entries(patch).some(([field, value]) =>
        field === "maxCycles" ? typeof value !== "number" || !Number.isInteger(value) :
          field === "reviewerMode" ? normalizeZaicodeReviewerMode(value) === undefined :
            field === "reviewerLastEnabledMode" ? normalizeZaicodeReviewerEnabledMode(value) === undefined :
              !["smartMode", "autoAudits", "autoCollect"].includes(field) || typeof value !== "boolean")))
      throw new Error("Invalid project AUTO settings.");
    const current = this.readSmartSettings();
    if (patch && !Object.hasOwn(current.autoProjects, key) && Object.keys(current.autoProjects).length >= 200)
      throw new Error("AUTO already has overrides for 200 projects. Clear an existing override first.");
    const autoProjects = { ...current.autoProjects };
    if (patch === null) delete autoProjects[key];
    else {
      const mergedPatch: Partial<ZaicodeAutoPolicy> = { ...patch };
      if (patch.reviewerMode !== undefined && patch.autoAudits === undefined) {
        mergedPatch.autoAudits = patch.reviewerMode !== "off";
      }
      const normalized = normalizeZaicodeAutoProjects({ [key]: { ...autoProjects[key], ...mergedPatch } });
      if (normalized[key]) autoProjects[key] = normalized[key];
    }
    const next = { ...current, autoProjects };
    // 项目单独启用不能重置其他项目的审计配额，也不能把全局 OFF 改成 ON。
    if (!next.runId && resolveZaicodeAutoPolicy(next, key).smartMode) next.runId = randomUUID();
    this.writeReviewerSettings(next);
    if (resolveZaicodeReviewerPolicy(next, key).mode === "off") {
      await this.enforceReviewerOff(key);
    }
    return { autoProjects };
  }

  /**
   * T-737: the independent Reviewer's admission mode. Writing it is a pure
   * policy change: AUTO (smartMode), DIR (autopilotEnabled) and every running
   * executor keep their own state. The legacy `autoAudits` boolean is mirrored
   * only so older admission readers see the same "review allowed" fact; the
   * richer OFF/ADVISORY/AUTO decision is read from `reviewerMode`.
   */
  async setReviewerMode(
    mode: ZaicodeReviewerMode | null,
    workspaceKey?: string | null,
  ): Promise<{
    reviewerMode: ZaicodeReviewerMode | null;
    reviewerLastEnabledMode: ZaicodeReviewerEnabledMode | null;
  }> {
    const key = workspaceKey?.trim() ?? "";
    const current = this.readSmartSettings();
    const normalized = mode === null ? null : normalizeZaicodeReviewerMode(mode) ?? "off";
    const lastEnabled = normalized === null || normalized === "off" ? null : normalized;
    if (key) {
      const autoProjects = { ...current.autoProjects };
      const project = { ...autoProjects[key] };
      if (normalized === null) {
        project.reviewerMode = undefined;
        project.reviewerLastEnabledMode = undefined;
        // The REV mirror goes with the override; a stale `autoAudits:false`
        // would silently keep review off after the operator cleared REV.
        project.autoAudits = undefined;
      } else if (normalized === "off") {
        // OFF keeps the last enabled mode so the compact control can restore it.
        project.reviewerMode = "off";
        project.autoAudits = false;
      } else {
        project.reviewerMode = normalized;
        project.reviewerLastEnabledMode = normalized;
        // Legacy mirror: `autoAudits` means "review may run at all", not "repair".
        project.autoAudits = true;
      }
      if (Object.values(project).some((value) => value !== undefined)) autoProjects[key] = project;
      else delete autoProjects[key];
      const updated = { ...current, autoProjects };
      this.writeReviewerSettings(updated);
      if (resolveZaicodeReviewerPolicy(updated, key).mode === "off") {
        await this.enforceReviewerOff(key);
      }
      return {
        reviewerMode: normalized,
        reviewerLastEnabledMode:
          lastEnabled ?? normalizeZaicodeReviewerEnabledMode(project.reviewerLastEnabledMode) ?? null,
      };
    }
    const next = { ...current };
    if (normalized === null) {
      next.reviewerMode = null;
      next.reviewerLastEnabledMode = null;
    } else if (normalized === "off") {
      next.reviewerMode = "off";
      next.autoAudits = false;
    } else {
      next.reviewerMode = normalized;
      next.reviewerLastEnabledMode = normalized;
      next.autoAudits = true;
    }
    this.writeReviewerSettings(next);
    if (normalized === "off" || normalized === null) {
      await this.enforceReviewerOff(null);
    }
    return {
      reviewerMode: normalized,
      reviewerLastEnabledMode: lastEnabled ?? next.reviewerLastEnabledMode ?? null,
    };
  }

  private async enforceReviewerOff(workspaceKey: string | null): Promise<void> {
    await this.cancelAutomaticReviewCampaigns(workspaceKey);
    for (const listener of this.reviewerDisabledListeners) {
      try {
        await listener(workspaceKey);
      } catch (error) {
        this.deps.logger?.warn("ZAICODE audits: reviewer-disabled listener failed", error);
      }
    }
  }

  /**
   * T-737: when REV goes OFF, stop the automatic review work that is already
   * running for the affected projects. Only `smartRunId` campaigns are the
   * optional independent Reviewer; a Director-owned audit (`smartRunId` absent)
   * belongs to DIR and is left alone. Completed reports and an accepted
   * corrective job are historical facts and are never rolled back here.
   */
  private async cancelAutomaticReviewCampaigns(workspaceKey: string | null): Promise<void> {
    for (const campaign of this.loadCampaigns()) {
      if (!campaign.smartRunId || !zaicodeAuditCampaignIsActive(campaign)) continue;
      if (campaign.status === "planned") continue;
      if (workspaceKey && campaign.workspaceKey !== workspaceKey) continue;
      if (!workspaceKey &&
        resolveZaicodeReviewerPolicy(this.readSmartSettings(), campaign.workspaceKey).mode !== "off") continue;
      try {
        await this.cancel(campaign.campaignId);
      } catch (error) {
        this.deps.logger?.warn(
          `ZAICODE audits: could not cancel the automatic review for ${campaign.projectName}`,
          error,
        );
      }
    }
  }

  /**
   * The global wave switch (SRC-151:R008). Off, a validated wave does not create
   * the next one: the campaign parks in the review queue with `autoAdvanceHeld`
   * and only the operator's own Continue starts wave 2. Turning it back on
   * releases every held campaign on the next reconcile, so the switch is a
   * switch and not a latch nobody can undo.
   */
  async setAutoWaves(enabled: boolean): Promise<{ autoWaves: boolean }> {
    ZaicodeAuditService.writeJsonAtomic(this.settingsPath(), { ...this.readSmartSettings(), autoWaves: enabled });
    return { autoWaves: enabled };
  }

  async setSmartMaxCycles(maxCycles: number): Promise<{ maxCycles: number }> {
    if (!Number.isInteger(maxCycles) || maxCycles < 1 || maxCycles > 10) {
      throw new Error("automatic audit cycles must be between 1 and 10");
    }
    ZaicodeAuditService.writeJsonAtomic(this.settingsPath(), { ...this.readSmartSettings(), maxCycles });
    return { maxCycles };
  }

  async publishProjects(projects: SmartProject[]): Promise<void> {
    this.smartProjects = Array.isArray(projects) ? projects.slice(0, 200) : [];
  }

  /**
   * T-813: the project's REV decision from the settings file alone; cheap
   * enough for every prompt send, unlike getState(), which reconciles campaigns.
   */
  reviewerPolicy(workspaceKey: string): ZaicodeReviewerPolicy {
    return resolveZaicodeReviewerPolicy(this.readSmartSettings(), workspaceKey);
  }

  /** SRC-049: empty board + nothing running -> the project audits itself. */
  async smartSweep(): Promise<ZaicodeAuditsReport> {
    if (this.smartSweepRunning) return { started: [] };
    const settings = this.readSmartSettings();
    const reviewerAdmits = (workspaceKey: string): boolean =>
      resolveZaicodeReviewerPolicy(settings, workspaceKey).mode !== "off";
    if (!this.smartProjects.some((project) => {
      const policy = resolveZaicodeAutoPolicy(settings, project.workspaceKey);
      return policy.smartMode && reviewerAdmits(project.workspaceKey) && !project.disabled;
    })) return { started: [] };
    // Fresh E2 (SRC-153 R013): the global wave switch gates automatic ADMISSION,
    // not just wave progression. Disabled means Auto Continue / Continue All
    // create zero automatic campaigns and resume zero planned ones -- not even
    // the first wave. Manual admission (panel start/generate/Continue, /a3)
    // never passes through here and is unaffected; running work is untouched.
    if (!settings.autoWaves) return { started: [] };
    if (!settings.runId) {
      ZaicodeAuditService.writeJsonAtomic(this.settingsPath(), { ...settings, runId: randomUUID() });
      return this.smartSweep();
    }
    this.smartSweepRunning = true;
    try {
      const stillEnabled = (workspaceKey?: string) => {
        const current = this.readSmartSettings();
        const policy = workspaceKey ? resolveZaicodeAutoPolicy(current, workspaceKey) : null;
        const reviewerAllows = !workspaceKey ||
          resolveZaicodeReviewerPolicy(current, workspaceKey).mode !== "off";
        return current.autoWaves && current.runId === settings.runId && reviewerAllows &&
          (!policy || policy.smartMode);
      };
      const campaigns = this.loadCampaigns(true);
      const running = await this.runningJobCount();
      const started: string[] = [];
      for (const project of this.smartProjects) {
        // 队列读取期间可以关闭 AUTO/审计；旧快照不能继续创建或恢复任务。
        if (!stillEnabled()) break;
        if (project.disabled) continue;
        if (!stillEnabled(project.workspaceKey)) continue;
        const projectCampaigns = campaigns.filter(
          (campaign) => campaign.workspacePath === project.workspacePath && campaign.smartRunId === settings.runId,
        );
        const cycles = projectCampaigns.length;
        const latest = projectCampaigns[0];
        if (latest?.status === "planned") {
          // A crash or queue failure between generate() and work() leaves a
          // durable plan. Resume that cycle instead of stalling Auto forever.
          const anotherActive = campaigns.some((campaign) =>
            campaign.campaignId !== latest.campaignId &&
            campaign.workspacePath === project.workspacePath &&
            zaicodeAuditCampaignIsActive(campaign));
          if (anotherActive || project.noWorkConfirmed !== true ||
              running + (project.runningSessions ?? 0) > 0 ||
              this.countOpenBoardTickets(project.workspacePath) !== 0) continue;
          if (!stillEnabled(project.workspaceKey)) continue;
          await this.work(latest.campaignId).catch((error) => {
            this.deps.logger?.warn(`ZAICODE audits: could not resume planned A3 for ${project.projectName}`, error);
          });
          continue;
        }
        if (latest) {
          const gate = await this.smartRemediationGate(latest).catch((error) => {
            this.deps.logger?.warn(`ZAICODE audits: remediation reconciliation failed for ${project.projectName}`, error);
            return "stop" as const;
          });
          if (!stillEnabled(project.workspaceKey)) continue;
          if (gate !== "ready") continue;
        }
        if (cycles >= resolveZaicodeAutoPolicy(this.readSmartSettings(), project.workspaceKey).maxCycles) continue;
        if (project.noWorkConfirmed !== true) continue;
        const active = campaigns.find(
          (campaign) => campaign.workspacePath === project.workspacePath && zaicodeAuditCampaignIsActive(campaign),
        );
        const openTickets = this.countOpenBoardTickets(project.workspacePath);
        const decide = shouldStartZaicodeAuditCampaign({
          smartMode: true,
          hasSaipenBoard: openTickets !== null,
          openBoardTickets: openTickets ?? 1,
          runningSessions: running + (project.runningSessions ?? 0),
          activeCampaign: active ?? null,
        });
        if (!decide) continue;
        this.deps.logger?.info?.(`ZAICODE audits: smart mode starting A3 for ${project.projectName}`);
        const campaign = await this.generate(project, settings.runId).then(async (planned) => {
          if (!planned || !stillEnabled(project.workspaceKey)) return planned;
          return this.work(planned.campaignId);
        }).catch((error) => {
          this.deps.logger?.warn(`ZAICODE audits: could not start A3 for ${project.projectName}`, error);
          return null;
        });
        if (campaign) {
          campaigns.push(campaign);
          if (campaign.status !== "planned") started.push(project.workspacePath);
        }
      }
      return { started };
    } finally {
      this.smartSweepRunning = false;
    }
  }

  private loadBatches(): ZaicodeAuditBatch[] {
    const dir = this.batchesDir();
    if (!existsSync(dir)) return [];
    const batches: ZaicodeAuditBatch[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const batch = ZaicodeAuditService.readJson<ZaicodeAuditBatch>(join(dir, entry.name));
      if (batch && batch.schemaVersion === 1) batches.push(batch);
    }
    batches.sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
    return batches;
  }

  private loadBatch(batchId: string): ZaicodeAuditBatch | null {
    const path = this.batchFile(batchId);
    if (!existsSync(path)) return null;
    const batch = ZaicodeAuditService.readJson<ZaicodeAuditBatch>(path);
    if (!batch || batch.schemaVersion !== 1) return null;
    return batch;
  }

  private saveBatch(batch: ZaicodeAuditBatch, expectedRevision?: number): boolean {
    const existing = this.loadBatch(batch.batchId);
    if (existing) {
      if (expectedRevision !== undefined && (existing.lifecycleRevision ?? 0) !== expectedRevision) {
        return false;
      }
      if (existing.status === "cancelled" && batch.status !== "cancelled") {
        batch.status = "cancelled";
        batch.lifecycleRevision = existing.lifecycleRevision;
      } else if (existing.status === "paused" && batch.status !== "paused") {
        if (
          (batch.status === "running" ||
            batch.status === "cancelled" ||
            batch.status === "stopping" ||
            batch.status === "stop_requested" ||
            batch.status === "stop_partial" ||
            batch.status === "stop_failed") &&
          (batch.lifecycleRevision ?? 0) > (existing.lifecycleRevision ?? 0)
        ) {
          // Authorized resume or stop transition
        } else {
          batch.status = "paused";
          batch.lifecycleRevision = existing.lifecycleRevision;
        }
      } else if (
        (existing.status === "stopping" ||
          existing.status === "stop_requested" ||
          existing.status === "stop_partial" ||
          existing.status === "stop_failed") &&
        (batch.status === "running" || batch.status === "paused")
      ) {
        if ((batch.lifecycleRevision ?? 0) <= (existing.lifecycleRevision ?? 0)) {
          batch.status = existing.status;
          batch.lifecycleRevision = existing.lifecycleRevision;
        }
      }
    }
    batch.updatedAt = new Date().toISOString();
    ZaicodeAuditService.writeJsonAtomic(this.batchFile(batch.batchId), batch);
    return true;
  }

  private saveBatchIfChanged(batch: ZaicodeAuditBatch, expectedRevision?: number): boolean {
    const existing = this.loadBatch(batch.batchId);
    if (existing) {
      if (
        existing.status === batch.status &&
        existing.lifecycleRevision === batch.lifecycleRevision &&
        existing.completedAt === batch.completedAt &&
        JSON.stringify(existing.stats) === JSON.stringify(batch.stats) &&
        JSON.stringify(existing.projects) === JSON.stringify(batch.projects) &&
        JSON.stringify(existing.campaignIds) === JSON.stringify(batch.campaignIds) &&
        JSON.stringify(existing.stopDetails) === JSON.stringify(batch.stopDetails)
      ) {
        return false;
      }
    }
    return this.saveBatch(batch, expectedRevision);
  }

  private async reconcileBatch(batch: ZaicodeAuditBatch): Promise<ZaicodeAuditBatch> {
    // 0. Cancelled batches never resurrect work or generate missing campaigns.
    if (batch.status === "cancelled") {
      if (batch.stats && batch.projects.every((p) => p.status !== "pending" && p.status !== "admitting")) {
        return batch;
      }
      for (const p of batch.projects) {
        if (p.status === "pending" || p.status === "admitting") {
          const match = p.campaignId ? this.findCampaign(p.campaignId) : null;
          if (match) {
            p.campaignId = match.campaignId;
            p.status = "admitted";
            if (!batch.campaignIds.includes(match.campaignId)) {
              batch.campaignIds.push(match.campaignId);
            }
          }
        }
      }
      const batchCampaignsForStats = batch.campaignIds.map((id) => this.findCampaign(id)).filter(Boolean) as ZaicodeAuditCampaign[];
      batch.stats = {
        totalProjects: batch.projects.length,
        admittedCount: batch.projects.filter((p) => p.status === "admitted").length,
        queuedCount: batchCampaignsForStats.filter((c) => c.status === "planned").length,
        runningCount: batchCampaignsForStats.filter((c) => c.status === "running").length,
        completedCount: batchCampaignsForStats.filter((c) => c.status === "complete").length,
        blockedCount: batchCampaignsForStats.filter((c) => c.status === "blocked").length,
        cancelledCount: batchCampaignsForStats.filter((c) => c.status === "cancelled").length,
        rejectedCount: batch.projects.filter((p) => p.status === "rejected").length,
      };
      this.saveBatchIfChanged(batch);
      return batch;
    }

    // 0a. Stopping / stop_partial / stop_failed batches: do not generate new work
    if (
      batch.status === "stopping" ||
      batch.status === "stop_requested" ||
      batch.status === "stop_partial" ||
      batch.status === "stop_failed"
    ) {
      for (const p of batch.projects) {
        if (p.status === "pending" || p.status === "admitting") {
          const match = p.campaignId ? this.findCampaign(p.campaignId) : null;
          if (match) {
            p.campaignId = match.campaignId;
            p.status = "admitted";
            if (!batch.campaignIds.includes(match.campaignId)) {
              batch.campaignIds.push(match.campaignId);
            }
          }
        }
      }
      const batchCampaigns = batch.campaignIds.map((id) => this.findCampaign(id)).filter(Boolean) as ZaicodeAuditCampaign[];
      const activeWorkers = (await this.getActiveWorkers()).filter((w) => w.batchId === batch.batchId);
      const stillRunning = batchCampaigns.filter((c) => c.status === "running");

      if (batch.status === "stopping" || batch.status === "stop_requested") {
        const failedCount = batch.stopDetails?.failedCampaignIds?.length ?? 0;
        const stoppedCount = batch.stopDetails?.stoppedCampaignIds?.length ?? 0;
        if (failedCount > 0) {
          batch.status = stoppedCount > 0 ? "stop_partial" : "stop_failed";
        } else if (activeWorkers.length > 0 || stillRunning.length > 0) {
          batch.status = "stopping";
          if (batch.stopDetails) {
            batch.stopDetails.reason =
              activeWorkers.length > 0
                ? `${activeWorkers.length} worker(s) still active`
                : `${stillRunning.length} campaign(s) still active`;
          }
        } else {
          batch.status = "cancelled";
          batch.completedAt = batch.completedAt ?? new Date().toISOString();
        }
      }
      // Note: If batch was already stop_partial or stop_failed, its status is preserved!

      batch.stats = {
        totalProjects: batch.projects.length,
        admittedCount: batch.projects.filter((p) => p.status === "admitted").length,
        queuedCount: batchCampaigns.filter((c) => c.status === "planned").length,
        runningCount: batchCampaigns.filter((c) => c.status === "running").length,
        completedCount: batchCampaigns.filter((c) => c.status === "complete").length,
        blockedCount: batchCampaigns.filter((c) => c.status === "blocked").length,
        cancelledCount: batchCampaigns.filter((c) => c.status === "cancelled").length,
        rejectedCount: batch.projects.filter((p) => p.status === "rejected").length,
      };
      this.saveBatchIfChanged(batch);
      return batch;
    }

    // 0b. Paused batches: separate durable recovery reconciliation from execution admission.
    // PAUSED holds new execution admission. Missing campaigns remain recorded as pending.
    if (batch.status === "paused") {
      for (const p of batch.projects) {
        if (p.status === "pending" || p.status === "admitting") {
          const match = p.campaignId ? this.findCampaign(p.campaignId) : null;
          if (match) {
            p.campaignId = match.campaignId;
            p.status = "admitted";
            if (!batch.campaignIds.includes(match.campaignId)) {
              batch.campaignIds.push(match.campaignId);
            }
          } else if (!p.workspaceKey || !p.workspacePath) {
            p.status = "rejected";
            p.reason = "Missing workspaceKey or workspacePath";
          }
        }
      }
      const batchCampaignsForStats = batch.campaignIds.map((id) => this.findCampaign(id)).filter(Boolean) as ZaicodeAuditCampaign[];
      batch.stats = {
        totalProjects: batch.projects.length,
        admittedCount: batch.projects.filter((p) => p.status === "admitted").length,
        queuedCount: batchCampaignsForStats.filter((c) => c.status === "planned").length,
        runningCount: batchCampaignsForStats.filter((c) => c.status === "running").length,
        completedCount: batchCampaignsForStats.filter((c) => c.status === "complete").length,
        blockedCount: batchCampaignsForStats.filter((c) => c.status === "blocked").length,
        cancelledCount: batchCampaignsForStats.filter((c) => c.status === "cancelled").length,
        rejectedCount: batch.projects.filter((p) => p.status === "rejected").length,
      };
      this.saveBatchIfChanged(batch);
      return batch;
    }

    // 1. Crash recovery for incomplete write-ahead admission when running / admitting
    const incomplete =
      batch.status === "admitting" ||
      batch.projects.some((p) => p.status === "pending" || p.status === "admitting");
    if (incomplete) {
      const allCampaigns = this.loadCampaigns(true);
      const batchCampaignIds = new Set(batch.campaignIds);
      let changed = false;

      for (const p of batch.projects) {
        const durable = this.loadBatch(batch.batchId);
        if (
          durable &&
          (durable.status === "paused" ||
            durable.status === "cancelled" ||
            durable.status === "stopping" ||
            durable.status === "stop_requested" ||
            durable.status === "stop_partial" ||
            durable.status === "stop_failed")
        ) {
          break;
        }

        if (p.status === "pending" || p.status === "admitting") {
          const match = allCampaigns.find(
            (c) =>
              (c.batchId === batch.batchId || (p.campaignId && c.campaignId === p.campaignId)) &&
              c.workspaceKey === p.workspaceKey,
          );
          if (match) {
            p.campaignId = match.campaignId;
            p.status = "admitted";
            batchCampaignIds.add(match.campaignId);
            changed = true;
            if (!batch.planOnly && match.status === "planned") {
              await this.work(match.campaignId);
            }
          } else if (!p.workspaceKey || !p.workspacePath) {
            p.status = "rejected";
            p.reason = "Missing workspaceKey or workspacePath";
            changed = true;
          } else {
            // Reconcile missing campaign
            const campaign = await this.generate(
              {
                workspaceKey: p.workspaceKey,
                workspacePath: p.workspacePath,
                projectName: p.projectName,
              },
              undefined,
              {
                batchId: batch.batchId,
                modelPolicy: batch.modelPolicy,
                batchAutoWaves: batch.autoWaves,
              },
            );

            const durableAfterGen = this.loadBatch(batch.batchId);
            if (
              durableAfterGen &&
              (durableAfterGen.status === "paused" ||
                durableAfterGen.status === "cancelled" ||
                durableAfterGen.status === "stopping" ||
                durableAfterGen.status === "stop_requested" ||
                durableAfterGen.status === "stop_partial" ||
                durableAfterGen.status === "stop_failed")
            ) {
              break;
            }

            if (campaign) {
              p.campaignId = campaign.campaignId;
              p.status = "admitted";
              batchCampaignIds.add(campaign.campaignId);
              changed = true;
              if (!batch.planOnly) {
                await this.work(campaign.campaignId);
              }
            } else {
              p.status = "rejected";
              p.reason = "Campaign generation failed";
              changed = true;
            }
          }
        }
      }
      batch.campaignIds = Array.from(batchCampaignIds);
      if (batch.status === "admitting") {
        const hasUnresolved = batch.projects.some(
          (p) => p.status === "pending" || p.status === "admitting" || p.status === "unresolved",
        );
        batch.status = hasUnresolved ? "blocked" : batch.planOnly ? "planned" : "running";
        changed = true;
      }
      if (changed) {
        this.saveBatch(batch);
      }
    }

    const campaigns = batch.campaignIds.map((id) => this.findCampaign(id)).filter(Boolean) as ZaicodeAuditCampaign[];
    if (campaigns.length === 0 && batch.projects.length === 0) return batch;

    const batchCampaignsForStats = campaigns;
    batch.stats = {
      totalProjects: batch.projects.length,
      admittedCount: batch.projects.filter((p) => p.status === "admitted").length,
      queuedCount: batchCampaignsForStats.filter((c) => c.status === "planned").length,
      runningCount: batchCampaignsForStats.filter((c) => c.status === "running").length,
      completedCount: batchCampaignsForStats.filter((c) => c.status === "complete").length,
      blockedCount: batchCampaignsForStats.filter((c) => c.status === "blocked").length,
      cancelledCount: batchCampaignsForStats.filter((c) => c.status === "cancelled").length,
      rejectedCount: batch.projects.filter((p) => p.status === "rejected").length,
    };

    const anyRunning = campaigns.some((c) => c.status === "running");
    if (anyRunning) {
      if (batch.status !== "running") {
        batch.status = "running";
      }
      this.saveBatchIfChanged(batch);
      return batch;
    }

    const allPlanned = campaigns.length > 0 && campaigns.every((c) => c.status === "planned");
    if (allPlanned && batch.planOnly && batch.status !== "planned") {
      batch.status = "planned";
      this.saveBatchIfChanged(batch);
      return batch;
    }

    // Evaluate terminal status based on all intended project memberships
    const admittedProjects = batch.projects.filter((p) => p.status === "admitted");
    const rejectedProjects = batch.projects.filter((p) => p.status === "rejected");
    const unresolvedProjects = batch.projects.filter(
      (p) => p.status === "pending" || p.status === "admitting" || p.status === "unresolved",
    );

    if (unresolvedProjects.length > 0) {
      if (batch.status !== "blocked" && batch.status !== "admitting") {
        batch.status = "blocked";
        this.saveBatchIfChanged(batch);
      }
      return batch;
    }

    const allAdmittedCampaignsTerminal =
      admittedProjects.length === 0 ||
      (campaigns.length >= admittedProjects.length &&
        campaigns.every((c) => c.status === "complete" || c.status === "blocked" || c.status === "cancelled"));

    if (allAdmittedCampaignsTerminal && (admittedProjects.length > 0 || rejectedProjects.length > 0)) {
      const completedCampaigns = campaigns.filter((c) => c.status === "complete");
      const blockedCampaigns = campaigns.filter((c) => c.status === "blocked");
      const cancelledCampaigns = campaigns.filter((c) => c.status === "cancelled");

      const isComplete =
        admittedProjects.length > 0 &&
        completedCampaigns.length === admittedProjects.length &&
        rejectedProjects.length === 0 &&
        unresolvedProjects.length === 0;

      if (isComplete) {
        if (batch.status !== "complete") {
          batch.status = "complete";
          batch.completedAt = new Date().toISOString();
          this.saveBatchIfChanged(batch);
        }
        return batch;
      }

      const isPartial =
        completedCampaigns.length > 0 &&
        (rejectedProjects.length > 0 ||
          blockedCampaigns.length > 0 ||
          cancelledCampaigns.length > 0 ||
          completedCampaigns.length < admittedProjects.length);

      if (isPartial) {
        if (batch.status !== "partial") {
          batch.status = "partial";
          batch.completedAt = new Date().toISOString();
          this.saveBatchIfChanged(batch);
        }
        return batch;
      }

      if (completedCampaigns.length === 0) {
        if (batch.status !== "blocked") {
          batch.status = "blocked";
          batch.completedAt = new Date().toISOString();
          this.saveBatchIfChanged(batch);
        }
        return batch;
      }
    }

    this.saveBatchIfChanged(batch);
    return batch;
  }

  async listBatches(): Promise<ZaicodeAuditBatch[]> {
    const batches = this.loadBatches();
    return Promise.all(
      batches.map(async (batch) => {
        if (
          (batch.status === "complete" ||
            batch.status === "partial" ||
            batch.status === "cancelled" ||
            batch.status === "stop_partial" ||
            batch.status === "stop_failed") &&
          batch.stats
        ) {
          return batch;
        }
        return this.reconcileBatch(batch);
      }),
    );
  }

  async getBatch(batchId: string): Promise<ZaicodeAuditBatch | null> {
    const path = this.batchFile(batchId);
    if (!existsSync(path)) return null;
    const batch = ZaicodeAuditService.readJson<ZaicodeAuditBatch>(path);
    if (!batch || batch.schemaVersion !== 1) return null;
    return this.reconcileBatch(batch);
  }

  async createBatch(input: {
    requestId?: string;
    projects: { workspaceKey: string; workspacePath: string; projectName: string }[];
    planOnly?: boolean;
    autoWaves?: boolean;
    workerCapacity?: number;
    modelPolicy?: ZaicodeAuditBatchModelPolicy;
    postAuditPolicy?: ZaicodeAuditPostAuditPolicy;
    requestProvenance?: "operator_ui" | "auto" | "api";
  }): Promise<ZaicodeAuditBatchAdmissionResult> {
    const normalizedProjects = (input.projects || [])
      .map((p) => `${p.workspaceKey?.trim()}::${p.workspacePath?.trim()}::${p.projectName?.trim()}`)
      .sort()
      .join("|");
    const sortedKeys = (input.projects || [])
      .map((p) => p.workspaceKey?.trim())
      .filter(Boolean)
      .sort()
      .join(",");
    const resolvedPostAuditPolicy =
      input.postAuditPolicy ??
      (input.requestProvenance === "auto" ? "FIX_WITH_SAIPEN" : "REPORTS_ONLY");
    const modelSignature = JSON.stringify(input.modelPolicy ?? {});
    const contentFingerprint = sha256Of(
      `${normalizedProjects}:${Boolean(input.planOnly)}:${input.workerCapacity ?? 0}:${input.autoWaves ?? true}:${modelSignature}:${resolvedPostAuditPolicy}`,
    );
    const legacyFingerprint = sha256Of(
      `${sortedKeys}:${Boolean(input.planOnly)}:${input.workerCapacity ?? 0}:${input.autoWaves ?? true}:${modelSignature}:${resolvedPostAuditPolicy}`,
    );
    // If caller provided explicit requestId, use it. Otherwise generate fresh unique action ID!
    const requestId =
      input.requestId?.trim() ||
      `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    return this.withBatchAdmission(requestId, async () => {
      // 1. Check if a batch for this requestId already exists (real request idempotency)
      const existingBatches = this.loadBatches();
      const existing = existingBatches.find((b) => b.requestId === requestId);
      if (existing) {
        const hasProjectMismatch =
          input.projects &&
          input.projects.some((inp) => {
            const match = existing.projects.find((ep) => ep.workspaceKey === inp.workspaceKey?.trim());
            return match && match.workspacePath !== inp.workspacePath?.trim();
          });

        if (
          hasProjectMismatch ||
          (existing.contentFingerprint &&
            existing.contentFingerprint !== contentFingerprint &&
            existing.contentFingerprint !== legacyFingerprint)
        ) {
          throw new Error(
            `Request conflict: requestId '${requestId}' already exists with different project content or execution policy`,
          );
        }

        // Reconcile existing batch in place without wiping admissions or campaignIds
        const reconciled = await this.reconcileBatch(existing);
        const admittedCount = reconciled.projects.filter((p) => p.status === "admitted").length;
        const skippedCount = reconciled.projects.filter((p) => p.status === "skipped").length;
        const duplicateCount = reconciled.projects.filter((p) => p.status === "duplicate").length;
        const rejectedCount = reconciled.projects.filter((p) => p.status === "rejected").length;
        const pendingCount = reconciled.projects.filter((p) => p.status === "pending").length;
        const unresolvedCount = reconciled.projects.filter((p) => p.status === "unresolved").length;
        return {
          batch: reconciled,
          admittedCount,
          skippedCount,
          duplicateCount,
          rejectedCount,
          pendingCount,
          unresolvedCount,
        };
      }

      const now = new Date().toISOString();
      const batchId = createZaicodeAuditBatchId();
      const capacity = input.workerCapacity ?? ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT;
      const seenKeys = new Set<string>();
      const campaignIds: string[] = [];

      // 2. Write-ahead admission intent: persist complete intended project membership first
      mkdirSync(this.batchesDir(), { recursive: true });
      const admissions: ZaicodeAuditBatchProjectAdmission[] = (input.projects || []).map((p) => ({
        workspaceKey: p.workspaceKey?.trim() || "",
        workspacePath: p.workspacePath?.trim() || "",
        projectName: p.projectName?.trim() || "Unknown",
        campaignId: null,
        status: "pending",
      }));

      const batch: ZaicodeAuditBatch = {
        schemaVersion: 1,
        batchId,
        requestId,
        contentFingerprint,
        lifecycleRevision: 1,
        operatorActionId: requestId,
        createdAt: now,
        updatedAt: now,
        requestProvenance: input.requestProvenance ?? "operator_ui",
        profileId: ZAICODE_AUDIT_PROFILE.id,
        profileVersion: ZAICODE_AUDIT_PROFILE.version,
        manifestHash: zaicodeAuditProfileManifestHash(),
        planOnly: Boolean(input.planOnly),
        autoWaves: input.autoWaves ?? true,
        postAuditPolicy: resolvedPostAuditPolicy,
        workerCapacity: capacity,
        modelPolicy: input.modelPolicy ?? {},
        projects: admissions,
        campaignIds,
        status: "admitting",
        startedAt: input.planOnly ? null : now,
      };
      this.saveBatch(batch);

      let admittedCount = 0;
      let skippedCount = 0;
      let duplicateCount = 0;
      let rejectedCount = 0;

      for (const admission of batch.projects) {
        const durable = this.loadBatch(batchId);
        if (durable && (durable.status === "paused" || durable.status === "cancelled")) {
          break;
        }

        const key = admission.workspaceKey;
        if (!key || !admission.workspacePath) {
          admission.status = "rejected";
          admission.reason = "Missing workspaceKey or workspacePath";
          rejectedCount++;
          this.saveBatch(batch);
          continue;
        }

        if (seenKeys.has(key)) {
          admission.status = "duplicate";
          admission.reason = "Duplicate project in batch";
          duplicateCount++;
          this.saveBatch(batch);
          continue;
        }
        seenKeys.add(key);

        admission.status = "admitting";
        this.saveBatch(batch);

        const activeCampaign = this.loadCampaigns(true).find(
          (c) => c.workspaceKey === key && zaicodeAuditCampaignIsActive(c),
        );
        if (activeCampaign) {
          admission.status = "skipped";
          admission.campaignId = activeCampaign.campaignId;
          admission.reason = "Active campaign already in progress";
          skippedCount++;
          this.saveBatch(batch);
          continue;
        }

        const campaign = await this.generate(
          {
            workspaceKey: key,
            workspacePath: admission.workspacePath,
            projectName: admission.projectName,
          },
          undefined,
          {
            batchId,
            modelPolicy: input.modelPolicy,
            batchAutoWaves: input.autoWaves,
            postAuditPolicy: resolvedPostAuditPolicy,
          },
        );

        if (!campaign) {
          admission.status = "rejected";
          admission.reason = "Campaign generation failed";
          rejectedCount++;
          this.saveBatch(batch);
          continue;
        }

        const durableAfterGen = this.loadBatch(batchId);
        if (durableAfterGen && (durableAfterGen.status === "paused" || durableAfterGen.status === "cancelled")) {
          admission.campaignId = campaign.campaignId;
          admission.status = "admitted";
          if (!durableAfterGen.campaignIds.includes(campaign.campaignId)) {
            durableAfterGen.campaignIds.push(campaign.campaignId);
          }
          const pInDurable = durableAfterGen.projects.find((p) => p.workspaceKey === key);
          if (pInDurable) {
            pInDurable.campaignId = campaign.campaignId;
            pInDurable.status = "admitted";
          }
          this.saveBatch(durableAfterGen);
          break;
        }

        admission.campaignId = campaign.campaignId;
        admission.status = "admitted";
        if (!campaignIds.includes(campaign.campaignId)) {
          campaignIds.push(campaign.campaignId);
        }
        admittedCount++;
        batch.campaignIds = [...campaignIds];
        this.saveBatch(batch);

        if (!input.planOnly) {
          await this.work(campaign.campaignId);
        }
      }

      const finalDurable = this.loadBatch(batchId);
      if (finalDurable && (finalDurable.status === "paused" || finalDurable.status === "cancelled")) {
        return {
          batch: finalDurable,
          admittedCount: finalDurable.projects.filter((p) => p.status === "admitted").length,
          skippedCount: finalDurable.projects.filter((p) => p.status === "skipped").length,
          duplicateCount: finalDurable.projects.filter((p) => p.status === "duplicate").length,
          rejectedCount: finalDurable.projects.filter((p) => p.status === "rejected").length,
          pendingCount: finalDurable.projects.filter((p) => p.status === "pending").length,
          unresolvedCount: finalDurable.projects.filter((p) => p.status === "unresolved").length,
        };
      }

      const hasPendingOrUnresolved = batch.projects.some(
        (p) => p.status === "pending" || p.status === "admitting" || p.status === "unresolved",
      );
      batch.status = hasPendingOrUnresolved ? "blocked" : input.planOnly ? "planned" : "running";
      batch.updatedAt = new Date().toISOString();

      const allCampaignsForStats = this.loadCampaigns(true);
      const batchCampaignsForStats = allCampaignsForStats.filter(
        (c) => batch.campaignIds.includes(c.campaignId) || (c.batchId && c.batchId === batch.batchId),
      );
      batch.stats = {
        totalProjects: batch.projects.length,
        admittedCount: batch.projects.filter((p) => p.status === "admitted").length,
        queuedCount: batchCampaignsForStats.filter((c) => c.status === "planned").length,
        runningCount: batchCampaignsForStats.filter((c) => c.status === "running").length,
        completedCount: batchCampaignsForStats.filter((c) => c.status === "complete").length,
        blockedCount: batchCampaignsForStats.filter((c) => c.status === "blocked").length,
        cancelledCount: batchCampaignsForStats.filter((c) => c.status === "cancelled").length,
        rejectedCount: batch.projects.filter((p) => p.status === "rejected").length,
      };

      this.saveBatch(batch);

      const durableBeforePump = this.loadBatch(batchId);
      if (durableBeforePump && (durableBeforePump.status === "paused" || durableBeforePump.status === "cancelled")) {
        return {
          batch: durableBeforePump,
          admittedCount: durableBeforePump.projects.filter((p) => p.status === "admitted").length,
          skippedCount: durableBeforePump.projects.filter((p) => p.status === "skipped").length,
          duplicateCount: durableBeforePump.projects.filter((p) => p.status === "duplicate").length,
          rejectedCount: durableBeforePump.projects.filter((p) => p.status === "rejected").length,
          pendingCount: durableBeforePump.projects.filter((p) => p.status === "pending").length,
          unresolvedCount: durableBeforePump.projects.filter((p) => p.status === "unresolved").length,
        };
      }

      if (!input.planOnly) {
        await this.deps.jobService.pumpAll?.();
      }

      return {
        batch,
        admittedCount,
        skippedCount,
        duplicateCount,
        rejectedCount,
        pendingCount: batch.projects.filter((p) => p.status === "pending").length,
        unresolvedCount: batch.projects.filter((p) => p.status === "unresolved").length,
      };
    });
  }

  async pauseBatch(batchId: string, actionId?: string): Promise<ZaicodeAuditBatch | null> {
    const batch = this.loadBatch(batchId);
    if (!batch) return null;
    if (
      batch.status === "cancelled" ||
      batch.status === "stopping" ||
      batch.status === "stop_requested" ||
      batch.status === "stop_partial" ||
      batch.status === "stop_failed"
    ) {
      return batch;
    }
    batch.lifecycleRevision = (batch.lifecycleRevision ?? 0) + 1;
    batch.operatorActionId = actionId ?? `op-pause-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    batch.status = "paused";
    this.saveBatch(batch);
    return batch;
  }

  async resumeBatch(batchId: string, actionId?: string): Promise<ZaicodeAuditBatch | null> {
    const batch = this.loadBatch(batchId);
    if (!batch) return null;
    if (
      batch.status === "cancelled" ||
      batch.status === "stopping" ||
      batch.status === "stop_requested" ||
      batch.status === "stop_partial" ||
      batch.status === "stop_failed"
    ) {
      return batch;
    }
    if (batch.status === "running") return batch;

    const nextRevision = (batch.lifecycleRevision ?? 0) + 1;
    batch.lifecycleRevision = nextRevision;
    batch.operatorActionId = actionId ?? `op-resume-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    batch.status = "running";
    this.saveBatch(batch);

    const targetRevision = nextRevision;

    for (const p of batch.projects) {
      const currentBefore = this.loadBatch(batchId);
      if (!currentBefore || currentBefore.lifecycleRevision !== targetRevision || currentBefore.status !== "running") {
        return currentBefore;
      }

      if (p.status === "pending" || p.status === "admitting") {
        const campaign = await this.generate(
          {
            workspaceKey: p.workspaceKey,
            workspacePath: p.workspacePath,
            projectName: p.projectName,
          },
          undefined,
          {
            batchId: batch.batchId,
            modelPolicy: batch.modelPolicy,
            batchAutoWaves: batch.autoWaves,
            postAuditPolicy: batch.postAuditPolicy,
          },
        );

        const currentAfterGen = this.loadBatch(batchId);
        if (!currentAfterGen || currentAfterGen.lifecycleRevision !== targetRevision || currentAfterGen.status !== "running") {
          return currentAfterGen;
        }

        const projectInCurrent = currentAfterGen.projects.find((cp) => cp.workspaceKey === p.workspaceKey) ?? p;
        if (campaign) {
          projectInCurrent.campaignId = campaign.campaignId;
          projectInCurrent.status = "admitted";
          if (!currentAfterGen.campaignIds.includes(campaign.campaignId)) {
            currentAfterGen.campaignIds.push(campaign.campaignId);
          }
          this.saveBatch(currentAfterGen, targetRevision);

          if (!currentAfterGen.planOnly) {
            await this.work(campaign.campaignId);
          }
        } else {
          projectInCurrent.status = "rejected";
          projectInCurrent.reason = "Campaign generation failed";
          this.saveBatch(currentAfterGen, targetRevision);
        }

        const currentAfterWork = this.loadBatch(batchId);
        if (!currentAfterWork || currentAfterWork.lifecycleRevision !== targetRevision || currentAfterWork.status !== "running") {
          return currentAfterWork;
        }
      }
    }

    const currentBeforePlanned = this.loadBatch(batchId);
    if (!currentBeforePlanned || currentBeforePlanned.lifecycleRevision !== targetRevision || currentBeforePlanned.status !== "running") {
      return currentBeforePlanned;
    }

    for (const campaignId of currentBeforePlanned.campaignIds) {
      const current = this.loadBatch(batchId);
      if (!current || current.lifecycleRevision !== targetRevision || current.status !== "running") {
        return current;
      }
      const campaign = this.findCampaign(campaignId);
      if (campaign && campaign.status === "planned") {
        await this.work(campaignId);
      }
    }

    const currentBeforePump = this.loadBatch(batchId);
    if (!currentBeforePump || currentBeforePump.lifecycleRevision !== targetRevision || currentBeforePump.status !== "running") {
      return currentBeforePump;
    }

    await this.deps.jobService.pumpAll?.();
    return this.getBatch(batchId);
  }

  async stopBatch(batchId: string, actionId?: string): Promise<ZaicodeAuditBatch | null> {
    const batch = this.loadBatch(batchId);
    if (!batch) return null;
    if (batch.status === "cancelled") return batch;

    const nextRevision = (batch.lifecycleRevision ?? 0) + 1;
    batch.lifecycleRevision = nextRevision;
    batch.operatorActionId = actionId ?? `op-stop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    batch.status = "stopping";
    this.saveBatch(batch);

    const stoppedCampaignIds: string[] = [];
    const failedCampaignIds: string[] = [];

    const targetCampaignIds = new Set<string>(batch.campaignIds);
    for (const p of batch.projects) {
      if (p.campaignId) targetCampaignIds.add(p.campaignId);
    }
    const allKnownCampaigns = this.loadCampaigns(true);
    for (const c of allKnownCampaigns) {
      if (c.batchId && c.batchId === batchId) {
        targetCampaignIds.add(c.campaignId);
      }
    }

    for (const campaignId of targetCampaignIds) {
      const current = this.loadBatch(batchId);
      if (!current || current.lifecycleRevision !== nextRevision) {
        return current;
      }
      const res = await this.cancel(campaignId);
      if (!res || (res.status !== "cancelled" && res.status !== "complete")) {
        failedCampaignIds.push(campaignId);
      } else {
        stoppedCampaignIds.push(campaignId);
      }
    }

    const currentAfterStops = this.loadBatch(batchId);
    if (!currentAfterStops || currentAfterStops.lifecycleRevision !== nextRevision) {
      return currentAfterStops;
    }

    const allCampaignsAfter = this.loadCampaigns(true);
    const owned = allCampaignsAfter.filter(
      (c) => targetCampaignIds.has(c.campaignId) || (c.batchId && c.batchId === batchId),
    );
    const stillActive = owned.filter((c) => c.status === "running" || zaicodeAuditCampaignIsActive(c));
    const activeWorkers = await this.getActiveWorkers();
    const batchWorkers = activeWorkers.filter((w) => w.batchId === batchId);

    currentAfterStops.stopDetails = {
      stoppedCampaignIds,
      failedCampaignIds,
      reason:
        batchWorkers.length > 0
          ? `${batchWorkers.length} worker(s) still active`
          : stillActive.length > 0
            ? `${stillActive.length} campaign(s) still active`
            : undefined,
    };

    if (failedCampaignIds.length > 0) {
      if (stoppedCampaignIds.length > 0) {
        currentAfterStops.status = "stop_partial";
      } else {
        currentAfterStops.status = "stop_failed";
      }
    } else if (batchWorkers.length > 0 || stillActive.length > 0) {
      currentAfterStops.status = "stopping";
    } else {
      currentAfterStops.status = "cancelled";
      currentAfterStops.completedAt = new Date().toISOString();
    }

    const batchCampaignsForStats = allCampaignsAfter.filter(
      (c) => currentAfterStops.campaignIds.includes(c.campaignId) || (c.batchId && c.batchId === batchId),
    );
    currentAfterStops.stats = {
      totalProjects: currentAfterStops.projects.length,
      admittedCount: currentAfterStops.projects.filter((p) => p.status === "admitted").length,
      queuedCount: batchCampaignsForStats.filter((c) => c.status === "planned").length,
      runningCount: batchCampaignsForStats.filter((c) => c.status === "running").length,
      completedCount: batchCampaignsForStats.filter((c) => c.status === "complete").length,
      blockedCount: batchCampaignsForStats.filter((c) => c.status === "blocked").length,
      cancelledCount: batchCampaignsForStats.filter((c) => c.status === "cancelled").length,
      rejectedCount: currentAfterStops.projects.filter((p) => p.status === "rejected").length,
    };

    this.saveBatch(currentAfterStops);
    return this.loadBatch(batchId) ?? currentAfterStops;
  }

  async retryBatch(
    batchId: string,
    mode: "all_failed" | "blocked_only" = "blocked_only",
    actionId?: string,
  ): Promise<ZaicodeAuditBatch | null> {
    const batch = this.loadBatch(batchId);
    if (!batch) return null;
    if (
      batch.status === "cancelled" ||
      batch.status === "stopping" ||
      batch.status === "stop_requested"
    ) {
      return batch;
    }

    const nextRevision = (batch.lifecycleRevision ?? 0) + 1;
    batch.lifecycleRevision = nextRevision;
    batch.operatorActionId = actionId ?? `op-retry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    batch.status = "running";
    this.saveBatch(batch);

    const targetRevision = nextRevision;

    for (const campaignId of batch.campaignIds) {
      const current = this.loadBatch(batchId);
      if (!current || current.lifecycleRevision !== targetRevision || current.status !== "running") {
        return current;
      }
      const campaign = this.findCampaign(campaignId);
      if (!campaign) continue;
      if (campaign.status === "blocked" || (mode === "all_failed" && campaign.status === "cancelled")) {
        await this.retry(campaignId);
      }
    }

    const currentBeforePump = this.loadBatch(batchId);
    if (!currentBeforePump || currentBeforePump.lifecycleRevision !== targetRevision || currentBeforePump.status !== "running") {
      return currentBeforePump;
    }

    await this.deps.jobService.pumpAll?.();
    return this.getBatch(batchId);
  }

  async getActiveWorkers(): Promise<ZaicodeAuditWorker[]> {
    let runningJobs: ZaicodeJob[] = [];
    try {
      const listRes = await this.deps.jobService.list({ status: "running" });
      runningJobs = listRes.jobs;
    } catch (error) {
      this.deps.logger?.warn("ZAICODE audits: failed to list running jobs for active workers", error);
      return [];
    }

    const workers: ZaicodeAuditWorker[] = [];
    for (const job of runningJobs) {
      const meta =
        job.auditMetadata ??
        (() => {
          const match = /\[([a-zA-Z0-9_-]+)#(\d+)\]/.exec(job.title);
          return match?.[1]
            ? {
                campaignId: match[1],
                waveId: "core",
                attempt: parseInt(match[2] ?? "1", 10) || 1,
                batchId: undefined,
              }
            : null;
        })();
      if (!meta?.campaignId) continue;

      try {
        const agent = await this.deps.agentService.get(job.agentId).catch(() => null);
        const model =
          formatZaicodeModelLabel(job.actualModelSelection) ||
          formatZaicodeModelLabel(agent?.modelSelection, agent) ||
          "default";
        const provider =
          job.actualModelSelection?.providerId ??
          agent?.providerRef ??
          agent?.modelSelection?.providerId ??
          "builtin";

        const titleMatch = / — (.*) \[/.exec(job.title);
        const projectName = titleMatch?.[1] ? titleMatch[1].trim() : job.workspaceKey;
        const waveId = (meta.waveId ?? "core") as "core" | "second" | "performance";
        const waveOrdinal = waveId === "second" ? 2 : waveId === "performance" ? 3 : 1;
        const generation = ("generation" in meta ? meta.generation : undefined) ?? (meta.attempt ?? (job.attempt || 1));

        workers.push({
          workerId: `worker-${job.id}-${job.runId ?? "0"}`,
          runId: job.runId ?? "",
          sessionId: job.sessionId ?? "",
          projectKey: job.workspaceKey,
          projectName,
          waveId,
          waveOrdinal,
          model,
          provider,
          startedAt: job.startedAt ? Number(job.startedAt) : Date.now(),
          lastHeartbeatAt: job.heartbeatAt ? Number(job.heartbeatAt) : Date.now(),
          status: "running",
          jobId: job.id,
          attempt: job.attempt,
          batchId: meta.batchId ? String(meta.batchId) : null,
          campaignId: meta.campaignId,
          generation,
        });
      } catch (error) {
        this.deps.logger?.warn(`ZAICODE audits: failed to project worker for job ${job.id}`, error);
      }
    }
    return workers;
  }

  dispose(): void {
    this.writeLocks.clear();
  }
}

export type { ZaicodeAuditCampaignWaveState };
