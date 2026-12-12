import { create } from "zustand";
import type { IZaicodeAuditService, IZaicodeJobService } from "@zcode/services";
import type {
  ZaicodeAuditBatch,
  ZaicodeAuditBatchAdmissionResult,
  ZaicodeAuditBatchModelPolicy,
  ZaicodeAuditCampaign,
  ZaicodeAuditPostAuditPolicy,
  ZaicodeAuditWorker,
  ZaicodeAuditorView,
  ZaicodeAutoPolicy,
  ZaicodeAutoProjects,
  ZaicodeReviewerEnabledMode,
  ZaicodeReviewerMode,
} from "@zcode/shared";
import { ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT, zaicodeAuditCampaignIsActive } from "@zcode/shared";
import { logger } from "@/logger.js";
import { zaicodeActiveText } from "@/i18n/activeText.js";
import { playZaicodeSound } from "./zaicodeSoundBus.js";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";

/**
 * ZAICODE A3 audits, renderer side (T-66, SRC-049). The truth lives in the
 * durable queue behind IZaicodeAuditService; this store only mirrors it for the
 * panel and the workspace-bar badge, so a wave is a real queue job (AUDAPACK's
 * mechanism) and never a prompt pasted into chat.
 */

export interface ZaicodeAuditProject {
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
}

export type ZaicodeAuditSyncState =
  | "LOADING"
  | "CURRENT"
  | "STALE"
  | "PARTIAL"
  | "HOST_UNAVAILABLE"
  | "RECONCILING";

interface ZaicodeAuditStoreState {
  campaigns: ZaicodeAuditCampaign[];
  batches: ZaicodeAuditBatch[];
  activeWorkers: ZaicodeAuditWorker[];
  globalConcurrency: number;
  /** SRC-060: the agent that runs audit waves (null until the first audit makes one). */
  auditor: ZaicodeAuditorView | null;
  smartMode: boolean;
  autoProjects: ZaicodeAutoProjects;
  policySaving: boolean;
  autoAudits: boolean;
  /** T-737: explicit global Reviewer mode; null keeps the legacy autoAudits rung. */
  reviewerMode: ZaicodeReviewerMode | null;
  reviewerLastEnabledMode: ZaicodeReviewerEnabledMode | null;
  /** T-628: automatic SubSAIPEN collect; independent of smartMode, default OFF. */
  autoCollect: boolean;
  maxCycles: number;
  runId: string | null;
  /** SRC-151:R008: the global "generate the next wave by itself" switch. */
  autoWaves: boolean;
  loading: boolean;
  syncState: ZaicodeAuditSyncState;
  generation: number;
  error: string | null;
  refresh: (
    audits: IZaicodeAuditService,
    jobs?: IZaicodeJobService,
    options?: { force?: boolean },
  ) => Promise<void>;
  createBatch: (
    audits: IZaicodeAuditService,
    input: {
      requestId?: string;
      projects: ZaicodeAuditProject[];
      planOnly?: boolean;
      autoWaves?: boolean;
      workerCapacity?: number;
      modelPolicy?: ZaicodeAuditBatchModelPolicy;
      /**
       * The operator's explicit post-audit choice. Omitted means REPORTS_ONLY:
       * the safe default is that a finished audit is a report, not permission to
       * start editing the project.
       */
      postAuditPolicy?: ZaicodeAuditPostAuditPolicy;
    },
  ) => Promise<ZaicodeAuditBatchAdmissionResult | null>;
  pauseBatch: (audits: IZaicodeAuditService, batchId: string) => Promise<ZaicodeAuditBatch | null>;
  resumeBatch: (audits: IZaicodeAuditService, batchId: string) => Promise<ZaicodeAuditBatch | null>;
  stopBatch: (audits: IZaicodeAuditService, batchId: string) => Promise<ZaicodeAuditBatch | null>;
  retryBatch: (
    audits: IZaicodeAuditService,
    batchId: string,
    mode?: "all_failed" | "blocked_only",
  ) => Promise<ZaicodeAuditBatch | null>;
  setGlobalConcurrency: (jobs: IZaicodeJobService, limit: number) => Promise<void>;
  generate: (audits: IZaicodeAuditService, project: ZaicodeAuditProject) => Promise<void>;
  work: (audits: IZaicodeAuditService, campaignId: string) => Promise<void>;
  start: (audits: IZaicodeAuditService, project: ZaicodeAuditProject) => Promise<void>;
  retry: (audits: IZaicodeAuditService, campaignId: string) => Promise<void>;
  cancel: (audits: IZaicodeAuditService, campaignId: string) => Promise<void>;
  archive: (audits: IZaicodeAuditService, campaignId: string) => Promise<void>;
  /** Hand the exact combined artifact to the next implementation task. */
  fixWithSaipen: (audits: IZaicodeAuditService, campaignId: string) => Promise<void>;
  setSmartMode: (audits: IZaicodeAuditService, enabled: boolean) => Promise<void>;
  setProjectAutoSettings: (audits: IZaicodeAuditService, workspaceKey: string, patch: Partial<ZaicodeAutoPolicy> | null) => Promise<void>;
  /** T-737: OFF/ADVISORY/AUTO for one project (or global when no key). */
  setReviewerMode: (audits: IZaicodeAuditService, mode: ZaicodeReviewerMode | null, workspaceKey?: string) => Promise<void>;
  setAutoAudits: (audits: IZaicodeAuditService, enabled: boolean) => Promise<void>;
  setAutoCollect: (audits: IZaicodeAuditService, enabled: boolean) => Promise<void>;
  /** SRC-151:R008: turn automatic wave generation on or off for every audit. */
  setAutoWaves: (audits: IZaicodeAuditService, enabled: boolean) => Promise<void>;
  setMaxCycles: (audits: IZaicodeAuditService, maxCycles: number) => Promise<void>;
  campaignsFor: (workspacePath: string) => ZaicodeAuditCampaign[];
  activeCountFor: (workspacePath: string) => number;
}

export interface ZaicodeAuditProgress {
  /** Aggregate across every nonterminal campaign (kept for existing callers). */
  complete: number;
  total: number;
  campaigns: number;
  /**
   * SAIHANDOFF-5 §8/§14: the CURRENT campaign's own waves. Two nonterminal
   * three-wave campaigns must never read as `A3 2/6` on a row whose iteration
   * is one Quick3; the chip shows this pair and names the extra campaign count
   * separately.
   */
  currentComplete: number;
  currentTotal: number;
  /** Nonterminal campaigns other than the current one. */
  otherCampaigns: number;
}

/**
 * SRC-116 TRACK A: the mirror grew for the whole session -- every campaign the service ever
 * returned, each carrying its full wave list -- and every sidebar row rescanned the whole array
 * on every render. Over a 9-hour autonomous run that is thousands of retained objects and an
 * O(rows x campaigns x waves) render cost, which is what a frame-rate collapse looks like.
 *
 * Bounded here, not deleted: the durable queue behind IZaicodeAuditService still holds every
 * campaign. Active campaigns are never dropped -- a running wave must keep its badge.
 */
export const ZAICODE_AUDIT_HISTORY_LIMIT = 30;

export function boundZaicodeAuditCampaigns(
  campaigns: readonly ZaicodeAuditCampaign[],
  limit: number = ZAICODE_AUDIT_HISTORY_LIMIT,
): ZaicodeAuditCampaign[] {
  const active: ZaicodeAuditCampaign[] = [];
  const finished: ZaicodeAuditCampaign[] = [];
  for (const campaign of campaigns) {
    (zaicodeAuditCampaignIsActive(campaign) ? active : finished).push(campaign);
  }
  if (finished.length <= limit) return [...active, ...finished];
  finished.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return [...active, ...finished.slice(0, limit)];
}

/**
 * T-647 / SAIHANDOFF-33 §14: which Director campaign a Quick3 audit belongs to.
 *
 * The audit campaign carries no parent column, but its frozen Director prompt
 * names the autopilot id ("Autopilot campaign: <id>") -- that prompt is the
 * evidence the wave actually received. Reading it here ties the badge to the
 * canonical owner instead of guessing from a timestamp.
 */
export function zaicodeAuditCampaignDirectorOwner(
  campaign: Pick<ZaicodeAuditCampaign, "directorPrompt">,
): string | null {
  const text = campaign.directorPrompt?.text;
  if (typeof text !== "string") return null;
  const match = /^Autopilot campaign:\s*([0-9a-zA-Z-]{8,})$/m.exec(text);
  return match ? match[1]! : null;
}

/** Visible project-row progress for every non-terminal A3 campaign. */
export function zaicodeAuditProgressFor(
  campaigns: readonly ZaicodeAuditCampaign[],
  workspacePath: string,
  options?: { directorOwnerIds?: readonly string[] },
): ZaicodeAuditProgress | null {
  const active = campaigns.filter(
    (campaign) =>
      campaign.workspacePath === workspacePath && zaicodeAuditCampaignIsActive(campaign),
  );
  if (active.length === 0) return null;
  // The current campaign is the one that started last; ties fall back to the
  // later creation time. Aggregates stay available, but the chip prefers this
  // pair so a row can never claim six waves for a three-wave iteration.
  const stamp = (campaign: ZaicodeAuditCampaign) => campaign.startedAt ?? campaign.createdAt ?? "";
  // §14: a newest-timestamp guess does not prove canonical ownership. When the
  // caller knows the live Director autopilot ids, the audit whose frozen prompt
  // names one of them owns the row; the timestamp only breaks ties inside that.
  const ownerIds = new Set(options?.directorOwnerIds ?? []);
  const owned =
    ownerIds.size > 0
      ? active.filter((campaign) => {
          const owner = zaicodeAuditCampaignDirectorOwner(campaign);
          return owner !== null && ownerIds.has(owner);
        })
      : [];
  const pool = owned.length > 0 ? owned : active;
  const current = [...pool].sort((left, right) => stamp(right).localeCompare(stamp(left)))[0]!;
  return {
    complete: active.reduce(
      (count, campaign) =>
        count + campaign.waves.filter((wave) => wave.status === "complete").length,
      0,
    ),
    total: active.reduce((count, campaign) => count + campaign.waves.length, 0),
    campaigns: active.length,
    currentComplete: current.waves.filter((wave) => wave.status === "complete").length,
    currentTotal: current.waves.length,
    otherCampaigns: active.length - 1,
  };
}

/**
 * SRC-060: what happened between two readings of the campaigns, as sound
 * cues: a wave finished, a campaign finished or stopped. The first reading
 * (no previous list) is silent.
 */
export function zaicodeAuditTransitions(
  previous: readonly ZaicodeAuditCampaign[] | null,
  next: readonly ZaicodeAuditCampaign[],
): ("audit.waveDone" | "audit.complete" | "audit.blocked")[] {
  if (!previous) return [];
  const before = new Map(previous.map((campaign) => [campaign.campaignId, campaign]));
  const cues = new Set<"audit.waveDone" | "audit.complete" | "audit.blocked">();
  for (const campaign of next) {
    const old = before.get(campaign.campaignId);
    if (!old) continue;
    if (campaign.status === "complete" && old.status !== "complete") cues.add("audit.complete");
    else if (campaign.status === "blocked" && old.status !== "blocked") cues.add("audit.blocked");
    else {
      const doneBefore = old.waves.filter((wave) => wave.status === "complete").length;
      const doneNow = campaign.waves.filter((wave) => wave.status === "complete").length;
      if (doneNow > doneBefore) cues.add("audit.waveDone");
    }
  }
  return [...cues];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const useZaicodeAuditStore = create<ZaicodeAuditStoreState>((set, get) => {
  const after = async <T>(
    audits: IZaicodeAuditService,
    action: () => Promise<T>,
  ): Promise<T> => {
    try {
      const result = await action();
      await get().refresh(audits, undefined, { force: true });
      return result;
    } catch (error) {
      logger.error("[zaicode-audits] action failed", { error: describeError(error) });
      set({ error: describeError(error) });
      throw error;
    }
  };

  let lastSeen: ZaicodeAuditCampaign[] | null = null;
  let currentGeneration = 0;
  let inFlightRefresh: Promise<void> | null = null;
  let lastTrustedSnapshot: {
    campaigns: ZaicodeAuditCampaign[];
    batches: ZaicodeAuditBatch[];
    activeWorkers: ZaicodeAuditWorker[];
    globalConcurrency: number;
    auditor: ZaicodeAuditorView | null;
    smartMode: boolean;
    autoProjects: ZaicodeAutoProjects;
    autoAudits: boolean;
    reviewerMode: ZaicodeReviewerMode | null;
    reviewerLastEnabledMode: ZaicodeReviewerEnabledMode | null;
    autoCollect: boolean;
    maxCycles: number;
    runId: string | null;
    autoWaves: boolean;
  } | null = null;

  // A policy write is best-effort: the panel fires it from a toggle handler with
  // `void`, so a rethrow would surface as an unhandled rejection and leave the
  // operator with a switch that silently snapped back. `after` already records
  // the failure in `error` and skips the refresh, so the last trusted policy
  // survives and the panel can show the actual reason.
  const policyAfter = async <T>(audits: IZaicodeAuditService, action: () => Promise<T>): Promise<T | undefined> => {
    if (get().policySaving) return undefined;
    set({ policySaving: true, error: null });
    try {
      return await after(audits, action);
    } catch {
      return undefined;
    } finally {
      set({ policySaving: false });
    }
  };
  return {
    campaigns: [],
    batches: [],
    activeWorkers: [],
    globalConcurrency: ZAICODE_JOB_GLOBAL_CONCURRENCY_DEFAULT,
    auditor: null,
    smartMode: false,
    autoProjects: {},
    policySaving: false,
    autoAudits: true,
    reviewerMode: null,
    reviewerLastEnabledMode: null,
    autoCollect: false,
    maxCycles: 10,
    runId: null,
    autoWaves: true,
    loading: false,
    syncState: "LOADING",
    generation: 0,
    error: null,

    refresh: async (audits, jobs, options) => {
      if (inFlightRefresh) {
        if (!options?.force) return inFlightRefresh;
        // A policy write just landed. The read already in flight may have
        // collected the pre-write snapshot, and shipping it would show the
        // operator the old switch position as if the save had been undone.
        try {
          await inFlightRefresh;
        } catch {
          // The failed read already reported itself; this read is the repair.
        }
      }
      const thisGen = ++currentGeneration;
      const executeRefresh = async () => {
        set({ loading: true });
        try {
          // A host that lacks one of these probes throws synchronously, which
          // would abort the whole refresh and keep the last mirrored policy
          // hidden. Each read is settled on its own so the state part survives.
          const settle = <T,>(read: () => Promise<T>): Promise<T> =>
            Promise.resolve().then(read);
          const [stateRes, batchesRes, workersRes, jobsRes] = await Promise.allSettled([
            settle(() => audits.getState()),
            settle(() => audits.listBatches()),
            settle(() => audits.getActiveWorkers()),
            jobs
              ? settle(() => jobs.getGlobalConcurrency())
              : Promise.resolve(get().globalConcurrency),
          ]);

          if (thisGen < currentGeneration) {
            return;
          }

          if (stateRes.status === "rejected") {
            const err = describeError(stateRes.reason);
            logger.error("[zaicode-audits] host unavailable", { error: err });
            set({
              loading: false,
              syncState: lastTrustedSnapshot ? "STALE" : "HOST_UNAVAILABLE",
              error: zaicodeActiveText("zaicode.auditStore.hostUnavailableToast", { error: err }),
            });
            return;
          }

          const state = stateRes.value;
          const batchesFailed = batchesRes.status === "rejected";
          const workersFailed = workersRes.status === "rejected";

          if (batchesFailed || workersFailed) {
            const failedReason = batchesFailed
              ? (batchesRes as PromiseRejectedResult).reason
              : (workersRes as PromiseRejectedResult).reason;
            const err = describeError(failedReason);
            logger.warn("[zaicode-audits] partial refresh failure", { error: err });
            const batches = !batchesFailed
              ? batchesRes.value
              : (lastTrustedSnapshot?.batches ?? get().batches);
            const activeWorkers = !workersFailed
              ? workersRes.value
              : (lastTrustedSnapshot?.activeWorkers ?? get().activeWorkers);
            const globalConcurrency =
              jobsRes.status === "fulfilled" ? jobsRes.value : get().globalConcurrency;

            lastSeen = boundZaicodeAuditCampaigns(state.campaigns);
            set({
              campaigns: lastSeen,
              batches,
              activeWorkers,
              globalConcurrency,
              auditor: state.auditor ?? null,
              smartMode: state.smartMode,
              autoProjects: state.autoProjects ?? {},
              autoAudits: state.autoAudits !== false,
              reviewerMode: state.reviewerMode ?? null,
              reviewerLastEnabledMode: state.reviewerLastEnabledMode ?? null,
              autoCollect: state.autoCollect === true,
              maxCycles: state.maxCycles,
              runId: state.runId,
              autoWaves: state.autoWaves !== false,
              loading: false,
              syncState: "PARTIAL",
              error: zaicodeActiveText("zaicode.auditStore.partialUpdateToast", { error: err }),
              generation: thisGen,
            });
            return;
          }

          for (const cue of zaicodeAuditTransitions(lastSeen, state.campaigns)) playZaicodeSound(cue);
          lastSeen = boundZaicodeAuditCampaigns(state.campaigns);
          const batches = batchesRes.value;
          const activeWorkers = workersRes.value;
          const globalConcurrency =
            jobsRes.status === "fulfilled" ? jobsRes.value : get().globalConcurrency;

          lastTrustedSnapshot = {
            campaigns: lastSeen,
            batches,
            activeWorkers,
            globalConcurrency,
            auditor: state.auditor ?? null,
            smartMode: state.smartMode,
            autoProjects: state.autoProjects ?? {},
            autoAudits: state.autoAudits !== false,
            reviewerMode: state.reviewerMode ?? null,
            reviewerLastEnabledMode: state.reviewerLastEnabledMode ?? null,
            autoCollect: state.autoCollect === true,
            maxCycles: state.maxCycles,
            runId: state.runId,
            autoWaves: state.autoWaves !== false,
          };

          set({
            ...lastTrustedSnapshot,
            loading: false,
            syncState: "CURRENT",
            error: null,
            generation: thisGen,
          });
        } catch (error) {
          const err = describeError(error);
          logger.error("[zaicode-audits] refresh failed", { error: err });
          set({
            loading: false,
            syncState: lastTrustedSnapshot ? "STALE" : "HOST_UNAVAILABLE",
            error: err,
          });
        }
      };

      inFlightRefresh = executeRefresh().finally(() => {
        inFlightRefresh = null;
      });
      return inFlightRefresh;
    },

    createBatch: async (audits, input) => {
      try {
        const result = await audits.createBatch(input);
        await get().refresh(audits);
        return result;
      } catch (error) {
        logger.error("[zaicode-audits] createBatch failed", { error: describeError(error) });
        set({ error: describeError(error) });
        return null;
      }
    },
    pauseBatch: (audits, batchId) => after(audits, () => audits.pauseBatch(batchId)),
    resumeBatch: (audits, batchId) => after(audits, () => audits.resumeBatch(batchId)),
    stopBatch: (audits, batchId) => after(audits, () => audits.stopBatch(batchId)),
    retryBatch: (audits, batchId, mode) => after(audits, () => audits.retryBatch(batchId, mode)),
    setGlobalConcurrency: async (jobs, limit) => {
      try {
        const clamped = await jobs.setGlobalConcurrency(limit);
        set({ globalConcurrency: clamped });
      } catch (error) {
        logger.error("[zaicode-audits] setGlobalConcurrency failed", { error: describeError(error) });
        set({ error: describeError(error) });
      }
    },

    generate: async (audits, project) => { await after(audits, () => audits.generate(project)); },
    work: async (audits, campaignId) => { await after(audits, () => audits.work(campaignId)); },
    start: async (audits, project) => { await after(audits, () => audits.start(project)); },
    retry: async (audits, campaignId) => { await after(audits, () => audits.retry(campaignId)); },
    cancel: async (audits, campaignId) => { await after(audits, () => audits.cancel(campaignId)); },
    archive: async (audits, campaignId) => { await after(audits, () => audits.archive(campaignId)); },
    fixWithSaipen: async (audits, campaignId) => { await after(audits, () => audits.fixWithSaipen(campaignId)); },
    setSmartMode: async (audits, enabled) => { await policyAfter(audits, () => audits.setSmartMode(enabled)); },
    setProjectAutoSettings: async (audits, key, patch) => { await policyAfter(audits, () => audits.setProjectAutoSettings(key, patch)); },
    setReviewerMode: async (audits, mode, key) => { await policyAfter(audits, () => audits.setReviewerMode(mode, key)); },
    setAutoAudits: async (audits, enabled) => { await policyAfter(audits, () => audits.setAutoAudits(enabled)); },
    setAutoCollect: async (audits, enabled) => { await policyAfter(audits, () => audits.setAutoCollect(enabled)); },
    setAutoWaves: async (audits, enabled) => { await after(audits, () => audits.setAutoWaves(enabled)); },
    setMaxCycles: async (audits, maxCycles) => { await policyAfter(audits, () => audits.setSmartMaxCycles(maxCycles)); },

    campaignsFor: (workspacePath) =>
      get()
        .campaigns.filter((campaign) => campaign.workspacePath === workspacePath)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),

    activeCountFor: (workspacePath) =>
      get().campaigns.filter(
        (campaign) =>
          campaign.workspacePath === workspacePath && zaicodeAuditCampaignIsActive(campaign),
      ).length,
  };
});

// 内存诊断计数器 (T-67): the campaign mirror's size rides the 60s memory sample.
uiMemoryDiagnosticsRegistry.register("zaicodeAudits", () => {
  const state = useZaicodeAuditStore.getState();
  return {
    campaigns: state.campaigns.length,
    activeCampaigns: state.campaigns.filter(zaicodeAuditCampaignIsActive).length,
  };
});
