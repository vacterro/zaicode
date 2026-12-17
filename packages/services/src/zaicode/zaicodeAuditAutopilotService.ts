import { createHash, randomUUID } from "node:crypto";
import {
  buildCleanConclusion,
  directorConclusionInput,
  directorReviewRequirements,
  directorVerificationCycleKey,
} from "./zaicodeDirectorConclusion.js";
import { enrichDirectorHandback } from "./zaicodeDirectorHandbackEnrichment.js";
import { join } from "node:path";
import { Emitter, type Event } from "@zcode/rpc";
import {
  ZAICODE_AUDIT_QUICK3_PROFILE,
  formatModelPickerValue,
  parseModelPickerValue,
  zaicodeAuditAutopilotAdmitIteration,
  zaicodeAuditAutopilotDeferToExecutor,
  zaicodeAuditAutopilotEnterQuiescent,
  zaicodeAuditAutopilotExecutorClosed,
  zaicodeAuditAutopilotHoldsWorkspace,
  zaicodeAuditAutopilotNewCampaign,
  zaicodeAuditAutopilotNoteFindings,
  zaicodeAuditAutopilotExecutorWaitUnreachable,
  zaicodeAuditAutopilotObserveExecutor,
  zaicodeAuditAutopilotParkExecutorWaitUnreachable,
  zaicodeAuditAutopilotPause,
  zaicodeAuditAutopilotResume,
  zaicodeAuditAutopilotRollUp,
  zaicodeAuditAutopilotSourceWatchDecision,
  zaicodeAuditAutopilotSourceWatchDue,
  zaicodeAuditAutopilotStop,
  zaicodeAuditAutopilotWatchable,
  zaicodeAuditAutopilotWorkspaceConflict,
  zaicodeDirectorMissionAuthority,
  ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT,
  applyDirectorConcurrencyPolicy,
  directorConcurrencyCap,
  directorConcurrencyMode,
  type ZaicodeDirectorChatRequest,
  type ZaicodeDirectorConcurrencyBudget,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorLifecycleStage,
  type ZaicodeDirectorHistoryQuery,
  type ZaicodeDirectorOneshotRecord,
  type ZaicodeDirectorVerificationReceipt,
  type ZaicodeA3AutopilotEffectiveStatus,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotCode,
  type ZaicodeAuditCampaign,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorHandoffArtifact,
  type ZaicodeDirectorHandoffDeliveryState,
  zaicodeAuditAutopilotRecordDirectReviewCleanPass,
  validateZaicodeAuditArtifact,
} from "@zcode/shared";
import type { IZaicodeAuditAutopilotService } from "./zaicodeAuditAutopilots.js";
import { readAuditAutopilotEvidence } from "./zaicodeAuditAutopilotEvidence.js";
import {
  autopilotCompletedObservation,
  autopilotFailedObservation,
  autopilotRecordResult,
  errorText,
} from "./zaicodeAuditAutopilotObservation.js";
import type {
  Audited,
  ZaicodeAuditAutopilotAuditPort,
  ZaicodeAuditAutopilotDeps,
  ZaicodeAuditAutopilotGrantAnswer,
  ZaicodeAuditAutopilotStartInput,
  ZaicodeAuditAutopilotStepResult,
} from "./zaicodeAuditAutopilotPorts.js";
import { admitLifecycleEvent, type LifecycleAdmissionEvent } from "./zaicodeDirectorRuntime.js";
import {
  ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
  createInitialDirectorBudget,
  releaseDirectorReservation,
  settleDirectorAuditReservation,
  settleDirectorSingleReservation,
  settleOpenReservationsOnStop,
} from "./zaicodeDirectorBudget.js";
import {
  archiveAllFinishedDirectorCampaigns,
  archiveOneDirectorCampaign,
  queryDirectorAuditReport,
  queryDirectorConversations,
  queryDirectorHandoff,
  queryDirectorHandoffs,
  queryDirectorHistory,
  queryDirectorLiveEvents,
  runDirectorModelChat,
  toggleProjectAutopilotEnabled,
} from "./zaicodeDirectorConsoleQueries.js";
import {
  buildDirectorSessionMessage,
  directorDeliveryKey,
  ZAICODE_DIRECTOR_ORIGIN,
  ZAICODE_DIRECTOR_PRODUCER_ID,
  type DirectorSessionFinding,
} from "./zaicodeDirectorSessionMessage.js";
import {
  canSendDirectorDelivery,
  recoverDirectorDeliveryLifecycle,
} from "./zaicodeDirectorDeliveryLifecycle.js";
import { directorDeliveryCommandIdForInput } from "./zaicodeDirectorDeliveryAdmission.js";
import {
  buildDirectorSaihandoffArtifact,
  loadDirectorHandoffArtifact,
  nextDirectorHandoffSequence,
  saveDirectorHandoffArtifact,
  updateDirectorHandoffArtifact,
} from "./zaicodeDirectorHandoff.js";
import {
  assembleDirectorReauditContext,
  formatReauditEvidenceLines,
  readGitDiffStatSafe,
} from "./zaicodeDirectorReaudit.js";
import {
  appendBoundedDirectorEvent,
  applyDirectorConfigUpdate,
  buildDirectorAuditGenerationInput,
  decideDirectorDispatch,
  countGlobalOpenAuditIterations,
  reopenProjectForDirectorReview,
  readDirectorConclusionEvidence,
  reserveDirectorCallsOrStop,
  resolveAndApplyDirectorConclusion,
  validateDirectorConcurrencyBudget,
  validateDirectorStartConfig,
} from "./zaicodeDirectorAutopilotHelpers.js";
import { withDeadline } from "./asyncDeadline.js";
import {
  directReviewRetry,
  directReviewSessionFinding,
  mergeDirectReviewFindings,
  saveDirectReviewHandoff,
} from "./zaicodeDirectorDirectReviewEvidence.js";
import {
  DIRECTOR_SAME_SOURCE_LIMIT,
  countDirectorSourceStrike,
  directorCorrectiveTurnEnded,
  directorCorrectiveTurnWentSilent,
  directorExecutorSeenActiveAt,
  directorExecutorWentSilent,
  directorHandoffAwaitsExecutor,
  directorSessionLayerHandoffId,
  directorSessionLayerRel,
  directorSourceStrikes,
  noteDirectorCorrectiveTurn,
  observeDirectorSessionLayer,
} from "./zaicodeDirectorExecutorLayer.js";
import { InFlightOperationSlot } from "./inflightOperationSlot.js";
import {
  cancelDirectReviewJobs,
  cancelQueuedRepairJobs,
  type DirectorJobCancellation,
} from "./zaicodeDirectorJobCancellation.js";
import {
  noteDirectorDispatchGate,
  noteDirectorWaitsForExecutor,
  parkDirectorNoProgress,
  parkDirectorUndeliverable,
  resumeAuthorizedDirectorProjects,
  setDirectorProjectLifecycle,
  waitForDirectorAuthority,
} from "./zaicodeDirectorLifecycle.js";
import {
  deferredOutcome,
  settledOutcome,
  zaicodeDirectorTickDefersProject,
} from "./zaicodeDirectorTickDeferral.js";
import { createDirectorMissionPolicy, revokeDirectorMission } from "./zaicodeDirectorMission.js";
import {
  directorSupervisoryInputKey,
  runDirectorSupervisoryDecisionNonBlocking,
} from "./zaicodeDirectorSupervisor.js";
import type { ReadSaipenMissionOptions, ZaicodeSaipenMissionSnapshot } from "./zaicodeSaipenMissionFormat.js";
import {
  acquireCorrectiveResourceLease,
  buildCorrectiveFindingWithMission,
  defaultResourceLeaseRoot,
  directorReviewRequirementsWithMission,
  evaluateSaipenTickGate,
  fenceReplacedSessionLease,
  observeSaipenMissionForProject,
  recordDirectorStepTelemetry,
  resolveSupervisoryWaitDependency,
  tryReopenDormantFromSaipen,
  verifySaipenGrantForRepair,
} from "./zaicodeDirectorSaipenIntegration.js";
import { ZaicodeResourceLeaseManager } from "./zaicodeDirectorResourceLease.js";
import { ZaicodeDirectorTelemetryCollector, type ZaicodeDirectorTelemetrySnapshot } from "./zaicodeDirectorTelemetry.js";

/**
 * T-620 (§9): bounded exponential backoff for a temporarily refused SAIHANDOFF.
 * The first repeat is 15 s after the refusal, doubling to a 10-minute ceiling.
 * A cooldown is not a permission: every retry re-verifies authority first.
 */
export const DIRECTOR_FEEDBACK_RETRY_BASE_MS = 15_000;
export const DIRECTOR_FEEDBACK_RETRY_MAX_MS = 10 * 60_000;
const DIRECT_REVIEW_ACTIONS = new Set([
  "REQUEST_FOCUSED_VERIFICATION",
  "REQUEST_MISSING_EVIDENCE",
  "REQUEST_SPECIALIST_AUDIT",
]);

export function directorFeedbackRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(10, Math.trunc(attempts) - 1));
  return Math.min(DIRECTOR_FEEDBACK_RETRY_MAX_MS, DIRECTOR_FEEDBACK_RETRY_BASE_MS * 2 ** exponent);
}

/**
 * Round 2: per-kind legal-wait deadlines. A supervisory WAIT_FOR_DEPENDENCY
 * is a promise that a named producer will deliver evidence; without a bound
 * `wait.startedAt` was never compared to now and the promise was kept
 * forever. On expiry the wait is voided with the consult COOLDOWN backoff,
 * the project's wait-attempt counter for that dependency grows, and after
 * `ZAICODE_DIRECTOR_SUPERVISORY_WAIT_MAX_EXPIRED` expired waits on the same
 * dependency the project parks BLOCKED. The VERIFICATION became-unassigned
 * self-heal (producer gone -> void immediately) is unchanged and does not
 * count as an expiry.
 */
export const ZAICODE_DIRECTOR_SUPERVISORY_WAIT_DEADLINE_MS = {
  AUTHORITY: 30 * 60_000,
  EXECUTOR: 2 * 60 * 60_000,
  VERIFICATION: 30 * 60_000,
  DELIVERY: 30 * 60_000,
} as const;
export const ZAICODE_DIRECTOR_SUPERVISORY_WAIT_MAX_EXPIRED = 3;

/**
 * The A3 Quick3 autopilot: the parent that carries one operator Start across
 * many audit iterations.
 *
 * This file owns sequencing and nothing else. It does not audit, does not fix
 * and never parses an auditor's prose; those belong to `zaicodeAuditService`
 * (three bounded waves plus the combined handoff), `zaicodeAuditLoopService`
 * (review / remediate / verify inside one run) and the canonical validator.
 * A tick means: read the open iteration's durable state, turn it into an
 * observation, hand that observation to the parent's single transition, then
 * dispatch only what that transition authorized.
 *
 * Three properties are load-bearing:
 *
 * 1. The audit is read-only. This file never writes into an audited project.
 * 2. One writer. Every tick runs inside the store's per-campaign queue, so a
 *    restart, a poller and an operator action cannot interleave into two
 *    dispatches.
 * 3. No inferred success. A wave counts only when its saved digest is on disk
 *    and its report still passes the profile's own gate; a repair counts only
 *    when its job reached a terminal state; an iteration is clean only when its
 *    own audit filed nothing.
 */

/** The audit service surface this driver needs; the real service satisfies it. */
export type {
  Audited,
  ZaicodeAuditAutopilotAuditPort,
  ZaicodeAuditAutopilotDeps,
  ZaicodeAuditAutopilotGrantAnswer,
  ZaicodeAuditAutopilotJobsPort,
  ZaicodeAuditAutopilotStartInput,
  ZaicodeAuditAutopilotStepResult,
} from "./zaicodeAuditAutopilotPorts.js";

const TERMINAL_JOB_FAILURES = ["failed", "cancelled", "blocked"];
const SUPERVISORY_INFERENCE_TIMEOUT_MS = 120_000;
/**
 * Delivery states whose command outcome is still genuinely unknown. A handoff
 * that already reached the executor (TURN_STARTED/REPLIED) or was refused
 * terminally has no uncertain command left to reconcile, and re-querying its
 * old command must never overwrite the more advanced state.
 */
const RECONCILABLE_DELIVERY_STATES = new Set([
  "PREPARED",
  "ADMITTED",
  "QUEUED",
  "MODEL_INPUT_COMMITTED",
]);

interface SupervisoryRequest {
  autopilotId: string;
  workspaceKey: string;
  sourceIdentity: string;
  inputKey: string;
  saipenMission?: ZaicodeSaipenMissionSnapshot | null;
}

interface SupervisoryOperation {
  request: SupervisoryRequest;
  controller: AbortController;
  providerCall: Promise<unknown> | null;
  /** Resolves when the consultation settles, including its own error path. */
  completion: Promise<void> | null;
  landed?: boolean;
  reconciled?: boolean;
  /**
   * Round 2: true once the in-flight slot was abandoned (caller timeout won
   * the abort race) and released. Identity-checked delete in the release
   * path guarantees a late transport settle can never evict its successor --
   * the same fencing `InFlightOperationSlot.abandon` applies.
   */
  abandoned?: boolean;
}

export class ZaicodeAuditAutopilotService implements IZaicodeAuditAutopilotService {
  private readonly changedEmitter = new Emitter<{ autopilotId: string; at: string }>();

  /** Renderer-facing change push. Fired only after a durable campaign save. */
  readonly onDidChange: Event<{ autopilotId: string; at: string }> = this.changedEmitter.event;

  private readonly resourceLeases: ZaicodeResourceLeaseManager;
  private readonly telemetry: ZaicodeDirectorTelemetryCollector;

  constructor(private readonly deps: ZaicodeAuditAutopilotDeps) {
    this.resourceLeases = deps.resourceLeases ?? new ZaicodeResourceLeaseManager(defaultResourceLeaseRoot(deps.store));
    this.telemetry = deps.telemetry ?? new ZaicodeDirectorTelemetryCollector();
  }

  getDirectorTelemetry(autopilotId: string, workspaceKey: string): ZaicodeDirectorTelemetrySnapshot | null {
    return this.telemetry.snapshot(autopilotId, workspaceKey, Date.parse(this.now()) || Date.now());
  }
  listDirectorTelemetry(): ZaicodeDirectorTelemetrySnapshot[] {
    return this.telemetry.listAll(Date.parse(this.now()) || Date.now());
  }
  getResourceLeaseManager(): ZaicodeResourceLeaseManager { return this.resourceLeases; }

  private observeSaipenMission(campaign: ZaicodeAuditAutopilotCampaign, project: ZaicodeAuditAutopilotProject, at: string, options: ReadSaipenMissionOptions = {}) {
    return observeSaipenMissionForProject({
      readSaipenMission: this.deps.readSaipenMission, bounded: (l, w) => this.boundedObservation(l, w),
      leases: this.resourceLeases, telemetry: this.telemetry, campaign, project, at, options,
    });
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /** Persist, then notify every window through the existing RPC Event bridge. */
  private commit(campaign: ZaicodeAuditAutopilotCampaign, at: string): void {
    this.deps.store.save(campaign);
    this.changedEmitter.fire({ autopilotId: campaign.autopilotId, at });
  }

  /** One operator Start creates exactly one campaign. A repeat returns the same one. */
  async start(input: ZaicodeAuditAutopilotStartInput): Promise<ZaicodeAuditAutopilotCampaign> {
    return this.startCampaign(input);
  }

  private async startCampaign(
    input: ZaicodeAuditAutopilotStartInput,
    admission?: ZaicodeDirectorOneshotRecord,
  ): Promise<ZaicodeAuditAutopilotCampaign> {
    const existing =
      !admission &&
      this.deps.store
        .list()
        .find((campaign) => campaign.operatorActionId === input.operatorActionId);
    if (existing) return existing;
    validateDirectorStartConfig(input);
    // Born unprivileged: `start` is the published entry point and therefore the
    // one an untrusted caller reaches. Authority is attached only by
    // refreshGrant and the per-repair check, which read SAIPEN and take no
    // grant argument.
    const campaign = zaicodeAuditAutopilotNewCampaign({
      autopilotId: admission?.admissionCampaignId ?? randomUUID(),
      operatorActionId: input.operatorActionId,
      mode: input.mode,
      maxIterations: input.maxIterations ?? null,
      ...(input.directorConfig ? { directorConfig: input.directorConfig } : {}),
      projects: input.projects,
      now: this.now(),
    });
    if (input.directorConfig) {
      if (admission) campaign.directorOneshotId = admission.id;
      campaign.directorBudget = createInitialDirectorBudget(
        input.mode,
        campaign.maxIterations,
        input.directorConfig,
      );
      campaign.missionPolicy = createDirectorMissionPolicy({
        authorityId: input.operatorActionId,
        config: input.directorConfig,
        startedAt: campaign.createdAt,
      });
      campaign.missionGeneration = 1;
      campaign.directorEvents = [];
      campaign.directorEventsTotal = 0;
    }
    // Persist before any dispatch: a campaign living only in memory cannot be
    // resumed, and the operator would start it a second time.
    await this.deps.store.withCampaign(campaign.autopilotId, () => {
      if (admission) return this.commitOneshotAdmission(admission, campaign);
      else this.commit(campaign, campaign.createdAt);
    });
    // The operator's Start is itself the event that unblocks this campaign.
    // Without this kick nothing would ever advance it: the only other clock is
    // a terminal job outcome, and an autopilot that has not opened its first
    // iteration has no job whose completion could fire one. This is the same
    // single `step()`, not a second controller.
    if (campaign.state === "RUNNING") {
      if (admission) this.wakeAdmittedOneshot(campaign.autopilotId);
      else await this.step(campaign.autopilotId);
    }
    return (await this.deps.store.load(campaign.autopilotId)) ?? campaign;
  }

  async load(autopilotId: string): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.deps.store.load(autopilotId);
  }

  /**
   * File ONE project's SAIPEN answer into the campaign record.
   *
   * Both the operator's explicit refresh and the scheduler's per-repair check
   * come through here, so authority has a single write path and can never mean
   * two different things depending on which one ran. A refusal deletes the
   * entry: a record SAIPEN no longer backs must not survive as permission.
   */
  private recordGrantAnswer(
    campaign: ZaicodeAuditAutopilotCampaign,
    workspaceKey: string,
    answer: ZaicodeAuditAutopilotGrantAnswer,
    at: string,
  ): void {
    // The record comes from disk; a file written before authority became
    // per-project has no map, and writing into `undefined` would throw.
    campaign.grants ??= {};
    if (!answer.grant) {
      delete campaign.grants[workspaceKey];
      return;
    }
    campaign.grants[workspaceKey] = {
      authoritySource: answer.grant.authoritySource,
      scope: answer.grant.scope,
      goalIngress: answer.grant.goalIngress,
      issuedAt: at,
      checkpointDue: answer.grant.checkpointDue,
    };
  }

  /**
   * Re-read the standing grant from SAIPEN for ONE project and record it there.
   *
   * This is the operator's explicit refresh. It takes no grant argument on
   * purpose: the caller can ask the engine, but it cannot tell the engine what
   * to answer. It is also per workspace: SAIPEN answers about a directory, so
   * the answer is filed under that directory's key and never spread across the
   * campaign's other projects.
   *
   * It is NOT the only way authority arrives -- `verifyGrantForRepair` asks the
   * same engine at every repair decision, so an authorized campaign never waits
   * for this call to be made by hand.
   */
  async refreshGrant(
    autopilotId: string,
    workspaceKey: string,
    workspacePath: string,
  ): Promise<{ granted: boolean; detail: string } | null> {
    const at = this.now();
    const asking = this.deps.store.load(autopilotId);
    const answer = await this.deps.readGrant(
      workspacePath,
      asking ? zaicodeDirectorMissionAuthority(asking, workspaceKey, at) : undefined,
    );
    const campaign = await this.mutate(autopilotId, (entry) => {
      this.recordGrantAnswer(entry, workspaceKey, answer, at);
    });
    return campaign ? { granted: answer.granted, detail: answer.detail } : null;
  }

  /**
   * One authoritative toggle for A3 Autopilot (Brick A / G2).
   *
   * Enforces deterministic precedence:
   * 1. Emergency/global Stop.
   * 2. Explicit project A3 OFF.
   * 3. Explicit manual Pause.
   * 4. Canonical SAIPEN authorization and Work ownership.
   * 5. Resource/provider availability.
   * 6. Project A3 ON.
   * 7. Automatic scheduling.
   */
  async setProjectAutopilotEnabled(
    workspaceKey: string,
    workspacePath: string,
    projectName: string,
    enabled: boolean,
    operatorActionId = "operator_toggle",
    /**
     * SAIHANDOFF §4: the campaign a project-local toggle must act on. The
     * composer passes the live campaign it renders so a local Director OFF
     * detaches THIS project without stopping sibling projects.
     */
    targetAutopilotId?: string | null,
  ): Promise<{
    campaign: ZaicodeAuditAutopilotCampaign;
    effectiveStatus: ZaicodeA3AutopilotEffectiveStatus;
  }> {
    const toggled = await toggleProjectAutopilotEnabled(
      this.deps,
      {
        workspaceKey,
        workspacePath,
        projectName,
        enabled,
        operatorActionId,
        ...(targetAutopilotId ? { autopilotId: targetAutopilotId } : {}),
      },
      {
        now: () => this.now(),
        recordGrantAnswer: (c, wk, ans, ts) => this.recordGrantAnswer(c, wk, ans, ts),
        commit: (c, ts) => {
          if (!enabled) this.cancelSupervisoryConsultations(c.autopilotId, workspaceKey);
          this.commit(c, ts);
        },
        step: (id) => this.step(id),
      },
    );
    if (!enabled) {
      await cancelDirectReviewJobs(this.jobCancellation, toggled.campaign, workspaceKey);
      await cancelQueuedRepairJobs(this.jobCancellation, toggled.campaign, workspaceKey);
      // Handoff 33 (§2/§7): disabling a project's Director must cancel any
      // queued/pending one-shot admissions for that workspace and detach any
      // sibling live campaigns still holding it so OFF is authoritative.
      await this.cancelQueuedOneshotsForWorkspace(
        workspaceKey,
        "Director supervision disabled for this project",
      );
      const at = this.now();
      for (const other of this.deps.store.list()) {
        if (other.autopilotId === toggled.campaign.autopilotId || other.archivedAt) continue;
        if (!zaicodeAuditAutopilotHoldsWorkspace(other.state)) continue;
        const member = other.projects.find(
          (p) => p.workspaceKey === workspaceKey && p.state !== "STOPPED",
        );
        if (!member) continue;
        await toggleProjectAutopilotEnabled(
          this.deps,
          {
            workspaceKey,
            workspacePath,
            projectName,
            enabled: false,
            operatorActionId,
            autopilotId: other.autopilotId,
          },
          {
            now: () => at,
            recordGrantAnswer: (c, wk, ans, ts) => this.recordGrantAnswer(c, wk, ans, ts),
            commit: (c, ts) => {
              this.cancelSupervisoryConsultations(c.autopilotId, workspaceKey);
              this.commit(c, ts);
            },
            step: (id) => this.step(id),
          },
        );
        await cancelDirectReviewJobs(this.jobCancellation, other, workspaceKey);
        await cancelQueuedRepairJobs(this.jobCancellation, other, workspaceKey);
      }
      await this.mutate(toggled.campaign.autopilotId, (entry) => {
        const p = entry.projects.find((item) => item.workspaceKey === workspaceKey);
        if (p) {
          p.directorLifecycle = {
            stage: "OFF",
            detail: "Director supervision disabled for this project",
            updatedAt: at,
            nextAction: null,
          };
        }
      });
    }
    return toggled;
  }

  private async cancelQueuedOneshotsForWorkspace(
    workspaceKey: string,
    reason: string,
  ): Promise<void> {
    const at = this.now();
    let changed = false;
    await this.deps.store.updateDirectorOneshots((records) => {
      const next = records.map((record) => {
        if (record.workspaceKey !== workspaceKey) return record;
        if (record.state !== "QUEUED" && record.state !== "ADMISSION_PENDING") return record;
        changed = true;
        return {
          ...record,
          state: "CANCELLED" as const,
          cancelRequestedAt: at,
          settledAt: at,
          settleReason: reason,
        };
      });
      return changed ? { result: undefined, records: next } : { result: undefined };
    });
    if (changed) this.changedEmitter.fire({ autopilotId: `oneshot-off:${workspaceKey}`, at });
  }

  private readonly setProjectLifecycle = setDirectorProjectLifecycle;

  /**
   * SAIHANDOFF XXVI §2: ADAPTIVE consumes the Host's live resource sample. The
   * last sample is recorded on the campaign so the console can show an actual
   * effective limit; no port or a null sample means unlimited, never a fake
   * number.
   */
  private adaptiveCapacityFor(campaign: ZaicodeAuditAutopilotCampaign): number | null {
    const mode = directorConcurrencyMode(campaign.directorConfig?.budgets ?? {});
    if (mode !== "adaptive") {
      delete campaign.directorAdaptiveCapacity;
      return null;
    }
    let value: number | null = null;
    try {
      value = this.deps.readAdaptiveCapacity?.(countGlobalOpenAuditIterations(this.deps.store, campaign)) ?? null;
    } catch {
      value = null;
    }
    const capacity =
      typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : null;
    campaign.directorAdaptiveCapacity = capacity;
    return capacity;
  }

  async list(options?: { includeArchived?: boolean }): Promise<ZaicodeAuditAutopilotCampaign[]> {
    const all = this.deps.store.list();
    return options?.includeArchived === true ? all : all.filter((campaign) => !campaign.archivedAt);
  }

  // -------------------------------------------------------------------------
  // SAIHANDOFF §3: the durable one-shot AUDIT+repair queue, Host-owned.
  // -------------------------------------------------------------------------

  private readonly admittingOneshots = new Set<string>();

  private async updateOneshot(
    id: string,
    change: (record: ZaicodeDirectorOneshotRecord) => ZaicodeDirectorOneshotRecord,
  ): Promise<ZaicodeDirectorOneshotRecord | null> {
    const { record, changed } = await this.deps.store.updateDirectorOneshots<{
      record: ZaicodeDirectorOneshotRecord | null;
      changed: boolean;
    }>((records) => {
      const current = records.find((entry) => entry.id === id);
      if (!current) return { result: { record: null, changed: false } };
      const record = change(current);
      return record === current
        ? { result: { record, changed: false } }
        : {
            result: { record, changed: true },
            records: records.map((entry) => (entry === current ? record : entry)),
          };
    });
    if (record && changed)
      this.changedEmitter.fire({ autopilotId: `oneshot:${record.id}`, at: this.now() });
    return record;
  }

  private oneshotDirectorConfig(
    record: ZaicodeDirectorOneshotRecord,
    saved: ZaicodeDirectorConfig | null,
  ): ZaicodeDirectorConfig | null {
    if (!saved || (!saved.modelId && !saved.modelPolicy.projectModelIds[record.workspaceKey]))
      return null;
    const project = saved.projects.find((entry) => entry.workspaceKey === record.workspaceKey);
    // SAIHANDOFF-12 §10: AUDIT 1x is ONE requested verification/remediation
    // mission. That mission may legitimately need several audit iterations, so
    // the campaign's effective policy is UNTIL_CLEAN -- no iteration cap, no
    // bypass branch -- and its spend stays bounded by model calls, cost
    // ceiling, Stop and the one-shot settlement that releases the campaign.
    return {
      ...saved,
      enabled: true,
      mode: "UNTIL_CLEAN",
      projects: [
        {
          workspaceKey: record.workspaceKey,
          workspacePath: record.workspacePath,
          projectName: record.projectName,
          watching: true,
          acceptanceCriteria: project?.acceptanceCriteria ?? "",
        },
      ],
      budgets: { ...saved.budgets, maxIterations: null, unlimitedModelCalls: false },
    };
  }

  /**
   * SAIHANDOFF-6 §5 (T-686): a saved campaign policy may stand in when
   * persistent preferences carry none (SAIHANDOFF §6: a seeded mission's
   * policy still answers), but ARCHIVED history is intentionally retired and
   * must not silently restore obsolete provider selections or inappropriate
   * temporary mission policies. Authority itself is never inherited: every
   * one-shot campaign is born unprivileged and earns its own grant.
   */
  private liveSavedDirectorPolicyFor(workspaceKey: string): ZaicodeDirectorConfig | null {
    try {
      const campaign = this.deps.store
        .list()
        .find(
          (entry) =>
            entry.directorConfig?.enabled &&
            !entry.archivedAt &&
            entry.directorConfig.projects.some((project) => project.workspaceKey === workspaceKey),
        );
      return campaign?.directorConfig ?? null;
    } catch {
      return null;
    }
  }

  async listDirectorOneshots(): Promise<ZaicodeDirectorOneshotRecord[]> {
    return this.deps.store.listDirectorOneshots();
  }

  async enqueueDirectorOneshot(input: {
    operatorActionId: string;
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
    executorSessionId?: string | null;
    executionMode?: ZaicodeDirectorOneshotRecord["executionMode"];
  }): Promise<ZaicodeDirectorOneshotRecord> {
    const at = this.now();
    const record = await this.deps.store.updateDirectorOneshots((records) => {
      const existing = records.find((entry) => entry.operatorActionId === input.operatorActionId);
      if (existing) return { result: existing };
      const added: ZaicodeDirectorOneshotRecord = {
        id: `director-oneshot-${randomUUID()}`,
        operatorActionId: input.operatorActionId,
        workspaceKey: input.workspaceKey,
        workspacePath: input.workspacePath,
        projectName: input.projectName,
        executorSessionId: input.executorSessionId ?? null,
        ...(input.executionMode ? { executionMode: input.executionMode } : {}),
        requestedMode: "BOUNDED",
        requestedMaxIterations: 1,
        enqueuedAt: at,
        state: "QUEUED",
        campaignId: null,
        absorbedBy: null,
        attempts: 0,
        lastAdmissionReason: null,
        settledAt: null,
        settleReason: null,
        cancelRequestedAt: null,
      };
      return { result: added, records: [...records, added] };
    });
    this.changedEmitter.fire({ autopilotId: `oneshot:${record.id}`, at });
    return record;
  }

  private recoverOneshotAdmission(
    record: ZaicodeDirectorOneshotRecord,
  ): ZaicodeAuditAutopilotCampaign | null {
    if (record.admissionCampaignId) {
      const campaign = this.deps.store.loadOneshotAdmission(record.admissionCampaignId);
      if (
        campaign &&
        (campaign.operatorActionId !== record.operatorActionId ||
          campaign.directorOneshotId !== record.id ||
          campaign.projects.length !== 1 ||
          campaign.projects[0]?.workspaceKey !== record.workspaceKey)
      ) {
        throw new Error("durable one-shot admission has conflicting campaign ownership");
      }
      return campaign;
    }
    // Existing ADMISSION_PENDING records predate the reserved campaign id.
    if (record.state !== "ADMISSION_PENDING") return null;
    return (
      this.deps.store
        .list()
        .find(
          (campaign) =>
            campaign.operatorActionId === record.operatorActionId &&
            campaign.mode === "BOUNDED" &&
            campaign.maxIterations === 1 &&
            campaign.projects.length === 1 &&
            campaign.projects[0]?.workspaceKey === record.workspaceKey,
        ) ?? null
    );
  }

  async cancelDirectorOneshot(recordId: string): Promise<{ cancelled: boolean; reason: string }> {
    const record = await this.updateOneshot(recordId, (current) => {
      if (current.state === "ADMITTED" && current.verification) {
        const at = this.now();
        return {
          ...current,
          state: "CANCELLED",
          cancelRequestedAt: at,
          settledAt: at,
          settleReason: "attached verification withdrawn by operator",
        };
      }
      if (current.state !== "QUEUED" && current.state !== "ADMISSION_PENDING") return current;
      const committed = this.recoverOneshotAdmission(current);
      if (committed) return { ...current, state: "ADMITTED", campaignId: committed.autopilotId };
      const at = this.now();
      return {
        ...current,
        state: "CANCELLED",
        cancelRequestedAt: at,
        settledAt: at,
        settleReason: "cancelled by the operator before admission",
      };
    });
    if (!record) return { cancelled: false, reason: "one-shot request not found" };
    if (record.state === "CANCELLED")
      return { cancelled: true, reason: record.settleReason ?? "cancelled" };
    return {
      cancelled: false,
      reason: `request is ${record.state}; a started campaign is controlled through its own controls`,
    };
  }

  private ownsOneshotAdmission(
    current: ZaicodeDirectorOneshotRecord,
    claimed: ZaicodeDirectorOneshotRecord,
  ): boolean {
    return (
      current.state === "ADMISSION_PENDING" &&
      current.admissionGeneration === claimed.admissionGeneration &&
      current.admissionCampaignId === claimed.admissionCampaignId
    );
  }

  private oneshotWorkspaceOwner(
    record: ZaicodeDirectorOneshotRecord,
  ): ZaicodeAuditAutopilotCampaign | null {
    // SAIHANDOFF-12 §10: a settled or converged standalone one-shot campaign
    // has released its workspace ownership -- it is a finished mission, not a
    // watching mission, so it must not absorb the next request. While its
    // mission is live it still owns the workspace through holdsWorkspace().
    return (
      this.deps.store
        .list()
        .find(
          (candidate) =>
            candidate.autopilotId !== record.admissionCampaignId &&
            (zaicodeAuditAutopilotHoldsWorkspace(candidate.state) ||
              (candidate.mode === "UNTIL_CLEAN" &&
                !candidate.directorOneshotId &&
                candidate.directorConfig?.enabled &&
                ["QUIESCENT", "CLEAN_VERIFIED", "BLOCKED"].includes(candidate.state))) &&
            candidate.projects.some((project) => project.workspaceKey === record.workspaceKey),
        ) ?? null
    );
  }

  private async commitOneshotAdmission(
    record: ZaicodeDirectorOneshotRecord,
    campaign: ZaicodeAuditAutopilotCampaign,
  ): Promise<void> {
    const standaloneSourceIdentity = await this.observeSourceIdentity(
      "Director one-shot source identity",
      record.workspacePath,
      true,
    ).catch(() => null);
    const updated = await this.updateOneshot(record.id, (current) => {
      if (!this.ownsOneshotAdmission(current, record))
        throw new Error("one-shot admission was cancelled or superseded");
      if (this.oneshotWorkspaceOwner(record))
        throw new Error("workspace ownership changed during one-shot admission");
      // The campaign write is the admission linearization point. If replacing
      // the queue then fails, this exact id makes admission recoverable.
      this.deps.store.save(campaign);
      return {
        ...current,
        state: "ADMITTED",
        campaignId: campaign.autopilotId,
        dependency: null,
        nextAttemptAt: null,
        standaloneSourceIdentity,
        verificationScope: this.oneshotScope(campaign.directorConfig!, record.workspaceKey),
      };
    });
    if (!updated) throw new Error("one-shot admission record disappeared");
    this.changedEmitter.fire({ autopilotId: campaign.autopilotId, at: campaign.createdAt });
  }

  private wakeAdmittedOneshot(autopilotId: string): void {
    void Promise.resolve(this.stepsInFlight.get(autopilotId))
      .then(() => this.deps.store.runDetached(() => this.step(autopilotId)))
      .catch((error: unknown) =>
        this.deps.logger?.warn("ZAICODE Director one-shot wake failed", error),
      );
  }

  private async deferOneshot(
    record: ZaicodeDirectorOneshotRecord,
    dependency: NonNullable<ZaicodeDirectorOneshotRecord["dependency"]>,
    reason: string,
    uncertain = false,
  ): Promise<void> {
    await this.updateOneshot(record.id, (current) => {
      if (!this.ownsOneshotAdmission(current, record)) return current;
      // MODEL_CONFIG is not a clock dependency: the saved policy appears by
      // operator action, so the next admission trigger re-probes it directly.
      // The attempt budget, not a backoff timer, bounds the retry loop.
      const delay =
        dependency === "MODEL_CONFIG"
          ? null
          : Math.min(10 * 60_000, 15_000 * 2 ** Math.min(6, current.attempts - 1));
      return {
        ...current,
        state: uncertain ? "ADMISSION_PENDING" : "QUEUED",
        dependency,
        lastAdmissionReason: reason,
        nextAttemptAt:
          delay === null ? null : new Date(Date.parse(this.now()) + delay).toISOString(),
      };
    });
  }

  private oneshotScope(config: ZaicodeDirectorConfig, workspaceKey: string): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          config.projects.find((project) => project.workspaceKey === workspaceKey)
            ?.acceptanceCriteria,
          config.budgets.auditDepth,
          config.policy,
          config.modelId,
          config.modelPolicy,
        ]),
      )
      .digest("hex");
  }

  /**
   * SAIHANDOFF-7 §4 (T-686): a standalone request is admitted against one
   * source, but its own authorized AUDIT + REPAIR legitimately moves that
   * source. Follow the repair lineage instead of demanding equality with the
   * admission fingerprint: each hop is an iteration of this coverage window
   * whose remediation actually changed the tree. A clean pass verifies only
   * the lineage tip it audited, and an iteration no hop explains (unrelated
   * edit, competing writer) ends the chain -- a later clean pass must never
   * credit this request with work it never requested.
   */
  private standaloneLineageSource(
    requestedSourceIdentity: string,
    project: ZaicodeAuditAutopilotProject,
  ): string | null {
    if (
      !requestedSourceIdentity ||
      requestedSourceIdentity === "unknown" ||
      requestedSourceIdentity.startsWith("partial:")
    )
      return null;
    let lineage = requestedSourceIdentity;
    let verified: string | null = null;
    // SAIHANDOFF-12 §9: the request's repair lineage is durable history. A
    // review reopen fences CONVERGENCE evidence, never attribution, so the walk
    // reads every iteration, and a verification the mission already earned
    // survives later campaign activity instead of being discarded at the next
    // source discontinuity.
    const iterations = project.iterations
      .filter((iteration) => iteration.iteration > 0)
      .sort((left, right) => left.iteration - right.iteration);
    for (const iteration of iterations) {
      if (iteration.sourceIdentity !== lineage) return verified;
      const closedAt = iteration.completedSourceIdentity ?? iteration.sourceIdentity;
      if (iteration.outcome === "clean" && iteration.combinedSha256 && closedAt === lineage) {
        verified = lineage;
        continue;
      }
      // SAIHANDOFF-12 §9: a source transition joins the lineage only through
      // the iteration's own remediation correlation -- job-backed repair or the
      // delegated executor repair, the same bar
      // zaicodeAuditAutopilotClosesOnReaudit applies. A bare remediationApplied
      // flag never advances the lineage.
      const correlatedRemediation =
        iteration.remediationJobIds.length > 0 || iteration.outcomeCode === "REMEDIATION_DELEGATED";
      if (correlatedRemediation && iteration.remediationApplied && closedAt !== lineage) {
        lineage = closedAt;
        verified = null;
      }
    }
    return verified;
  }

  private async settleOneshots(at: string): Promise<{ settled: number; released: number }> {
    if (
      !this.deps.store
        .listDirectorOneshots()
        .some(
          (record) =>
            record.state === "ADMITTED" ||
            (record.state === "QUEUED" && record.absorbedBy?.recordId),
        )
    )
      return { settled: 0, released: 0 };
    return this.deps.store.updateDirectorOneshots((records) => {
      let settled = 0;
      let released = 0;
      const updated = new Map<string, ZaicodeDirectorOneshotRecord>();
      const covers = records.map((record) => {
        if (record.state === "ADMITTED" && record.campaignId) {
          const campaign = this.deps.store.load(record.campaignId);
          if (!campaign) return record;
          let reason: string | null = null;
          let settlement: NonNullable<ZaicodeDirectorOneshotRecord["settlement"]> = {
            classification: "INCOMPLETE",
            requestId: record.id,
            coveringRequestId: record.id,
            campaignId: campaign.autopilotId,
            executorSessionId: record.executorSessionId,
            executorTurnId: record.executorTurnId ?? null,
            acceptanceCriteria: record.verification?.acceptanceCriteria ?? null,
            verificationScope: record.verificationScope ?? null,
            sourceIdentity: null,
            runId: null,
            evidenceDigest: null,
            conclusionEventId: null,
          };
          const standalone = campaign.directorOneshotId === record.id;
          const ended = !zaicodeAuditAutopilotHoldsWorkspace(campaign.state);
          const project = campaign.projects.find(
            (entry) => entry.workspaceKey === record.workspaceKey,
          );
          const criterion = campaign.directorConfig?.projects.find(
            (entry) => entry.workspaceKey === record.workspaceKey,
          );
          // The standalone settlement must cover the source the request's own
          // authorized repairs produced, not only the admission fingerprint.
          const lineageSource =
            standalone && record.standaloneSourceIdentity && project
              ? this.standaloneLineageSource(record.standaloneSourceIdentity, project)
              : null;
          const verification =
            record.verification ??
            (standalone && lineageSource
              ? {
                  sourceIdentity: lineageSource,
                  afterIteration: 0,
                  acceptanceCriteria: criterion?.acceptanceCriteria,
                }
              : null);
          // SAIHANDOFF-12 §9: the standalone lineage walks durable history, so
          // its fallback verification may legitimately rest on iterations a
          // later review reopen fenced off. The fence still governs attached
          // LATEST-source verifications, whose contract is the owning
          // mission's current cycle.
          const lineageVerified = Boolean(standalone && lineageSource && !record.verification);
          if (verification && (!standalone || ended)) {
            settlement.acceptanceCriteria = verification.acceptanceCriteria ?? null;
            const verifiedIterations = lineageVerified
              ? project?.iterations
              : project && project.iterations.slice(project.convergenceBaseIndex ?? 0);
            const verified =
              verification.sourceIdentity !== "unknown" &&
              !verification.sourceIdentity.startsWith("partial:") &&
              criterion?.acceptanceCriteria === verification.acceptanceCriteria &&
              verifiedIterations?.findLast(
                (iteration) =>
                  iteration.iteration > verification.afterIteration &&
                  iteration.sourceIdentity === verification.sourceIdentity &&
                  iteration.completedSourceIdentity === verification.sourceIdentity &&
                  Boolean(iteration.combinedSha256) &&
                  iteration.outcome === "clean",
              );
            if (
              !project ||
              project.autopilotEnabled === false ||
              !criterion?.watching ||
              project.state === "STOPPED" ||
              campaign.state === "STOPPED"
            ) {
              reason = "supervision ended before verifying this request";
              settlement.classification = "SUPERVISION_ENDED";
            } else if (
              criterion.acceptanceCriteria !== verification.acceptanceCriteria ||
              (record.verificationScope &&
                campaign.directorConfig &&
                this.oneshotScope(campaign.directorConfig, record.workspaceKey) !==
                  record.verificationScope)
            ) {
              reason = "verification superseded by changed acceptance criteria or policy";
              settlement.classification = "SUPERSEDED";
            } else if (
              verified &&
              (verified === project.iterations.at(-1) || lineageVerified) &&
              !project.executorWait &&
              !project.findings.some((finding) => !finding.resolved) &&
              !project.campaignId &&
              (!project.pendingFeedbackRetry || project.pendingFeedbackRetry.disabled)
            ) {
              // SAIHANDOFF-12 §9: a standalone request's verification is durable
              // history -- when the campaign continued past it (a review reopen
              // fenced the mission's convergence), the request still settles
              // against its own verified source once supervision ends clean.
              // The conclusion key still binds the receipt to the exact source
              // and run the mission verified.
              const conclusionKey = `CONCLUSION|CLEAN_VERIFIED|${record.workspaceKey}|${verified.sourceIdentity}|${verified.runId}`;
              const conclusion =
                project.directorConclusionStatus === "CLEAN_VERIFIED" &&
                project.conclusionInputKey === directorConclusionInput(project) &&
                campaign.directorEvents?.findLast(
                  (event) => event.key === conclusionKey && event.state === "CLEAN_VERIFIED",
                );
              const requiresConclusion = Boolean(
                criterion.acceptanceCriteria.trim() ||
                project.verificationReceipt ||
                project.iterations.some((iteration) => iteration.remediationApplied),
              );
              if (!requiresConclusion || conclusion) {
                reason = `verification ${verified.campaignId} completed with outcome ${verified.outcome}`;
                settlement = {
                  ...settlement,
                  classification: "VERIFIED",
                  sourceIdentity: verified.sourceIdentity,
                  runId: verified.runId,
                  evidenceDigest: verified.combinedSha256,
                  conclusionEventId: conclusion ? conclusion.id : null,
                };
              }
            }
          }
          if (!reason && ended) {
            reason = `campaign ${campaign.autopilotId} ended in ${campaign.state}`;
          }
          if (!reason) return record;
          settled += 1;
          const settledCover = {
            ...record,
            state: "SETTLED" as const,
            settledAt: at,
            settleReason: reason,
            settlement,
          };
          updated.set(record.id, settledCover);
          return settledCover;
        }
        return record;
      });
      const byId = new Map(covers.map((record) => [record.id, record]));
      const next = covers.map((record) => {
        if (record.state === "QUEUED" && record.absorbedBy?.recordId) {
          const cover = byId.get(record.absorbedBy.recordId);
          if (cover?.state === "ADMITTED") return record;
          const proof = cover?.settlement;
          if (
            cover?.state === "SETTLED" &&
            proof?.classification === "VERIFIED" &&
            proof.coveringRequestId === cover.id &&
            proof.campaignId === record.absorbedBy.campaignId &&
            proof.verificationScope &&
            proof.verificationScope === record.verificationScope &&
            proof.executorSessionId === record.executorSessionId &&
            proof.executorTurnId === record.executorTurnId &&
            proof.runId &&
            proof.sourceIdentity &&
            proof.evidenceDigest
          ) {
            settled += 1;
            const shared = {
              ...record,
              state: "SETTLED" as const,
              settledAt: at,
              settlement: { ...proof, requestId: record.id },
              settleReason: `shared verification completed by request ${cover.id}: ${cover.settleReason ?? "covering campaign certified CLEAN_VERIFIED"}`,
              absorbedBy: {
                ...record.absorbedBy,
                reason: "linked request received the covering verification's actual outcome",
              },
            };
            updated.set(record.id, shared);
            return shared;
          }
          released += 1;
          const unlinked = {
            ...record,
            absorbedBy: null,
            lastAdmissionReason: `linked request ${record.absorbedBy.recordId} ended without verified coverage (${cover?.settleReason ?? cover?.state ?? "missing record"}); re-admitting independently`,
          };
          updated.set(record.id, unlinked);
          return unlinked;
        }
        return record;
      });
      return { result: { settled, released }, ...(updated.size ? { records: next } : {}) };
    });
  }

  async admitDirectorOneshots(trigger: {
    sessionId?: string | null;
    executorTurnId?: string | null;
    immediateRecordId?: string | null;
  }): Promise<{ admitted: number; settled: number; refused: number }> {
    const at = this.now();
    let { settled } = await this.settleOneshots(at);
    const candidates = await this.deps.store.updateDirectorOneshots((records) => {
      let changed = false;
      const next = records.map((record) => {
        if (record.state !== "QUEUED" || record.eligibleAt) return record;
        const immediate =
          record.id === trigger.immediateRecordId && record.executionMode !== "AFTER_TURN";
        const matchingTurn = Boolean(
          trigger.sessionId && trigger.sessionId === record.executorSessionId,
        );
        if (!immediate && !matchingTurn) return record;
        changed = true;
        return {
          ...record,
          eligibleAt: at,
          executionMode:
            record.executionMode ?? (immediate ? ("IMMEDIATE" as const) : ("AFTER_TURN" as const)),
          executorTurnId: trigger.executorTurnId ?? record.executorTurnId ?? null,
          dependency: null,
          nextAttemptAt: null,
        };
      });
      return changed ? { result: next, records: next } : { result: next };
    });
    if (
      !candidates.some(
        (record) => record.state === "QUEUED" || record.state === "ADMISSION_PENDING",
      )
    ) {
      return { admitted: 0, settled, refused: 0 };
    }
    const preferences = this.deps.readDirectorPreferences
      ? await this.boundedObservation(
          "Director one-shot preferences",
          this.deps.readDirectorPreferences(),
        ).catch(() => null)
      : null;
    let admitted = 0;
    let refused = 0;
    // SAIHANDOFF XXVI: no arbitrary ceiling on how many queued one-shots this
    // pass may examine; each admission is still gated by its own durable lease.
    for (const candidate of [...candidates].sort((a, b) =>
      (a.nextAttemptAt ?? a.enqueuedAt).localeCompare(b.nextAttemptAt ?? b.enqueuedAt),
    )) {
      if (trigger.immediateRecordId && candidate.id !== trigger.immediateRecordId) continue;
      if (candidate.state !== "QUEUED" && candidate.state !== "ADMISSION_PENDING") continue;
      if (candidate.absorbedBy?.recordId || this.admittingOneshots.has(candidate.id)) continue;
      if (
        candidate.nextAttemptAt &&
        Date.parse(candidate.nextAttemptAt) > Date.parse(at) &&
        !(
          candidate.dependency === "MODEL_CONFIG" &&
          this.oneshotDirectorConfig(candidate, preferences)
        )
      )
        continue;
      if (
        candidate.state === "QUEUED" &&
        !candidate.eligibleAt &&
        !this.deps.readDirectorOneshotBoundary
      )
        continue;

      this.admittingOneshots.add(candidate.id);
      try {
        const outcome = await this.admitOneshot(candidate, at, preferences);
        if (outcome === "admitted") admitted += 1;
        if (outcome === "refused") refused += 1;
        if (outcome === "settled") settled += 1;
      } finally {
        this.admittingOneshots.delete(candidate.id);
      }
    }
    return { admitted, settled, refused };
  }

  private async admitOneshot(
    candidate: ZaicodeDirectorOneshotRecord,
    at: string,
    preferences: ZaicodeDirectorConfig | null,
  ): Promise<"admitted" | "refused" | "settled" | null> {
    // SAIHANDOFF-6 §4 (T-686): a linked request waits for its compatible
    // in-flight verification; claiming ADMISSION_PENDING for a waiting
    // follower would burn its attempt budget on every wake. Checked BEFORE
    // the claim so a waiting link stays plain QUEUED.
    if (candidate.absorbedBy?.recordId) {
      const linked = this.deps.store
        .listDirectorOneshots()
        .find((entry) => entry.id === candidate.absorbedBy!.recordId);
      if (linked?.state === "ADMITTED") return null;
    }
    const existing = this.recoverOneshotAdmission(candidate);
    if (existing) {
      await this.updateOneshot(candidate.id, (current) =>
        current.state === "ADMISSION_PENDING"
          ? {
              ...current,
              state: "ADMITTED",
              campaignId: existing.autopilotId,
              dependency: null,
              nextAttemptAt: null,
            }
          : current,
      );
      this.wakeAdmittedOneshot(existing.autopilotId);
      return "admitted";
    }
    const initial = await this.updateOneshot(candidate.id, (current) => {
      if (current.state !== "QUEUED" && current.state !== "ADMISSION_PENDING") return current;
      if (current.admissionGeneration !== candidate.admissionGeneration) return current;
      return {
        ...current,
        state: "ADMISSION_PENDING",
        admissionCampaignId: current.admissionCampaignId ?? randomUUID(),
        admissionGeneration: (current.admissionGeneration ?? 0) + 1,
        attempts: current.attempts + 1,
      };
    });
    if (
      !initial ||
      initial.state !== "ADMISSION_PENDING" ||
      initial.admissionGeneration !== (candidate.admissionGeneration ?? 0) + 1
    )
      return null;
    let record: ZaicodeDirectorOneshotRecord = initial;
    try {
      if (this.deps.readDirectorOneshotBoundary) {
        const boundary = await this.boundedObservation(
          "Director one-shot executor boundary",
          this.deps.readDirectorOneshotBoundary(record),
        );
        if (!boundary.ready) {
          if (boundary.terminal) {
            await this.updateOneshot(record.id, (current) =>
              this.ownsOneshotAdmission(current, record)
                ? { ...current, state: "SETTLED", settledAt: at, settleReason: boundary.reason }
                : current,
            );
            return "refused";
          }
          if (boundary.turnId)
            await this.updateOneshot(record.id, (current) =>
              this.ownsOneshotAdmission(current, record)
                ? { ...current, executorTurnId: boundary.turnId! }
                : current,
            );
          await this.deferOneshot(record, "EXECUTOR", boundary.reason);
          return "refused";
        }
        const claimed = record;
        const refreshed = await this.updateOneshot(record.id, (current) =>
          this.ownsOneshotAdmission(current, claimed)
            ? { ...current, eligibleAt: current.eligibleAt ?? at, executorTurnId: boundary.turnId }
            : current,
        );
        if (!refreshed || !this.ownsOneshotAdmission(refreshed, claimed)) return null;
        record = refreshed;
      }
      // SAIHANDOFF-6 §5 (T-686): the saved policy appears by operator action,
      // so a request without one durably waits for configuration instead of
      // being consumed after a bounded attempt count.
      const config =
        this.oneshotDirectorConfig(record, preferences) ??
        this.oneshotDirectorConfig(record, this.liveSavedDirectorPolicyFor(record.workspaceKey));
      // SAIHANDOFF-6 §4 (T-686): only a genuinely compatible in-flight
      // verification may cover this request -- same workspace, executor
      // session, and COMPLETED TURN identity, with matching acceptance
      // criteria for attached intents. The link settles from the cover's
      // actual objective outcome, never before coverage.
      const scope = config ? this.oneshotScope(config, record.workspaceKey) : null;
      const cover = config
        ? this.deps.store
            .listDirectorOneshots()
            .find(
              (entry) =>
                entry.id !== record.id &&
                entry.state === "ADMITTED" &&
                entry.campaignId &&
                (entry.verification || entry.standaloneSourceIdentity) &&
                entry.verificationScope === scope &&
                entry.executorSessionId &&
                entry.executorSessionId === record.executorSessionId &&
                entry.workspaceKey === record.workspaceKey &&
                entry.executorTurnId != null &&
                entry.executorTurnId === record.executorTurnId &&
                (!entry.verification ||
                  entry.verification.acceptanceCriteria === config.projects[0]?.acceptanceCriteria),
            )
        : undefined;
      const coveredSource = cover?.verification?.sourceIdentity ?? cover?.standaloneSourceIdentity;
      if (
        cover &&
        coveredSource &&
        coveredSource !== "unknown" &&
        !coveredSource.startsWith("partial:") &&
        coveredSource ===
          (await this.observeSourceIdentity(
            "Director shared verification source",
            record.workspacePath,
            true,
          ))
      ) {
        await this.updateOneshot(record.id, (current) =>
          this.ownsOneshotAdmission(current, record)
            ? {
                ...current,
                state: "QUEUED" as const,
                verificationScope: scope!,
                absorbedBy: {
                  campaignId: cover.campaignId,
                  recordId: cover.id,
                  reason:
                    "linked to the compatible in-flight verification for this session and turn",
                },
                dependency: null,
                nextAttemptAt: null,
              }
            : current,
        );
        return "refused";
      }
      const owner = this.oneshotWorkspaceOwner(record);
      if (!config) {
        await this.deferOneshot(
          record,
          "MODEL_CONFIG",
          "no saved Director policy for this workspace; durably waiting for configuration",
        );
        return "refused";
      }
      if (owner) {
        // SAIHANDOFF-6 §4 (T-686): a mission merely watching the workspace is
        // not coverage. attachOneshot registers a real durable verification
        // intent with the owning mission and wakes it; when the mission cannot
        // currently verify, the request waits (WORKSPACE) rather than being
        // silently settled.
        const attached = await this.attachOneshot(record, owner, config);
        if (!attached)
          await this.deferOneshot(
            record,
            "WORKSPACE",
            "workspace is owned by a mission that cannot currently verify this request",
          );
        return attached ? "admitted" : "refused";
      }
      await this.startCampaign(
        {
          operatorActionId: record.operatorActionId,
          mode: "UNTIL_CLEAN",
          directorConfig: config,
          projects: [
            {
              workspaceKey: record.workspaceKey,
              workspacePath: record.workspacePath,
              projectName: record.projectName,
              ...(record.executorSessionId ? { executorSessionId: record.executorSessionId } : {}),
            },
          ],
        },
        record,
      );
      return "admitted";
    } catch (error) {
      const message = errorText(error);
      const current = this.deps.store
        .listDirectorOneshots()
        .find((entry) => entry.id === record.id);
      if (current?.state === "CANCELLED") return null;
      const committed = current && this.recoverOneshotAdmission(current);
      if (committed) {
        this.wakeAdmittedOneshot(committed.autopilotId);
        await this.updateOneshot(record.id, (latest) =>
          this.ownsOneshotAdmission(latest, record)
            ? {
                ...latest,
                state: "ADMITTED",
                campaignId: committed.autopilotId,
                dependency: null,
                nextAttemptAt: null,
              }
            : latest,
        );
        return "admitted";
      }
      await this.deferOneshot(record, "STORAGE", message);
      return "refused";
    }
  }

  private async attachOneshot(
    record: ZaicodeDirectorOneshotRecord,
    owner: ZaicodeAuditAutopilotCampaign,
    config: ZaicodeDirectorConfig,
  ): Promise<boolean> {
    const sourceIdentity = await this.observeSourceIdentity(
      "Director one-shot attachment source identity",
      record.workspacePath,
      true,
    );
    if (!sourceIdentity || sourceIdentity === "unknown" || sourceIdentity.startsWith("partial:"))
      return false;
    const attached = await this.deps.store.withCampaign(owner.autopilotId, async () => {
      const campaign = this.deps.store.load(owner.autopilotId);
      const project = campaign?.projects.find(
        (entry) => entry.workspaceKey === record.workspaceKey,
      );
      const projectConfig = campaign?.directorConfig?.projects.find(
        (entry) => entry.workspaceKey === record.workspaceKey,
      );
      if (
        !campaign?.directorConfig?.enabled ||
        campaign.mode !== "UNTIL_CLEAN" ||
        campaign.missionPolicy?.revokedAt ||
        campaign.state === "PAUSED" ||
        campaign.state === "STOPPED" ||
        !project ||
        !projectConfig?.watching ||
        ["PAUSED", "STOPPED", "BLOCKED", "WAITING_AUTHORIZATION"].includes(project.state) ||
        project.workspacePath.replace(/\\/g, "/").toLowerCase() !==
          record.workspacePath.replace(/\\/g, "/").toLowerCase() ||
        this.oneshotScope(campaign.directorConfig, record.workspaceKey) !==
          this.oneshotScope(config, record.workspaceKey) ||
        (record.executorSessionId && project.lastExecutorSessionId !== record.executorSessionId)
      )
        return false;
      const admitted = await this.updateOneshot(record.id, (current) =>
        this.ownsOneshotAdmission(current, record)
          ? {
              ...current,
              state: "ADMITTED",
              campaignId: campaign.autopilotId,
              verificationScope: this.oneshotScope(config, record.workspaceKey),
              absorbedBy: {
                campaignId: campaign.autopilotId,
                recordId: null,
                reason: "verification requested from the owning mission",
              },
              verification: {
                afterIteration:
                  project.campaignId && project.sourceIdentity === sourceIdentity
                    ? project.iteration - 1
                    : project.iteration,
                sourceIdentity,
                acceptanceCriteria: projectConfig.acceptanceCriteria,
                sourceMode: "LATEST",
              },
              dependency: null,
              nextAttemptAt: null,
            }
          : current,
      );
      return admitted?.state === "ADMITTED" && admitted.campaignId === campaign.autopilotId;
    });
    if (attached) this.wakeAdmittedOneshot(owner.autopilotId);
    return attached;
  }

  private attachedVerifications(autopilotId: string): ZaicodeDirectorOneshotRecord[] {
    try {
      return this.deps.store
        .listDirectorOneshots()
        .filter(
          (record) =>
            record.state === "ADMITTED" && record.campaignId === autopilotId && record.verification,
        );
    } catch (error) {
      this.deps.logger?.warn("ZAICODE Director could not read attached one-shot requests", error);
      return [];
    }
  }

  async archive(autopilotId: string) {
    return archiveOneDirectorCampaign(
      this.deps,
      autopilotId,
      () => this.now(),
      (c, ts) => this.commit(c, ts),
    );
  }
  async archiveFinished() {
    return archiveAllFinishedDirectorCampaigns(
      this.deps,
      () => this.now(),
      (c, ts) => this.commit(c, ts),
    );
  }
  async listDirectorHistory(query?: ZaicodeDirectorHistoryQuery) {
    return queryDirectorHistory(this.deps, query);
  }
  async listDirectorLiveEvents(params?: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    afterSequence?: number;
    limit?: number;
  }) {
    return queryDirectorLiveEvents(this.deps, params);
  }
  async listDirectorConversations(params?: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    limit?: number;
  }) {
    return queryDirectorConversations(this.deps, params);
  }
  async listDirectorHandoffs(params?: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    limit?: number;
  }) {
    return queryDirectorHandoffs(this.deps, params);
  }
  async readDirectorHandoff(autopilotId: string, handoffId: string) {
    return queryDirectorHandoff(this.deps, autopilotId, handoffId);
  }
  async readDirectorAuditReport(auditCampaignId: string) {
    return queryDirectorAuditReport(this.deps, auditCampaignId);
  }
  async askDirectorModel(request: ZaicodeDirectorChatRequest) {
    return runDirectorModelChat(
      this.deps,
      request,
      () => this.now(),
      (c, ts) => this.commit(c, ts),
    );
  }
  async updateDirectorConfig(autopilotId: string, config: ZaicodeDirectorConfig) {
    return this.mutate(autopilotId, (c) => applyDirectorConfigUpdate(c, config, this.now()));
  }

  /**
   * SAIHANDOFF XXVII §3: one authoritative global concurrency policy.
   *
   * Every Director-enabled campaign that still holds its workspace receives the
   * same concurrency fields, whatever its project set is. Only the budgets'
   * concurrency moves: no model, prompt, project, trigger or mission generation
   * is rewritten, and no campaign is stopped or recreated. Each updated campaign
   * is woken so the scheduler reconsiders it immediately instead of waiting for
   * its next incidental tick.
   */
  async updateConcurrencyPolicy(policy: ZaicodeDirectorConcurrencyBudget) {
    validateDirectorConcurrencyBudget(policy);
    const updated: string[] = [];
    const skipped: string[] = [];
    for (const listed of this.deps.store.list()) {
      const autopilotId = listed.autopilotId;
      if (!listed.directorConfig?.enabled || !zaicodeAuditAutopilotHoldsWorkspace(listed.state)) {
        skipped.push(autopilotId);
        continue;
      }
      const changed = await this.deps.store.withCampaign(autopilotId, () => {
        const campaign = this.deps.store.load(autopilotId);
        if (
          !campaign?.directorConfig?.enabled ||
          !zaicodeAuditAutopilotHoldsWorkspace(campaign.state)
        )
          return null;
        campaign.directorConfig = applyDirectorConcurrencyPolicy(campaign.directorConfig, policy);
        this.commit(campaign, campaign.updatedAt);
        return campaign;
      });
      if (!changed) {
        skipped.push(autopilotId);
        continue;
      }
      updated.push(autopilotId);
      this.wakeAdmittedOneshot(autopilotId);
    }
    return { updated, skipped };
  }
  async pause(autopilotId: string) {
    const campaign = await this.mutate(autopilotId, (campaign) => {
      if (zaicodeAuditAutopilotPause(campaign, this.now()))
        this.cancelSupervisoryConsultations(autopilotId);
    });
    if (campaign?.state === "PAUSED") {
      await cancelDirectReviewJobs(this.jobCancellation, campaign);
      await cancelQueuedRepairJobs(this.jobCancellation, campaign);
      await this.resourceLeases.release({ autopilotId });
    }
    return campaign;
  }
  async resume(autopilotId: string) {
    return this.mutate(autopilotId, (c) => zaicodeAuditAutopilotResume(c, this.now()));
  }
  /**
   * A report rejected by an outdated artifact gate is a recoverable
   * orchestration failure, not a verdict about the audited project. Re-open
   * only a BLOCKED project whose own block is AUDIT_INCOMPLETE, and only when
   * its audit campaign was left in `blocked` with the same report on disk.
   * Operator pauses, stops, source drift and no-progress stays are untouched.
   */
  async retryRejectedAudit(
    autopilotId: string,
    workspaceKey: string,
  ): Promise<{
    recovered: boolean;
    reason: string;
  }> {
    return this.deps.store.withCampaign(autopilotId, async () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign) return { recovered: false, reason: "campaign or project not found" };
      return this.retryRejectedAuditLocked(campaign, workspaceKey);
    });
  }

  /**
   * T-647 §3: the recovery body, for callers that ALREADY hold the campaign lock.
   *
   * step() runs inside `withCampaign`, and the lock is not reentrant. Calling the
   * public method from there queued the retry behind the lock its own caller was
   * holding, which wedged the campaign forever. Both entry points now mutate the
   * SAME loaded campaign object, so a step cannot later commit an older snapshot
   * over the state this recovery wrote.
   */
  private async retryRejectedAuditLocked(
    campaign: ZaicodeAuditAutopilotCampaign,
    workspaceKey: string,
  ): Promise<{ recovered: boolean; reason: string }> {
    const project = campaign.projects.find((entry) => entry.workspaceKey === workspaceKey);
    if (!project) return { recovered: false, reason: "campaign or project not found" };
    if (project.state !== "BLOCKED" || project.stop?.code !== "AUDIT_INCOMPLETE") {
      return {
        recovered: false,
        reason: `project is ${project.state} (${project.stop?.code ?? "no stop code"})`,
      };
    }
    const campaignId = project.iterations.at(-1)?.campaignId;
    if (!campaignId)
      return { recovered: false, reason: "no audit campaign bound to the blocked iteration" };
    let audit: ZaicodeAuditCampaign | null;
    try {
      audit = await this.boundedObservation(
        "audit campaign read",
        this.deps.audit.getCampaign(campaignId),
      );
    } catch (error) {
      return {
        recovered: false,
        reason: `audit campaign read did not answer (${errorText(error)}); no recovery decision was made`,
      };
    }
    // §8 settlement reconciliation: a retry whose caller stopped waiting may
    // still have landed. The audit's own durable status says so, and re-opening
    // from it is the late-success path -- never a second mutating dispatch.
    if (audit && (audit.status === "running" || audit.status === "planned")) {
      const at = this.now();
      project.state = "RUNNING";
      project.stop = null;
      campaign.updatedAt = at;
      this.commit(campaign, at);
      return {
        recovered: true,
        reason: `re-opened ${project.projectName}: ${campaignId} is already ${audit.status}`,
      };
    }
    const rejected = audit?.waves.find((wave) => wave.rejectReason);
    if (!audit || audit.status !== "blocked" || !rejected) {
      return { recovered: false, reason: "audit is not blocked on a rejected report" };
    }
    // §7 of the existing contract (tests I/M): a report that LANDED and was
    // refused is a real stop. Re-dispatching that wave would either reproduce
    // the rejection or pass on different text and bury why the first report was
    // refused. Only a wave that wrote nothing is recoverable by re-dispatch.
    const stuck = audit.waves[audit.currentWaveIndex ?? 0];
    const knownWave =
      stuck && ZAICODE_AUDIT_QUICK3_PROFILE.waves.some((wave) => wave.id === stuck.waveId);
    let landed: string | null = null;
    if (stuck && typeof this.deps.audit.readReport === "function") {
      try {
        landed = await this.boundedObservation(
          "audit report read",
          this.deps.audit.readReport(campaignId, stuck.waveId),
        );
      } catch (error) {
        // T-649 §11: an unread report is not proof that no report landed.
        return {
          recovered: false,
          reason: `audit report read did not answer (${errorText(error)}); re-dispatching on an unread artifact is refused`,
        };
      }
    }
    // T-686 §10: a report that LANDED and was refused is preserved as evidence
    // by the audit service's retry (`rejected/<attempt>-<name>`), and the same
    // wave is re-dispatched with the validator's refusal in its prompt. This is
    // a BOUNDED correction, not a silent replay: the wave's own attempt counter
    // is the budget, so an unfixable report still ends as a justified block.
    const nothingLanded = landed === null || landed.trim().length === 0;
    const lastAttempt = stuck?.attempt ?? 0;
    if (!stuck || !knownWave || stuck.resultSha256) {
      return {
        recovered: false,
        reason: "the audit is not blocked on a refusable report this campaign can correct",
      };
    }
    if (!nothingLanded && lastAttempt >= ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT) {
      return {
        recovered: false,
        reason: `the rejected report's corrective attempts are exhausted (${lastAttempt}/${ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT})`,
      };
    }
    // T-637: one silently hung retry used to freeze the whole heartbeat,
    // starving a sibling project that was only waiting on its executor.
    let retry: Awaited<ReturnType<typeof this.deps.audit.retry>> | null = null;
    try {
      retry = await withDeadline(
        this.beginAuditRetry(campaignId),
        this.deps.retryTimeoutMs ?? 60_000,
        "audit retry",
      );
    } catch (error) {
      this.deps.logger?.warn(
        `ZAICODE autopilot: retry of rejected audit ${campaignId} did not answer`,
        error,
      );
      return {
        recovered: false,
        reason: `audit retry did not answer (${errorText(error)})${
          this.auditRetryInFlight.has(campaignId)
            ? "; settlement will be reconciled on a later tick"
            : ""
        }`,
      };
    }
    if (!retry || retry.status !== "running") {
      return {
        recovered: false,
        reason: `audit retry refused (${retry?.status ?? "campaign gone"})`,
      };
    }
    // Fencing check: a late retry response must never reopen a campaign that
    // was stopped, paused, or revoked while retry() was awaiting.
    const latest = this.deps.store.load(campaign.autopilotId);
    if (
      campaign.state === "STOPPED" ||
      campaign.state === "PAUSED" ||
      latest?.state === "STOPPED" ||
      latest?.state === "PAUSED" ||
      latest?.missionPolicy?.revokedAt
    ) {
      return { recovered: false, reason: "campaign stopped or revoked while retry was in flight" };
    }
    const at = this.now();
    project.state = "RUNNING";
    project.stop = null;
    campaign.updatedAt = at;
    this.commit(campaign, at);
    return {
      recovered: true,
      reason: `re-opened ${project.projectName} and retried ${rejected.waveId}`,
    };
  }

  /**
   * T-647 §8: per-audit-campaign ownership of one mutating retry.
   *
   * withDeadline only stops the CALLER waiting. Launching another audit.retry()
   * for the same campaign because the first outlived its deadline would put two
   * mutating operations on one audit. A later tick observes the same promise;
   * once it settles, the audit's durable status is the reconciliation.
   */
  private readonly auditRetryInFlight = new Map<
    string,
    Promise<Awaited<ReturnType<ZaicodeAuditAutopilotAuditPort["retry"]>>>
  >();

  private beginAuditRetry(
    campaignId: string,
  ): Promise<Awaited<ReturnType<ZaicodeAuditAutopilotAuditPort["retry"]>>> {
    const existing = this.auditRetryInFlight.get(campaignId);
    if (existing) return existing;
    const started = this.deps.audit.retry(campaignId);
    this.auditRetryInFlight.set(campaignId, started);
    const clear = () => {
      if (this.auditRetryInFlight.get(campaignId) === started) {
        this.auditRetryInFlight.delete(campaignId);
      }
    };
    void started.then(clear, clear);
    return started;
  }

  private redispatchAuditWave(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    audit: ZaicodeAuditCampaign,
    retry: { waveId: string; attempt: number; reason: string },
    at: string,
  ): string {
    let leaseId: string | null = null;
    if (campaign.directorConfig?.enabled) {
      // SAIHANDOFF XXVII §5: a retry reserves through the SAME adaptive fact
      // the dispatch gate used, not the static budget alone.
      const acquired = this.deps.store.acquireAuditSlot({
        autopilotId: campaign.autopilotId,
        workspaceKey: project.workspaceKey,
        capacity: directorConcurrencyCap(
          campaign.directorConfig.budgets,
          this.adaptiveCapacityFor(campaign),
        ),
        at,
      });
      if (!acquired.acquired)
        return `${project.projectName}: waiting for an audit slot to retry ${retry.waveId}`;
      leaseId = acquired.lease.leaseId;
      this.deps.store.bindAuditSlot(leaseId, audit.campaignId);
    }
    const release = () => {
      if (leaseId) this.deps.store.releaseAuditSlot({ leaseId });
    };
    const reserved = reserveDirectorCallsOrStop(
      campaign,
      project,
      {
        reservationKey: `${audit.campaignId}:${retry.waveId}:redispatch:${retry.attempt + 1}`,
        auditCampaignId: audit.campaignId,
        calls: 1,
        isNewIteration: false,
        at,
      },
      (c, ts) => this.commit(c, ts),
    );
    if (!reserved.ok) {
      release();
      if (campaign.directorBudget)
        settleDirectorAuditReservation(campaign.directorBudget, audit, at);
      return reserved.stopAction;
    }
    void this.beginAuditRetry(audit.campaignId).then(
      (outcome) => {
        if (outcome?.status === "running" || outcome?.status === "planned")
          this.wakeAdmittedOneshot(campaign.autopilotId);
        else release();
      },
      (error: unknown) => {
        // The audit owner may have written the next attempt. The next step
        // reconciles that durable state before giving the slot to another wave.
        this.deps.logger?.warn(
          `ZAICODE audit retry outcome uncertain (${audit.campaignId})`,
          error,
        );
      },
    );
    return `${project.projectName}: wave ${retry.waveId} ${retry.reason}; retry ${retry.attempt + 1} keeps this iteration open`;
  }

  async stop(
    autopilotId: string,
    reason = "the operator stopped this campaign",
  ): Promise<ZaicodeAuditAutopilotCampaign | null> {
    this.cancelSupervisoryConsultations(autopilotId);
    // Stop the in-flight audits FIRST, outside the campaign lock: cancelling a
    // wave talks to the job worker and can take a while, and holding the
    // campaign lock across that would block every observation meanwhile.
    const current = this.deps.store.load(autopilotId);
    const running = current?.projects.filter((project) => project.campaignId !== null) ?? [];
    const stopped: string[] = [];
    const stuck: string[] = [];
    for (const project of running) {
      try {
        const after = await this.deps.audit.cancel(project.campaignId!);
        // A cancel that leaves the campaign running means the worker refused to
        // stop. The work is still going, so the parent must not claim it ended.
        if (after && !["cancelled", "complete", "blocked"].includes(after.status))
          stuck.push(project.projectName);
        else {
          stopped.push(project.projectName);
          // A cancelled audit no longer holds a global slot; a stuck one does.
          if (project.campaignId)
            this.deps.store.releaseAuditSlot({ auditCampaignId: project.campaignId });
        }
      } catch (error) {
        this.deps.logger?.warn(
          `ZAICODE autopilot: could not cancel ${project.projectName}'s audit`,
          error,
        );
        stuck.push(project.projectName);
      }
    }
    // Fence & abort any hanging settlement before recording Stop.
    this.auditSettleSlot?.cancel();
    const campaign = await this.mutate(autopilotId, (entry) => {
      const stopAt = this.now();
      zaicodeAuditAutopilotStop(entry, stopAt, reason);
      this.cancelSupervisoryConsultations(autopilotId);
      entry.missionGeneration = (entry.missionGeneration ?? 1) + 1;
      if (entry.missionPolicy) {
        entry.missionPolicy = revokeDirectorMission(entry.missionPolicy, stopAt);
      }
      // Explicit Stop permanently disables pending feedback retries (SAIHANDOFF-25 §8).
      for (const project of entry.projects) {
        if (project.pendingFeedbackRetry) {
          project.pendingFeedbackRetry = { ...project.pendingFeedbackRetry, disabled: true };
        }
        const pending = project.pendingSupervisoryDecision;
        if (pending && entry.directorBudget) {
          settleDirectorSingleReservation(
            entry.directorBudget,
            pending.reservationKey,
            0,
            stopAt,
            true,
          );
        }
        project.pendingSupervisoryDecision = null;
        // T-784: a stopped campaign owns no pending Director stage. Leaving
        // REQUESTING_DIRECTOR_DECISION published made the console describe a
        // decision nobody would ever request again.
        project.directorLifecycle = undefined;
      }
      if (entry.directorBudget) settleOpenReservationsOnStop(entry.directorBudget, stopAt);
      if (stuck.length > 0) {
        entry.stop = {
          by: "operator",
          code: null,
          reason: `${reason} — still running and could not be interrupted: ${stuck.join(", ")}`,
          at: stopAt,
        };
      }
      const firstProject = entry.directorConfig ? entry.projects[0] : undefined;
      if (firstProject) {
        appendBoundedDirectorEvent(this.deps.store, entry, {
          id: `director-stop:${entry.autopilotId}:${Date.parse(stopAt) || Date.now()}`,
          at: stopAt,
          kind: "OPERATOR_REQUESTED_REVIEW",
          key: `director-stop|${entry.autopilotId}|${stopAt}`,
          project: firstProject.projectName,
          workspaceKey: firstProject.workspaceKey,
          state: "STOPPED",
          stage: null,
          sourceHead: firstProject.sourceIdentity ?? "",
          modelIdentity: entry.directorConfig?.modelId ?? null,
          policyFingerprint: null,
          sourceOrigin: "operator",
          evidence: [
            `campaign stopped: ${reason}`,
            ...(stopped.length ? [`cancelled audits: ${stopped.join(", ")}`] : []),
            ...(stuck.length ? [`still running: ${stuck.join(", ")}`] : []),
          ],
        });
      }
    });
    if (campaign) {
      await cancelDirectReviewJobs(this.jobCancellation, campaign);
      // T43: Stop has cleared each project's audit, so the repairs it queued
      // are found through the campaign as it stood before Stop.
      if (current) await cancelQueuedRepairJobs(this.jobCancellation, current);
      await this.resourceLeases.release({ autopilotId });
    }
    this.deps.logger?.info?.(
      `ZAICODE autopilot ${autopilotId}: stopped (${stopped.length} audit(s) cancelled` +
        `${stuck.length ? `, ${stuck.length} still running` : ""})`,
    );
    return campaign;
  }

  private get jobCancellation(): DirectorJobCancellation {
    return { deps: this.deps, bounded: (label, operation) => this.boundedObservation(label, operation) };
  }

  private async mutate(
    autopilotId: string,
    change: (campaign: ZaicodeAuditAutopilotCampaign) => void,
  ): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.deps.store.withCampaign(autopilotId, () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign) return null;
      change(campaign);
      this.commit(campaign, campaign.updatedAt);
      return campaign;
    });
  }

  /**
   * One tick: advance every live project by exactly one safe step.
   *
   * Safe means the step follows from durable state alone. A project whose audit
   * is still running gets no new dispatch, so a restart resumes observation
   * instead of duplicating work that already exists. A project waiting on an
   * executor is OBSERVED, not dispatched: the tick reads the published layer's
   * own lifecycle and only opens a new audit once that layer is closed and the
   * tree moved.
   */
  /**
   * T-647 §8: bounded step requests.
   *
   * A step that outlives its caller's deadline still owns the campaign lock, so
   * every later tick used to queue another full pass behind it. Callers now
   * join the ONE in-flight pass for this campaign instead of enqueueing more
   * unresolved work against the same lock.
   */
  private readonly stepsInFlight = new Map<
    string,
    Promise<ZaicodeAuditAutopilotStepResult | null>
  >();

  /**
   * T-649 §10: every external observation runs under the campaign lock, so an
   * answer that never arrives would own the lock (and therefore operator
   * Stop/Pause) forever. The bound turns that into OBSERVATION_DEFERRED; the
   * caller makes no decision from a state it could not read.
   */
  private async boundedObservation<T>(label: string, operation: Promise<T>): Promise<T> {
    return withDeadline(operation, this.deps.observationTimeoutMs ?? 30_000, label);
  }

  /**
   * T32: start a job this autopilot queued and is waiting on. The queue's
   * single-flight claim makes a repeat (or a race with the queue's own pump)
   * harmless. Null when the port cannot start jobs or the attempt failed.
   */
  private async startOwnQueuedJob(jobId: string): Promise<{ status: string } | null> {
    const started = this.deps.jobs.dispatchForOwner?.(jobId) ?? Promise.resolve(null);
    return this.boundedObservation("own queued job start", started).catch(() => null);
  }

  private async observeSourceIdentity(
    label: string,
    workspacePath: string,
    fresh = false,
  ): Promise<string> {
    const controller = new AbortController();
    try {
      return await this.boundedObservation(
        label,
        this.deps.audit.sourceIdentityOf(workspacePath, controller.signal, { fresh }),
      );
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  }

  /**
   * `audit.settle()` is a mutating reconciliation. A caller that stops waiting
   * must not authorize a second one: the same promise stays owned here and a
   * later tick joins it. Once it settles, the audit's durable state is the
   * reconciliation.
   */
  private auditSettleSlot: InFlightOperationSlot | null = null;

  private auditSettle(): InFlightOperationSlot {
    // T-671 D03/D04: lazily bound, because the observation budget comes from deps.
    this.auditSettleSlot ??= new InFlightOperationSlot(this.deps.observationTimeoutMs ?? 30_000);
    return this.auditSettleSlot;
  }

  /** Single-flight while healthy; null means "not this tick" (abandoned + cooling down). */
  private beginAuditSettle(): Promise<void> | null {
    return this.auditSettle().acquire(() => this.deps.audit.settle());
  }

  private abandonAuditSettle(settle: Promise<void>): void {
    if (this.auditSettle().abandon(settle)) {
      this.deps.logger?.warn("ZAICODE autopilot: abandoned a settle that did not answer", {
        event: "audit.settle.abandoned",
      });
    }
  }

  private readonly landingWakes = new Map<string, () => void>();

  /**
   * T-686 §5: a durable event can arrive while a pass is in flight in a window
   * where no landing drain is listening -- before the drain registers its wake,
   * after that wake was removed, or on its final permitted round. The event
   * itself is durable, but the caller then joins the existing promise and would
   * otherwise wait for the next heartbeat. Exactly one follow-up pass per
   * campaign is remembered here and served when the current pass lands. A wake
   * that WAS delivered already authorizes work, so it records nothing.
   */
  private readonly pendingSteps = new Set<string>();

  step(autopilotId: string): Promise<ZaicodeAuditAutopilotStepResult | null> {
    const inFlight = this.stepsInFlight.get(autopilotId);
    if (inFlight) {
      const wake = this.landingWakes.get(autopilotId);
      if (wake) wake();
      else this.pendingSteps.add(autopilotId);
      return inFlight;
    }
    // One step is one mechanical tick PLUS the landing of the consultations that
    // tick itself queued (SAIHANDOFF §11): a caller awaiting a step observes the
    // decision's dispatched effect in the same tick, never a later microtask.
    // The mechanical body still completes first, so executor observation, audit
    // dispatch and queue admission stay responsive while a slow provider call is
    // pending. The landing is patience-bounded and races: an unresponsive
    // consultation is abandoned to its background wake, never an unbounded
    // hold, and one stalled consult never delays a sibling's landed decision.
    const running = (async () => {
      let result = await this.runStep(autopilotId);
      this.admitSupervisoryConsultations();
      const deadline = Date.now() + (this.deps.observationTimeoutMs ?? 30_000);
      for (let round = 0; round < 3; round += 1) {
        const operations = [...this.supervisoryInFlight.values()].filter(
          (operation) =>
            operation.request.autopilotId === autopilotId &&
            operation.completion &&
            !operation.landed,
        );
        if (operations.length === 0) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const wake = Promise.withResolvers<void>();
        this.landingWakes.set(autopilotId, wake.resolve);
        let landed: boolean;
        try {
          await withDeadline(
            Promise.race([wake.promise, ...operations.map((operation) => operation.completion!)]),
            remaining,
            "Director consultation landing",
          );
          landed = true;
        } catch {
          landed = false;
        } finally {
          this.landingWakes.delete(autopilotId);
        }
        // A consult observed landing here is applied by the follow-up tick
        // below; its background wake must not fire a redundant step with a
        // stale clock. Abandoned consults keep their wake.
        if (landed) {
          const completed = operations.filter((operation) => operation.landed);
          this.admitSupervisoryConsultations();
          const followup = await this.runStep(autopilotId);
          if (followup) {
            result = followup;
            for (const operation of completed) operation.reconciled = true;
          }
        } else break;
      }
      return result;
    })();
    this.stepsInFlight.set(autopilotId, running);
    const land = () => {
      if (this.stepsInFlight.get(autopilotId) === running) this.stepsInFlight.delete(autopilotId);
      this.admitSupervisoryConsultations();
      if (this.pendingSteps.delete(autopilotId) && !this.stepsInFlight.has(autopilotId)) {
        void this.deps.store
          .runDetached(() => this.step(autopilotId))
          .catch((error: unknown) =>
            this.deps.logger?.warn("ZAICODE Director follow-up step failed", error),
          );
      }
    };
    void running.then(land, land);
    return running;
  }

  // Only projects requesting consultation during an ordinary Host step enter
  // this FIFO. Waiting projects have one entry and do not hold a provider slot.
  private readonly supervisoryQueue = new Map<string, SupervisoryRequest>();
  private readonly supervisoryInFlight = new Map<string, SupervisoryOperation>();

  private supervisoryKey(autopilotId: string, workspaceKey: string): string {
    return `${autopilotId}\0${workspaceKey}`;
  }

  private cancelSupervisoryConsultations(autopilotId: string, workspaceKey?: string): void {
    for (const [key, request] of this.supervisoryQueue) {
      if (
        request.autopilotId === autopilotId &&
        (!workspaceKey || request.workspaceKey === workspaceKey)
      ) {
        this.supervisoryQueue.delete(key);
      }
    }
    for (const { request, controller } of this.supervisoryInFlight.values()) {
      if (
        request.autopilotId === autopilotId &&
        (!workspaceKey || request.workspaceKey === workspaceKey)
      ) {
        controller.abort();
      }
    }
  }

  private admitSupervisoryConsultations(): void {
    for (const [key, request] of this.supervisoryQueue) {
      // SAIHANDOFF XXVI: one consultation per queued workspace, no fixed ceiling.
      if (this.supervisoryInFlight.has(key)) continue;
      this.supervisoryQueue.delete(key);
      const operation: SupervisoryOperation = {
        request,
        controller: new AbortController(),
        providerCall: null,
        completion: null,
      };
      this.supervisoryInFlight.set(key, operation);
      operation.completion = this.runSupervisoryConsultation(key, operation).catch(
        (error: unknown) =>
          this.deps.logger?.warn(
            `ZAICODE Director consultation failed (${request.workspaceKey})`,
            error,
          ),
      );
    }
  }

  private async runSupervisoryConsultation(
    key: string,
    operation: SupervisoryOperation,
  ): Promise<void> {
    const { request, controller } = operation;
    const generate = this.deps.generateDirectorText!;
    try {
      const outcome = await runDirectorSupervisoryDecisionNonBlocking({
        deps: {
          ...this.deps,
          telemetry: this.telemetry,
          generateDirectorText: async (params) => {
            const timeout = AbortSignal.timeout(
              this.deps.supervisoryInferenceTimeoutMs ?? SUPERVISORY_INFERENCE_TIMEOUT_MS,
            );
            const signal = AbortSignal.any([controller.signal, timeout]);
            signal.throwIfAborted();
            const call = generate({ ...params, signal });
            operation.providerCall = call;
            const aborted = Promise.withResolvers<never>();
            const rejectOnAbort = () => aborted.reject(signal.reason);
            signal.addEventListener("abort", rejectOnAbort, { once: true });
            if (signal.aborted) rejectOnAbort();
            try {
              return await Promise.race([call, aborted.promise]);
            } catch (error) {
              // Round 2 (abandon pattern): the caller-side race settled by
              // timeout/abort while the transport may still be hung. The
              // in-flight slot is released NOW (identity-checked) so the
              // next queued consult for this workspace can admit; the late
              // transport settle becomes a no-op. Fencing is unchanged: the
              // pending decision's reservationKey/decisionId check in
              // Phase 3 already discards a late reply that no longer owns
              // the decision, and the signal stays aborted for cooperative
              // callees.
              if (signal.aborted && !operation.abandoned) {
                operation.abandoned = true;
                if (this.supervisoryInFlight.get(key) === operation) {
                  this.supervisoryInFlight.delete(key);
                }
                this.admitSupervisoryConsultations();
              }
              throw error;
            } finally {
              signal.removeEventListener("abort", rejectOnAbort);
            }
          },
        },
        store: this.deps.store,
        ...request,
        signal: controller.signal,
        now: () => this.now(),
        commit: (c, ts) => this.commit(c, ts),
      });
      if (
        !controller.signal.aborted &&
        outcome.kind !== "SKIPPED_STOPPED" &&
        outcome.kind !== "SKIPPED_STALE"
      ) {
        // Join any tick that started while the result was settling, then read
        // the committed decision in a new mechanical step. A consult the step's
        // landing drain observed is applied by that drain's follow-up; the flag
        // is re-checked at fire time because the drain sets it after this
        // registration, and waking again would re-step with a stale clock.
        const wake = () => {
          if (operation.reconciled) {
            if (!outcome.decision) return;
            const project = this.deps.store
              .load(request.autopilotId)
              ?.projects.find((entry) => entry.workspaceKey === request.workspaceKey);
            const current = project?.lastSupervisoryDecision;
            if (current?.decisionId !== outcome.decision.decisionId || current.dispatchedActionId)
              return;
          }
          return this.deps.store.runDetached(() => this.step(request.autopilotId));
        };
        void Promise.resolve(this.stepsInFlight.get(request.autopilotId))
          .then(wake, wake)
          .catch((error: unknown) =>
            this.deps.logger?.warn("ZAICODE Director decision wake failed", error),
          );
      }
    } finally {
      // Timing out stops waiting and fences delivery. The capacity stays
      // occupied until the actual transport settles, even if it ignores abort.
      operation.landed = true;
      const release = () => {
        if (this.supervisoryInFlight.get(key) === operation) this.supervisoryInFlight.delete(key);
        this.admitSupervisoryConsultations();
      };
      if (operation.providerCall) void operation.providerCall.then(release, release);
      else release();
    }
  }

  private async runStep(autopilotId: string): Promise<ZaicodeAuditAutopilotStepResult | null> {
    return this.deps.store.withCampaign(autopilotId, async () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign) return null;
      const actions: string[] = [];
      const decisions: ZaicodeAuditAutopilotStepResult["decisions"] = [];
      const at = this.now();
      // A paused or stopped campaign dispatches nothing. Project states are left
      // as they were: pausing is not a project outcome.
      if (campaign.directorConfig?.enabled) this.deps.store.reconcileAuditSlots();
      if (campaign.state === "PAUSED" || campaign.state === "STOPPED") {
        return { autopilotId, state: campaign.state, actions, decisions };
      }
      for (const request of this.attachedVerifications(autopilotId)) {
        const project = campaign.projects.find(
          (entry) => entry.workspaceKey === request.workspaceKey,
        );
        const criteria = campaign.directorConfig?.projects.find(
          (entry) => entry.workspaceKey === request.workspaceKey,
        );
        if (
          project?.autopilotEnabled !== false &&
          (project?.state === "QUIESCENT" || project?.state === "CLEAN_VERIFIED") &&
          criteria?.watching &&
          criteria.acceptanceCriteria === request.verification!.acceptanceCriteria &&
          project.iteration <= request.verification!.afterIteration
        ) {
          reopenProjectForDirectorReview(campaign, project, at);
        }
      }
      // T-637: bounded by retryTimeoutMs; a hung retry reports a refusal instead
      // of owning the tick forever.
      // A rejected report can become valid when the gate itself is repaired
      // (the SAITULS CORE wave was blocked only by its `**FIELD**` markdown
      // form). Re-judge the same on-disk bytes before treating a BLOCKED
      // project as terminal; no model call and no source mutation happens here.
      for (const rejected of campaign.projects.filter(
        (project) => project.state === "BLOCKED" && project.stop?.code === "AUDIT_INCOMPLETE",
      )) {
        try {
          // T-647 §3: already inside the campaign lock -- use the locked body.
          // Calling the public method here re-acquired a non-reentrant lock and
          // deadlocked the whole tick.
          const result = await this.retryRejectedAuditLocked(campaign, rejected.workspaceKey);
          if (result.recovered) {
            actions.push(`${rejected.projectName}: ${result.reason}`);
            decisions.push({
              workspaceKey: rejected.workspaceKey,
              code: "REJECTED_AUDIT_RECOVERED",
              reason: result.reason,
            });
          }
        } catch (error) {
          this.deps.logger?.warn(
            `ZAICODE autopilot: rejected-audit recovery failed for ${rejected.projectName}`,
            error,
          );
        }
      }
      // SAIHANDOFF-14 §15 (T-686): a REMEDIATION_UNVERIFIED park means the
      // trusted verification receipt had not landed when the review concluded.
      // Re-judge the same durable facts each tick -- no model call, no source
      // mutation -- and recover automatically once the canonical conclusion can
      // certify the current source. A receipt that never arrives, or one for a
      // different source, leaves the park exactly as it was.
      for (const unverified of campaign.projects.filter(
        (project) =>
          project.state === "BLOCKED" &&
          project.stop?.code === "REMEDIATION_UNVERIFIED" &&
          project.autopilotEnabled !== false,
      )) {
        try {
          if (
            unverified.directReviewPasses?.some(
              (pass) => pass.cycleKey === directorVerificationCycleKey(campaign, unverified),
            ) &&
            !(await this.verifyGrantForRepair(campaign, unverified, at)).covered
          )
            continue;
          await resolveAndApplyDirectorConclusion(
            this.deps.store,
            this.deps.readVerificationEvidence,
            campaign,
            unverified,
            at,
            {
              ...(this.deps.resolveVerificationTrust
                ? { resolve: this.deps.resolveVerificationTrust }
                : {}),
              // Receipts written by the Host live with the campaign, outside
              // the audited workspace the executor can edit.
              receiptsRoot: join(this.deps.store.root(), campaign.autopilotId, "receipts"),
              observedSource: await this.observeSourceIdentity(
                "Director conclusion source identity",
                unverified.workspacePath,
                true,
              ).catch(() => null),
            },
          );
          if (unverified.state === "CLEAN_VERIFIED") {
            actions.push(
              `${unverified.projectName}: recovered from REMEDIATION_UNVERIFIED by late trusted verification`,
            );
            decisions.push({
              workspaceKey: unverified.workspaceKey,
              code: "LATE_VERIFICATION_RECOVERED",
              reason:
                "trusted verification arrived after the conclusion; the parked review recovered",
            });
          }
        } catch (error) {
          this.deps.logger?.warn(
            `ZAICODE autopilot: late-verification recovery failed for ${unverified.projectName}`,
            error,
          );
        }
      }
      actions.push(
        ...(await resumeAuthorizedDirectorProjects(
          campaign,
          (project) => this.verifyGrantForRepair(campaign, project, at),
          at,
        )),
      );
      // A SOURCE_DRIFT park is self-healing: the drifted iteration is
      // already closed (park() sealed it), so the next tick simply reopens
      // supervision and dispatches a fresh audit on the CURRENT source.
      // Without this, the project stayed BLOCKED/SOURCE_DRIFT forever --
      // neither watchable nor in the wakeup auto-recoverable set -- even
      // though new source was already in place. Operator-stopped projects
      // (autopilotEnabled === false) and PAUSED/STOPPED campaigns are
      // untouched: runStep already returned above for those.
      for (const drifted of campaign.projects.filter(
        (project) =>
          project.state === "BLOCKED" &&
          project.stop?.code === "SOURCE_DRIFT" &&
          project.autopilotEnabled !== false,
      )) {
        reopenProjectForDirectorReview(campaign, drifted, at);
        this.setProjectLifecycle(
          drifted,
          "INSPECTING_SOURCE",
          `Source drifted during the previous audit (${drifted.stop?.reason ?? "iteration sealed"}); reopening supervision on the current source`,
          at,
          { nextAction: "Audit the current source generation" },
        );
        actions.push(`${drifted.projectName}: recovered from SOURCE_DRIFT; supervision reopened`);
        decisions.push({
          workspaceKey: drifted.workspaceKey,
          code: "SOURCE_DRIFT",
          reason:
            "source drifted during the previous audit; a fresh audit on the current source is dispatched",
        });
      }
      // A dormant verdict covers one source generation. Re-observe that
      // generation on a bounded cadence so an external edit reopens
      // supervision instead of leaving a stale CLEAN/NO_PROGRESS verdict
      // standing for days.
      if (campaign.directorConfig?.enabled) {
        const dormantWatch = await this.watchDormantProjectsLocked(campaign, at);
        actions.push(...dormantWatch.actions);
        decisions.push(...dormantWatch.decisions);
      }
      const running = campaign.projects.filter((project) => project.state === "RUNNING");
      const waiting = campaign.projects.filter(
        (project) => project.state === "WAITING_EXECUTOR" && project.executorWait !== null,
      );
      // T-671: a hung settlement used to end the whole tick, so a stalled audit in
      // ONE project starved WAITING_EXECUTOR observation in every other project.
      // Defer only the lanes whose decision depends on the settled audit state;
      // executor completion does not.
      let settleOutcome = settledOutcome(null);
      if (running.length > 0) {
        // Reconcile once for the whole tick: the audit service owns wave
        // progression, so reading it before this would judge stale state.
        const settle = this.beginAuditSettle();
        // T-685 §5: `null` is a cooldown skip, NOT a successful settlement.
        // Judging RUNNING from the stale audit would advance it on unreconciled
        // state. WAITING_EXECUTOR lanes stay judgeable from their own record.
        if (!settle) {
          settleOutcome = settledOutcome("audit settle was not started (cooldown)");
          decisions.push({
            workspaceKey: running[0]!.workspaceKey,
            code: "OBSERVATION_DEFERRED",
            reason:
              "audit settle was not started (cooldown); the next eligible tick re-reads durable state",
          });
        } else {
          try {
            await this.boundedObservation("audit settle", settle);
          } catch (error) {
            this.abandonAuditSettle(settle);
            const reason = errorText(error);
            settleOutcome = deferredOutcome(reason);
            this.deps.logger?.warn(
              "ZAICODE autopilot: audit settle did not answer; deferring the audit lanes only",
              error,
            );
            decisions.push({
              workspaceKey: running[0]!.workspaceKey,
              code: "OBSERVATION_DEFERRED",
              reason: `audit settle did not answer (${reason}); the next tick re-reads the durable state`,
            });
          }
        }
      }
      // `zaicodeAuditAutopilotWatchable` is the single declaration of which
      // projects a tick must look at; this loop must not grow a second one.
      const watched = new Set(
        zaicodeAuditAutopilotWatchable(campaign).map((project) => project.workspaceKey),
      );
      const deferredRedispatch: ZaicodeAuditAutopilotProject[] = [];
      for (const project of [...waiting, ...running]) {
        if (!watched.has(project.workspaceKey)) continue;
        // Deferring the audit lanes is the price of a settle that did not answer;
        // a waiting executor is still judgeable from its own durable record.
        if (zaicodeDirectorTickDefersProject({ outcome: settleOutcome, project })) {
          if (campaign.directorConfig?.enabled) {
            const deferReason =
              settleOutcome.kind !== "answered" ? settleOutcome.reason : "deferred";
            this.setProjectLifecycle(
              project,
              "INITIALIZING",
              `Audit settlement deferred (${deferReason}); retrying on next tick`,
              at,
              { nextAction: "Reconcile audit state and start initial inspection" },
            );
          }
          continue;
        }
        // Two campaigns repairing one tree would interleave their edits, and
        // each would read the other's half-finished revision as drift. The
        // later campaign waits rather than failing: the claim is temporary.
        const rival = zaicodeAuditAutopilotWorkspaceConflict(
          campaign,
          project.workspaceKey,
          this.deps.store.list(),
        );
        if (rival) {
          decisions.push({
            workspaceKey: project.workspaceKey,
            code: "WORKSPACE_CLAIMED_ELSEWHERE",
            reason: `another campaign (${rival.autopilotId}) is already working this project`,
          });
          actions.push(`${project.projectName}: waiting for campaign ${rival.autopilotId}`);
          continue;
        }
        try {
          if (project.state === "WAITING_EXECUTOR") {
            await this.observeExecutor(campaign, project, decisions, actions, at);
            continue;
          }
          const stepStartMs = Date.now();
          const advanced = await this.advance(campaign, project, decisions, at);
          if (advanced.action) actions.push(advanced.action);
          recordDirectorStepTelemetry(this.telemetry, campaign.autopilotId, project.workspaceKey, Date.now() - stepStartMs, advanced.action, at);
          if (advanced.directorClean) {
            await resolveAndApplyDirectorConclusion(
              this.deps.store,
              this.deps.readVerificationEvidence,
              campaign,
              project,
              at,
              {
                ...(this.deps.resolveVerificationTrust
                  ? { resolve: this.deps.resolveVerificationTrust }
                  : {}),
                // Receipts written by the Host live with the campaign, outside
                // the audited workspace the executor can edit.
                receiptsRoot: join(this.deps.store.root(), campaign.autopilotId, "receipts"),
                observedSource: await this.observeSourceIdentity(
                  "Director conclusion source identity",
                  project.workspacePath,
                  true,
                ).catch(() => null),
              },
            );
          }
          if (advanced.dispatchNext && project.campaignId === null) {
            // Defer immediate re-dispatch until slot-waiting sibling projects get a fair turn.
            deferredRedispatch.push(project);
          }
        } catch (error) {
          this.deps.logger?.warn(
            `ZAICODE autopilot: ${project.projectName} could not advance`,
            error,
          );
          actions.push(`${project.projectName}: advance failed (${errorText(error)})`);
        }
      }
      for (const project of deferredRedispatch) {
        if (project.state !== "RUNNING" || project.campaignId !== null) continue;
        try {
          actions.push(await this.tryOpenDirectorOrA3Iteration(campaign, project, at));
        } catch (error) {
          this.deps.logger?.warn(
            `ZAICODE autopilot: ${project.projectName} could not re-dispatch`,
            error,
          );
          actions.push(`${project.projectName}: advance failed (${errorText(error)})`);
        }
      }
      zaicodeAuditAutopilotRollUp(campaign, at);
      this.commit(campaign, at);
      try {
        const changes = await this.settleOneshots(at);
        if (changes.settled || changes.released) this.changedEmitter.fire({ autopilotId, at });
      } catch (error) {
        this.deps.logger?.warn("ZAICODE Director could not settle one-shot requests", error);
      }
      return { autopilotId, state: campaign.state, actions, decisions };
    });
  }

  /**
   * Re-observe the source generation a dormant project's verdict covers.
   *
   * A CLEAN_VERIFIED, QUIESCENT or NO_PROGRESS project is not death: the
   * workspace can move without any executor handback reaching this process.
   * One bounded observation per watch interval keeps "watching" honest and
   * reopens supervision when the bytes no longer match the verdict. No model
   * call and no source mutation happen here.
   */
  private async watchDormantProjectsLocked(
    campaign: ZaicodeAuditAutopilotCampaign,
    at: string,
  ): Promise<{
    actions: string[];
    decisions: ZaicodeAuditAutopilotStepResult["decisions"];
  }> {
    const actions: string[] = [];
    const decisions: ZaicodeAuditAutopilotStepResult["decisions"] = [];
    let changed = false;
    for (const project of campaign.projects) {
      if (!zaicodeAuditAutopilotSourceWatchDue(project, at)) continue;
      const previousWatchAt = project.lastSourceWatchAt ?? null;
      // Record the attempt before the observation: a workspace that cannot be
      // read must not make every heartbeat retry the same expensive scan.
      project.lastSourceWatchAt = at;
      changed = true;

      let current: string;
      try {
        current = await this.observeSourceIdentity(
          "Director dormant source watch",
          project.workspacePath,
        );
      } catch (error) {
        this.deps.logger?.warn(
          `ZAICODE autopilot: dormant source observation failed for ${project.projectName}`,
          error,
        );
        continue;
      }

      const fallbackWatchedSource =
        project.watchedSourceIdentity ??
        project.iterations.at(-1)?.completedSourceIdentity ??
        project.iterations.at(-1)?.sourceIdentity ??
        project.sourceIdentity ??
        null;
      const decision = zaicodeAuditAutopilotSourceWatchDecision({
        state: project.state,
        lastSourceWatchAt: previousWatchAt,
        watchedSourceIdentity: fallbackWatchedSource,
        currentSourceIdentity: current,
        nowIso: at,
      });
      if (decision !== "REOPEN") {
        const canReopen = campaign.state !== "STOPPED" && campaign.state !== "PAUSED" && !campaign.missionPolicy?.revokedAt && project.autopilotEnabled !== false && project.stop?.by !== "operator";
        const reopen = canReopen ? tryReopenDormantFromSaipen(campaign, project, await this.observeSaipenMission(campaign, project, at), at, (p, s, m, t, o) => this.setProjectLifecycle(p, s, m, t, o)) : null;
        if (reopen) { actions.push(reopen.action); decisions.push(reopen.decision); continue; }
        if (
          !project.watchedSourceIdentity &&
          current &&
          current !== "unknown" &&
          !current.startsWith("partial:")
        ) {
          // Old campaigns predate the field: seed it from the generation their
          // own iterations recorded, never from an unrelated current scan.
          project.watchedSourceIdentity = fallbackWatchedSource ?? current;
        }
        continue;
      }

      const previousSource = fallbackWatchedSource;
      reopenProjectForDirectorReview(campaign, project, at);
      project.watchedSourceIdentity = null;
      project.lastSourceWatchAt = null;
      this.setProjectLifecycle(
        project,
        "INSPECTING_SOURCE",
        `The workspace moved from ${previousSource} to ${current}; the dormant verdict does not cover these bytes`,
        at,
        { nextAction: "Audit the current source generation" },
      );
      actions.push(`${project.projectName}: source drift detected; supervision reopened`);
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: "SOURCE_DRIFT",
        reason: `source moved from ${previousSource} to ${current}`,
      });
    }
    if (changed) this.commit(campaign, at);
    return { actions, decisions };
  }

  /**
   * Observe a published layer the owning executor is responsible for.
   *
   * A continuing wait only needs the layer state. A closure claim triggers a
   * fresh source read followed by a second layer read so the decision uses
   * a closure observed after the source check.
   */
  private async observeExecutor(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    actions: string[],
    at: string,
  ): Promise<void> {
    const wait = project.executorWait!;
    // SAIHANDOFF-25 §8: retry a temporarily refused SAIHANDOFF durably & idempotently
    // while waiting on the executor, reconciling CommandInbox and guarding source drift.
    if (
      campaign.directorConfig?.enabled &&
      project.pendingFeedbackRetry &&
      !project.pendingFeedbackRetry.disabled
    ) {
      await this.retryPendingDirectorFeedback(campaign, project, decisions, actions, at);
    }
    const sessionHandoffId = directorSessionLayerHandoffId(wait.layerRel);
    const readLayer = (sourceIdentity: string) =>
      sessionHandoffId
        ? this.observeSessionLayer(campaign, project, sessionHandoffId, sourceIdentity, at)
        : this.boundedObservation(
            "executor layer read",
            this.deps.readLayer(project.workspacePath, wait.layerRel, sourceIdentity, at),
          );
    let sourceIdentity = "unknown";
    let observation: Awaited<ReturnType<typeof this.deps.readLayer>>;
    try {
      observation = await readLayer(sourceIdentity);
      if (zaicodeAuditAutopilotExecutorClosed(observation.phase)) {
        sourceIdentity = await this.observeSourceIdentity(
          "executor source identity read",
          project.workspacePath,
          true,
        );
        observation = await readLayer(sourceIdentity);
        if (sourceIdentity.startsWith("partial:")) {
          observation = { ...observation, sourceIdentityUnavailable: true };
        }
      }
    } catch (error) {
      // A failed layer read is still an unanswered check: the owner did not
      // answer inside its bound. Count it exactly like an `unknown` phase so
      // the unreachable bound below can ever fire -- returning with the
      // counters untouched left a dead inbox indistinguishable from a slow
      // executor, forever.
      project.executorWait = {
        ...wait,
        lastCheckAt: at,
        checks: wait.checks + 1,
        unanswered: wait.unanswered + 1,
      };
      const parked = this.parkExecutorWaitIfUnreachable(campaign, project, at);
      if (!parked) {
        decisions.push({
          workspaceKey: project.workspaceKey,
          code: "OBSERVATION_DEFERRED",
          reason: `executor observation did not answer (${errorText(error)}); the executor wait is unchanged`,
        });
      }
      return;
    }
    const decision = zaicodeAuditAutopilotObserveExecutor(
      campaign,
      project.workspaceKey,
      observation,
    );
    // Round 2: a continuing wait whose owner stopped answering (or whose
    // unanswered streak outlived the age bound) parks BLOCKED instead of
    // counting forever. A `working`/`pending` answer resets `unanswered`,
    // so legitimately long executor work stays alive -- only
    // unreachable/no-progress parks.
    if (
      project.state === "WAITING_EXECUTOR" &&
      project.executorWait &&
      observation.phase === "unknown" &&
      zaicodeAuditAutopilotExecutorWaitUnreachable(project.executorWait, observation.at)
    ) {
      this.parkExecutorWaitIfUnreachable(campaign, project, at);
    }
    decisions.push({
      workspaceKey: project.workspaceKey,
      code: decision.code,
      reason: decision.reason,
    });
    if (decision.dispatchNext) {
      await this.resourceLeases.release({
        autopilotId: campaign.autopilotId,
        workspacePath: project.workspacePath,
      });
      if (campaign.directorConfig?.enabled) {
        appendBoundedDirectorEvent(this.deps.store, campaign, {
          id: `reaudit:${campaign.autopilotId}:${project.workspaceKey}:${project.iteration + 1}`,
          at,
          kind: "REMEDIATION_COMPLETED",
          key: `reaudit|${campaign.autopilotId}|${project.workspaceKey}|${sourceIdentity}|${project.iteration + 1}`,
          project: project.projectName,
          workspaceKey: project.workspaceKey,
          state: "AUDITING",
          stage: null,
          sourceHead: sourceIdentity,
          modelIdentity: campaign.directorConfig.modelId ?? null,
          policyFingerprint: null,
          sourceOrigin: "remediation",
          // SAIHANDOFF-25 §11B: layer closure is LAYER_CLOSED, never a fabricated executor assistant reply.
          evidence: [
            `reaudit triggered after executor closed ${wait.layerRel}`,
            `layer ${wait.layerRel}`,
            `layerClosed ${wait.layerRel} on ${sourceIdentity}`,
          ],
        });
      }
      actions.push(`${project.projectName}: ${decision.reason}`);
      actions.push(await this.tryOpenDirectorOrA3Iteration(campaign, project, at));
      return;
    }
    // A continuing wait is still worth recording: `checks`, `unanswered` and
    // `lastCheckAt` are the evidence that the campaign is alive, not wedged.
    if (decision.code !== "EXECUTOR_WORKING")
      actions.push(`${project.projectName}: ${decision.reason}`);
  }

  /**
   * T43: the owner of an audit on a project without SAIPEN is the executor
   * session the corrective handoff went to. A completion the Host never
   * reported (restart, lost event) is read back from the session first.
   */
  private async observeSessionLayer(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    handoffId: string,
    sourceIdentity: string,
    at: string,
  ) {
    const load = () =>
      loadDirectorHandoffArtifact(this.deps.store.root(), campaign.autopilotId, handoffId);
    const handoff = load();
    const executorActive = await this.reconcileExecutorTurn(
      campaign,
      project,
      handoff?.targetSessionId && directorHandoffAwaitsExecutor(handoff)
        ? { sessionId: handoff.targetSessionId, at: handoff.createdAt }
        : null,
    );
    return observeDirectorSessionLayer({
      project,
      handoffId,
      handoff: load(),
      executorActive,
      sourceIdentity,
      at,
    });
  }

  /**
   * Read back a completion for work the executor session still holds, and tell
   * whether that session is working (null: not asked, or no answer).
   */
  private async reconcileExecutorTurn(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    turn: { sessionId: string; at: string } | null,
  ): Promise<boolean | null> {
    const sessionId = turn?.sessionId;
    if (!turn || !sessionId) return null;
    await this.reconcileExecutorHandback(campaign, project, sessionId, Date.parse(turn.at));
    if (!this.deps.readDirectorExecutorActivity) return null;
    return this.boundedObservation(
      "Director executor activity",
      this.deps.readDirectorExecutorActivity(project.workspacePath, sessionId),
    )
      .then((activity) => {
        const active = activity.active && activity.sessionId === sessionId;
        if (active) project.executorSeenActive = { sessionId, at: this.now() };
        return active;
      })
      .catch(() => null);
  }

  /**
   * Round 2: park a WAITING_EXECUTOR project BLOCKED/EXECUTOR_UNREACHABLE once
   * the shared bound fires (unanswered >= 10, or wait age > 6h from
   * `executorWait.since` while unanswered). Returns whether it parked; the
   * caller already pushed its decision for the non-parked path.
   */
  private parkExecutorWaitIfUnreachable(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
  ): boolean {
    const wait = project.executorWait;
    if (!wait || project.state !== "WAITING_EXECUTOR") return false;
    if (!zaicodeAuditAutopilotExecutorWaitUnreachable(wait, at)) return false;
    const reason =
      wait.unanswered >= 10
        ? `the owner of ${wait.layerRel} did not answer ${wait.unanswered} consecutive checks (bound 10); executor unreachable, parking instead of waiting forever`
        : `the wait on ${wait.layerRel} has been unanswered since ${wait.since}, past the 6h bound; executor unreachable, parking instead of waiting forever`;
    if (!zaicodeAuditAutopilotParkExecutorWaitUnreachable(campaign, project.workspaceKey, at, reason))
      return false;
    return true;
  }

  /**
   * T-609: publish one structured Director finding into a real work session.
   *
   * Runs inside the campaign lock. The durable director-event journal is the
   * exactly-once authority: a duplicate delivery (restart, repeated terminal
   * event) resolves to the same key and is refused before the Host is called.
   * Session identity comes from the caller (the Host owns sessions); this
   * service never guesses or fabricates one.
   */
  async deliverDirectorSessionFinding(input: {
    autopilotId: string;
    workspaceKey: string;
    workspacePath: string;
    sessionId?: string;
    relatedWorkId?: string | null;
    auditCampaignId: string;
    auditRunId: string;
    modelIdentity: string;
    finding: DirectorSessionFinding;
    at: string;
  }): Promise<{ delivered: boolean; reason: string; messageId: string | null }> {
    return this.deps.store.withCampaign(input.autopilotId, () =>
      this.deliverDirectorSessionFindingLocked(input),
    );
  }

  /** The delivery body. Caller owns the campaign lock (step/repair already hold it). */
  private async deliverDirectorSessionFindingLocked(input: {
    autopilotId: string;
    workspaceKey: string;
    workspacePath: string;
    sessionId?: string;
    relatedWorkId?: string | null;
    auditCampaignId: string;
    auditRunId: string;
    modelIdentity: string;
    finding: DirectorSessionFinding;
    handoff?: ZaicodeDirectorHandoffArtifact | null;
    auditedSourceIdentity?: string | null;
    at: string;
    /** The already-loaded campaign when the caller holds the lock. */
    campaign?: ZaicodeAuditAutopilotCampaign;
  }): Promise<{
    delivered: boolean;
    reason: string;
    messageId: string | null;
    deliveryState: ZaicodeDirectorHandoffDeliveryState;
    decisionCode: ZaicodeAuditAutopilotCode;
    retryable: boolean;
    handoffId: string | null;
    commandId: string | null;
    pendingInputId: string | null;
    sessionId: string | null;
  }> {
    const handoffId = input.handoff?.handoffId ?? null;
    const failResult = (
      deliveryState: ZaicodeDirectorHandoffDeliveryState,
      decisionCode: ZaicodeAuditAutopilotCode,
      reason: string,
      opts: {
        retryable?: boolean;
        messageId?: string | null;
        commandId?: string | null;
        sessionId?: string | null;
      } = {},
    ) => {
      if (handoffId) {
        updateDirectorHandoffArtifact(this.deps.store.root(), input.autopilotId, handoffId, {
          deliveryState,
          deliveryReason: reason,
          targetSessionId: opts.sessionId ?? null,
          hostCommandId: opts.commandId ?? null,
          updatedAt: input.at,
        });
      }
      return {
        delivered: false,
        reason,
        messageId: opts.messageId ?? null,
        deliveryState,
        decisionCode,
        retryable: opts.retryable === true,
        handoffId,
        commandId: opts.commandId ?? null,
        pendingInputId: opts.commandId ?? null,
        sessionId: opts.sessionId ?? null,
      };
    };

    const post = this.deps.postDirectorSessionMessage;
    if (!post) {
      return failResult(
        "REFUSED_TERMINAL",
        "DIRECTOR_FEEDBACK_REFUSED_TERMINAL",
        "host has no Director session channel",
      );
    }
    const campaign = input.campaign ?? this.deps.store.load(input.autopilotId);
    if (!campaign?.directorConfig?.enabled) {
      return failResult(
        "REFUSED_TERMINAL",
        "DIRECTOR_FEEDBACK_REFUSED_TERMINAL",
        "not an active Director campaign",
      );
    }
    const project = campaign.projects.find((p) => p.workspaceKey === input.workspaceKey);
    if (!project) {
      return failResult(
        "REFUSED_TERMINAL",
        "DIRECTOR_FEEDBACK_REFUSED_TERMINAL",
        "project not in campaign",
      );
    }
    if (project.stop || campaign.state === "STOPPED") {
      return failResult(
        "REFUSED_TERMINAL",
        "DIRECTOR_FEEDBACK_REFUSED_TERMINAL",
        "campaign stopped",
      );
    }
    // Retain the actual audited source identity; never silently stamp a newer revision onto an old audit.
    const sourceIdentity =
      input.auditedSourceIdentity ??
      input.handoff?.sourceIdentity ??
      (await this.deps.audit.sourceIdentityOf(project.workspacePath, undefined, { fresh: true }));
    const authorityGranted = campaign.state !== "WAITING_AUTHORIZATION" && !project.stop;

    // T-612 / SAIHANDOFF-25 §6: resolve canonical executor session, creating one
    // ONLY through the authorized Host session-creation route when CREATE_ELIGIBLE.
    let sessionId = input.sessionId ?? null;
    let resolutionSource = "caller_supplied";
    if (this.deps.resolveDirectorSession) {
      const resolution = await this.deps.resolveDirectorSession({
        workspaceKey: input.workspaceKey,
        workspacePath: input.workspacePath,
        relatedWorkId: input.relatedWorkId ?? input.finding.linkedWork ?? null,
        sourceIdentity,
        authorityGranted,
        auditCampaignId: input.auditCampaignId,
        // T-612 / SAIHANDOFF-25 §8: the campaign's admission-bound executor
        // session (or the supervisory dispatch target) is the explicit
        // candidate; without it the resolver demands a Work/agent association
        // that operator-driven sessions never have.
        explicitSessionId: sessionId ?? null,
      });
      if (resolution.status === "CREATE_ELIGIBLE") {
        if (!authorityGranted) {
          return failResult(
            "AUTHORITY_BLOCKED",
            "DIRECTOR_FEEDBACK_AUTHORITY_BLOCKED",
            `session creation refused without authority: ${resolution.reason}`,
          );
        }
        const needsExecutor = Boolean(
          sessionId ||
          project.lastExecutorHandbackId ||
          project.bindingReconciliationStatus?.previousSessionId,
        );
        if (needsExecutor || !this.deps.createDirectorExecutorSession) {
          const reason = needsExecutor
            ? "waiting for the supervised executor session"
            : "no Host session creation port";
          return failResult("NO_SESSION", "DIRECTOR_FEEDBACK_NO_SESSION", reason, {
            retryable: needsExecutor,
          });
        }
        const created = await this.deps.createDirectorExecutorSession({
          workspaceKey: input.workspaceKey,
          workspacePath: input.workspacePath,
          goalObjective: input.handoff?.originalGoal ?? input.finding.goalIdentity,
          relatedWorkId: input.relatedWorkId ?? input.finding.linkedWork ?? null,
          auditCampaignId: input.auditCampaignId,
          sourceIdentity,
        });
        if (!created.created) {
          const blocked = created.code === "AUTHORITY_BLOCKED";
          return failResult(
            blocked ? "AUTHORITY_BLOCKED" : "NO_SESSION",
            blocked ? "DIRECTOR_FEEDBACK_AUTHORITY_BLOCKED" : "DIRECTOR_FEEDBACK_NO_SESSION",
            `session creation ${created.code}: ${created.reason}`,
          );
        }
        sessionId = created.sessionId;
        resolutionSource = created.resolutionSource;
        project.lastExecutorSessionId = sessionId;
        appendBoundedDirectorEvent(this.deps.store, campaign, {
          id: `director-session:${input.auditRunId}:${sessionId}`,
          at: input.at,
          kind: "REMEDIATION_COMPLETED",
          key: `director-session|${campaign.autopilotId}|${input.workspaceKey}|${input.auditRunId}|${sessionId}`,
          project: project.projectName,
          workspaceKey: project.workspaceKey,
          state: "READY_FOR_REVIEW",
          stage: null,
          sourceHead: sourceIdentity,
          modelIdentity: input.modelIdentity,
          policyFingerprint: input.handoff?.policyFingerprint ?? null,
          sourceOrigin: "remediation",
          evidence: [
            `sessionCreated ${sessionId}`,
            `resolution ${resolutionSource}`,
            `auditCampaign ${input.auditCampaignId}`,
            `auditRun ${input.auditRunId}`,
          ],
        });
      } else if (resolution.status !== "RESOLVED") {
        // SAIHANDOFF §7: a refused resolution is canonical Host testimony about
        // the pinned candidate. Record the truth on the binding and release a
        // dead pin so a genuine later EXECUTOR_HAND_BACK can rebind (restart
        // recovery). Authority refusals say nothing about the session itself,
        // so they keep the pin.
        const refusedPin = sessionId !== null && sessionId === project.lastExecutorSessionId;
        if (
          refusedPin &&
          ["NOT_FOUND", "WRONG_WORKSPACE", "INACTIVE"].includes(resolution.status)
        ) {
          project.lastExecutorSessionId = null;
          project.bindingReconciliationStatus = {
            status: resolution.status === "NOT_FOUND" ? "UNBOUND" : "STALE_SESSION",
            sessionId: null,
            previousSessionId: sessionId,
            reason: `session resolution ${resolution.status}: ${resolution.reason}`,
            at: input.at,
          };
          campaign.updatedAt = input.at;
          this.commit(campaign, input.at);
        }
        const mappedState: ZaicodeDirectorHandoffDeliveryState =
          resolution.status === "AMBIGUOUS"
            ? "AMBIGUOUS_SESSION"
            : resolution.status === "AUTHORITY_BLOCKED"
              ? "AUTHORITY_BLOCKED"
              : "NO_SESSION";
        const mappedCode: ZaicodeAuditAutopilotCode =
          resolution.status === "AMBIGUOUS"
            ? "DIRECTOR_FEEDBACK_AMBIGUOUS_SESSION"
            : resolution.status === "AUTHORITY_BLOCKED"
              ? "DIRECTOR_FEEDBACK_AUTHORITY_BLOCKED"
              : "DIRECTOR_FEEDBACK_NO_SESSION";
        return failResult(
          mappedState,
          mappedCode,
          `session resolution ${resolution.status}: ${resolution.reason}`,
        );
      } else {
        if (sessionId && sessionId !== resolution.sessionId) {
          return failResult(
            "REFUSED_TERMINAL",
            "DIRECTOR_FEEDBACK_REFUSED_TERMINAL",
            "caller session differs from authoritative session",
          );
        }
        sessionId = resolution.sessionId;
        resolutionSource = resolution.resolutionSource;
        const pinnedCandidate =
          project.bindingReconciliationStatus?.status === "BOUND_CANDIDATE"
            ? project.bindingReconciliationStatus.sessionId
            : null;
        project.lastExecutorSessionId = sessionId;
        // SAIHANDOFF §7: the canonical resolver answered, so the candidate
        // binding becomes truth: validated when it named the same session,
        // a replacement when it resolved a different one.
        if (project.bindingReconciliationStatus?.status === "BOUND_CANDIDATE") {
          const validatedPin = pinnedCandidate !== null && pinnedCandidate === sessionId;
          project.bindingReconciliationStatus = {
            status: "BOUND_ACTIVE",
            sessionId,
            previousSessionId: validatedPin ? null : pinnedCandidate,
            reason: validatedPin
              ? `canonical Host resolution validated the pinned executor session (${resolutionSource})`
              : `canonical Host resolution replaced the pinned candidate ${pinnedCandidate} with ${sessionId} (${resolutionSource})`,
            at: input.at,
          };
          campaign.updatedAt = input.at;
          this.commit(campaign, input.at);
        }
      }
    }
    if (!sessionId) {
      return failResult(
        "NO_SESSION",
        "DIRECTOR_FEEDBACK_NO_SESSION",
        "no authoritative executor session",
      );
    }
    if (input.auditCampaignId.startsWith("direct-review:")) {
      const observed = await this.observeSourceIdentity(
        "Direct Review corrective delivery source identity",
        project.workspacePath,
        true,
      ).catch(() => null);
      if (!input.auditedSourceIdentity || observed !== input.auditedSourceIdentity) {
        return failResult(
          "SOURCE_DRIFT",
          "DIRECTOR_FEEDBACK_SOURCE_DRIFT",
          "Direct Review source changed before corrective delivery",
        );
      }
    }

    const message = buildDirectorSessionMessage({
      finding: input.finding,
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      sessionId,
      directorCampaignId: campaign.autopilotId,
      auditCampaignId: input.auditCampaignId,
      auditRunId: input.auditRunId,
      sourceIdentity,
      modelIdentity: input.modelIdentity,
      handoff: input.handoff ?? null,
    });
    const key = directorDeliveryKey(message);
    const allEvents = this.deps.store.readDirectorEvents?.(input.autopilotId) ?? [];
    const attempt = allEvents.filter((record) => record.key?.startsWith(`${key}|`)).length;
    const recordKey =
      attempt === 0 && !this.deps.store.hasDirectorEventKey?.(input.autopilotId, key)
        ? key
        : `${key}|attempt-${attempt + 1}`;
    const lifecycle = recoverDirectorDeliveryLifecycle(allEvents, key, {
      stopped: Boolean(project.stop),
    });
    if (!canSendDirectorDelivery(lifecycle)) {
      const alreadyAdmitted =
        lifecycle.state === "ADMITTED" ||
        lifecycle.state === "DUPLICATE_RECONCILED" ||
        lifecycle.state === "MODEL_INPUT_COMMITTED" ||
        lifecycle.state === "EXECUTOR_REPLIED";
      if (alreadyAdmitted && handoffId) {
        // The record of the first delivery may have been lost with the Host;
        // this handoff is the one the session holds, so name its command.
        updateDirectorHandoffArtifact(this.deps.store.root(), input.autopilotId, handoffId, {
          deliveryState: "QUEUED",
          deliveryReason: lifecycle.reason,
          lifecycleStage: "FEEDBACK_QUEUED",
          targetSessionId: sessionId,
          hostCommandId: lifecycle.commandId,
          pendingInputId: lifecycle.commandId,
          updatedAt: input.at,
        });
      }
      return {
        delivered: false,
        reason: `delivery ${lifecycle.state}: ${lifecycle.reason}`,
        messageId: message.messageId,
        deliveryState: alreadyAdmitted ? "QUEUED" : "REFUSED_TERMINAL",
        decisionCode: alreadyAdmitted
          ? "DIRECTOR_FEEDBACK_QUEUED"
          : "DIRECTOR_FEEDBACK_REFUSED_TERMINAL",
        retryable: false,
        handoffId,
        commandId: lifecycle.commandId,
        pendingInputId: lifecycle.commandId,
        sessionId,
      };
    }

    // Reconcile against CommandInbox before retrying after a lost ACK so an
    // accepted command is never dispatched twice (SAIHANDOFF-25 §8).
    const deterministicCommandId = directorDeliveryCommandIdForInput({
      inputId: message.deliveryId,
      deliveryId: message.deliveryId,
      workspaceKey: input.workspaceKey,
      sessionId,
    });
    let result: Awaited<
      ReturnType<NonNullable<ZaicodeAuditAutopilotDeps["postDirectorSessionMessage"]>>
    >;
    let reconciledFromInbox = false;
    if (attempt > 0 && this.deps.querySessionCommands) {
      try {
        const inboxMatches = await this.deps.querySessionCommands({
          workspacePath: input.workspacePath,
          sessionId,
          commandIds: [deterministicCommandId],
        });
        const existingCmd = inboxMatches.find(
          (entry) =>
            entry.commandId === deterministicCommandId &&
            ["accepted", "queued", "running", "completed", "duplicate"].includes(
              entry.status.toLowerCase(),
            ),
        );
        if (existingCmd) {
          reconciledFromInbox = true;
          result = {
            queued: true,
            pendingInputId: existingCmd.commandId,
            admissionState: "DUPLICATE",
            authoritativeCommandId: existingCmd.commandId,
          };
        } else {
          result = await post({
            workspaceKey: input.workspaceKey,
            workspacePath: input.workspacePath,
            sessionId,
            inputId: message.deliveryId,
            deliveryId: message.deliveryId,
            text: message.text,
            provenance: {
              origin: ZAICODE_DIRECTOR_ORIGIN,
              source: "background_automation",
              producerId: ZAICODE_DIRECTOR_PRODUCER_ID,
            },
          });
        }
      } catch {
        result = await post({
          workspaceKey: input.workspaceKey,
          workspacePath: input.workspacePath,
          sessionId,
          inputId: message.deliveryId,
          deliveryId: message.deliveryId,
          text: message.text,
          provenance: {
            origin: ZAICODE_DIRECTOR_ORIGIN,
            source: "background_automation",
            producerId: ZAICODE_DIRECTOR_PRODUCER_ID,
          },
        });
      }
    } else {
      try {
        result = await post({
          workspaceKey: input.workspaceKey,
          workspacePath: input.workspacePath,
          sessionId,
          inputId: message.deliveryId,
          deliveryId: message.deliveryId,
          text: message.text,
          provenance: {
            origin: ZAICODE_DIRECTOR_ORIGIN,
            source: "background_automation",
            producerId: ZAICODE_DIRECTOR_PRODUCER_ID,
          },
        });
      } catch (error) {
        result = {
          queued: false,
          admissionState: "REJECTED",
          reason: errorText(error),
        };
      }
    }

    const admitted =
      result.queued && result.admissionState !== undefined
        ? result.admissionState === "ADMITTED" || result.admissionState === "DUPLICATE"
        : result.queued;
    const rawDeliveryState =
      result.admissionState === "DUPLICATE"
        ? "DUPLICATE"
        : admitted
          ? "ADMITTED"
          : result.admissionState === "NOOP"
            ? "NOOP"
            : "REJECTED";
    // §9 (SAIHANDOFF MODE-2): an operator hold is a truthful park, never a
    // resend loop. The operator deliberately paused the queue; retrying would
    // fight the operator, so the handoff settles terminal until a later
    // executor event (after the operator resumes) drives a fresh iteration.
    const operatorHold = result.operatorHold === true;
    const typedState: ZaicodeDirectorHandoffDeliveryState = admitted
      ? "QUEUED"
      : operatorHold || rawDeliveryState === "NOOP"
        ? "REFUSED_TERMINAL"
        : "REFUSED_RETRYABLE";
    const decisionCode: ZaicodeAuditAutopilotCode = admitted
      ? "DIRECTOR_FEEDBACK_QUEUED"
      : operatorHold || rawDeliveryState === "NOOP"
        ? "DIRECTOR_FEEDBACK_REFUSED_TERMINAL"
        : "DIRECTOR_FEEDBACK_REFUSED_RETRYABLE";
    const commandId = result.authoritativeCommandId ?? result.pendingInputId ?? null;
    const reason = admitted
      ? reconciledFromInbox
        ? "reconciled existing admitted command in Host CommandInbox; model input not yet confirmed"
        : "admitted to host queue; model input not yet confirmed"
      : operatorHold
        ? "host refused (heldQueueOperatorHoldRefused): queue is held by an operator pause; director parks this session until the operator resumes"
        : (result.reason ?? "host refused");

    appendBoundedDirectorEvent(this.deps.store, campaign, {
      id: message.messageId,
      at: input.at,
      kind: "REMEDIATION_COMPLETED",
      key: recordKey,
      project: project.projectName,
      workspaceKey: project.workspaceKey,
      state: admitted ? "READY_FOR_REVIEW" : "BLOCKED",
      stage: null,
      sourceHead: sourceIdentity,
      modelIdentity: input.modelIdentity,
      policyFingerprint: message.policyFingerprint,
      ...(input.relatedWorkId ? { ticketId: input.relatedWorkId } : {}),
      evidence: [
        `delivery ${admitted ? reason : `refused: ${reason}`}`,
        `deliveryState ${rawDeliveryState}`,
        `commandId ${commandId ?? ""}`,
        `pendingInputId ${result.pendingInputId ?? commandId ?? ""}`,
        `deliveryId ${message.deliveryId}`,
        `session ${sessionId}`,
        `resolution ${resolutionSource}`,
        `auditCampaign ${input.auditCampaignId}`,
        `auditRun ${input.auditRunId}`,
        ...(message.handoffArtifactId ? [`handoffId ${message.handoffArtifactId}`] : []),
        ...(message.handoffDigest ? [`handoffDigest ${message.handoffDigest}`] : []),
        ...(message.handoffArtifactPath ? [`handoffPath ${message.handoffArtifactPath}`] : []),
        `fingerprint ${message.fingerprint}`,
      ],
    });
    if (handoffId) {
      updateDirectorHandoffArtifact(this.deps.store.root(), campaign.autopilotId, handoffId, {
        deliveryState: typedState,
        deliveryReason: reason,
        lifecycleStage: admitted ? "FEEDBACK_QUEUED" : "FEEDBACK_PREPARED",
        targetSessionId: sessionId,
        hostCommandId: commandId,
        pendingInputId: result.pendingInputId ?? commandId,
        feedbackId: message.messageId,
        updatedAt: input.at,
      });
    }
    if (admitted) {
      project.pendingFeedbackRetry = null;
    }
    campaign.updatedAt = input.at;
    this.commit(campaign, input.at);
    return {
      delivered: false,
      reason,
      messageId: message.messageId,
      deliveryState: typedState,
      decisionCode,
      retryable: typedState === "REFUSED_RETRYABLE",
      handoffId,
      commandId,
      pendingInputId: result.pendingInputId ?? commandId,
      sessionId,
    };
  }

  async admitDirectorLifecycle(
    autopilotId: string,
    event: LifecycleAdmissionEvent,
  ): Promise<{ admitted: boolean; reason: string; scheduledReview?: boolean }> {
    return this.deps.store.withCampaign(autopilotId, () => {
      const campaign = this.deps.store.load(autopilotId);
      if (!campaign)
        return { admitted: false, reason: "campaign not found", scheduledReview: false };
      return this.admitDirectorLifecycleLocked(campaign, event);
    });
  }

  private admitDirectorLifecycleLocked(
    campaign: ZaicodeAuditAutopilotCampaign,
    event: LifecycleAdmissionEvent,
  ): { admitted: boolean; reason: string; scheduledReview: boolean } {
    const { autopilotId } = campaign;
    const project = campaign.projects.find((entry) => entry.workspaceKey === event.workspaceKey);
    if (!project)
      return { admitted: false, reason: "project not in this campaign", scheduledReview: false };
    // A completion means the executor may have changed source. A cached
    // observation from before this handback must not decide the next review.
    if (event.kind === "EXECUTOR_HAND_BACK" || event.kind === "REMEDIATION_COMPLETED") {
      this.deps.audit.invalidateSourceIdentity?.(project.workspacePath);
      if (event.executorSessionId) {
        void this.resourceLeases
          .release({
            autopilotId: campaign.autopilotId,
            workspacePath: project.workspacePath,
            // The lease of the Director's own turn may predate its session.
            ...(directorCorrectiveTurnEnded(project.directorCorrectiveTurn, event)
              ? {}
              : { sessionId: event.executorSessionId }),
          })
          .catch(() => {});
      }
    }
    if (directorCorrectiveTurnEnded(project.directorCorrectiveTurn, event)) {
      project.directorCorrectiveTurn = null;
    }
    if (
      event.kind === "EXECUTOR_HAND_BACK" &&
      project.lastExecutorHandbackId === event.eventId &&
      project.lastExecutorSessionId === event.executorSessionId
    ) {
      const changed = enrichDirectorHandback(project, event);
      const eligible =
        campaign.state !== "PAUSED" &&
        campaign.state !== "STOPPED" &&
        !campaign.missionPolicy?.revokedAt &&
        project.autopilotEnabled !== false;
      if (changed) {
        if (eligible && (project.state === "QUIESCENT" || project.state === "CLEAN_VERIFIED")) {
          reopenProjectForDirectorReview(campaign, project, this.now());
        }
        this.commit(campaign, this.now());
      }
      return {
        admitted: false,
        reason: changed ? "completion evidence updated" : "completion already recorded",
        scheduledReview: changed && eligible,
      };
    }
    if (
      event.kind === "EXECUTOR_HAND_BACK" &&
      project.lastExecutorHandbackAt &&
      Date.parse(event.at) < Date.parse(project.lastExecutorHandbackAt)
    ) {
      return {
        admitted: false,
        reason: "a newer executor completion is already recorded",
        scheduledReview: false,
      };
    }
    const admission = admitLifecycleEvent(campaign, project, event, {
      alreadyAdmittedKey: (key) => this.deps.store.hasDirectorEventKey?.(autopilotId, key) ?? false,
    });
    if (admission.admitted && admission.record) {
      const handoff = project.latestHandoffId
        ? loadDirectorHandoffArtifact(this.deps.store.root(), autopilotId, project.latestHandoffId)
        : null;
      // Capture authentic executor handback context & bind initial active executor (SAIHANDOFF §§6, 9).
      if (event.executorSessionId) {
        if (!project.lastExecutorSessionId) {
          project.lastExecutorSessionId = event.executorSessionId;
          project.bindingReconciliationStatus = {
            status: "BOUND_ACTIVE",
            sessionId: event.executorSessionId,
            previousSessionId: null,
            reason: "bound active executor session from genuine completion event",
            at: event.at,
          };
        } else if (
          project.lastExecutorSessionId === event.executorSessionId &&
          project.bindingReconciliationStatus?.status === "BOUND_CANDIDATE"
        ) {
          // SAIHANDOFF §7: the pinned hint matches a genuine completion event
          // from the canonical Host stream, so the candidate is validated.
          project.bindingReconciliationStatus = {
            status: "BOUND_ACTIVE",
            sessionId: event.executorSessionId,
            previousSessionId: null,
            reason: "canonical Host admission verified the pinned executor session",
            at: event.at,
          };
        }
      }
      // A completion from a different session is still admitted as a lifecycle
      // fact, but it must not masquerade as the bound executor's reply: the
      // project's executor facts describe the session the mission supervises.
      // SAIHANDOFF-14 §15: a FAILED executor terminal is equally a fact, but
      // it must not overwrite the identity of an already recorded handback --
      // conclusion anchors (conclusionHandbackId) and campaign reconciliation
      // compare against the genuine completion, and a later failed turn of
      // the same session does not undo it. With no handback recorded yet the
      // failed terminal still lands: the Director must see the executor failed.
      const failedTerminal =
        typeof event.outcome === "string" &&
        event.outcome.length > 0 &&
        event.outcome !== "succeeded" &&
        event.outcome !== "completed";
      if (
        event.kind === "EXECUTOR_HAND_BACK" &&
        handoff &&
        (handoff.auditCampaignId.startsWith("direct-review:") ||
          project.executorWait?.layerRel === directorSessionLayerRel(handoff.handoffId)) &&
        handoff.targetSessionId === event.executorSessionId &&
        [handoff.pendingInputId, handoff.hostCommandId].some(
          (id) => id && event.evidence.includes(`executorInput ${id}`),
        )
      ) {
        updateDirectorHandoffArtifact(this.deps.store.root(), autopilotId, handoff.handoffId, {
          deliveryState: failedTerminal ? "REFUSED_TERMINAL" : "EXECUTOR_REPLIED",
          deliveryReason: failedTerminal
            ? `executor turn ended ${event.outcome}`
            : "bound executor returned the corrective handback",
          executorResponseId: event.executorReplyId ?? null,
          executorResponseSummary: event.executorReplySummary ?? null,
          updatedAt: event.at,
        });
      }
      if (
        event.kind === "EXECUTOR_HAND_BACK" &&
        (!failedTerminal || !project.lastExecutorHandbackId) &&
        (!event.executorSessionId ||
          !project.lastExecutorSessionId ||
          project.lastExecutorSessionId === event.executorSessionId)
      ) {
        if (event.goalSummary) project.currentGoalSummary = event.goalSummary;
        project.lastExecutorHandbackId = event.eventId;
        project.lastExecutorHandbackAt = event.at;
        project.lastExecutorReplyFinal = event.executorReplyFinal === true;
        project.lastExecutorGoalBound = event.executorGoalBound === true;
        project.lastExecutorToolReceipts = event.evidence
          .filter((line) => line.startsWith("executorToolReceipt "))
          .slice(0, 256);
        project.lastExecutorReplyId = event.executorReplyId ?? null;
        project.lastExecutorReplySummary = event.executorReplySummary ?? null;
      }
      // Clear any previous wait-only supervisory decision so the Director reasons freshly on this new handback.
      if (
        [
          "EXECUTOR_HAND_BACK",
          "NEW_VERIFIED_SOURCE",
          "NEW_VERIFIED_BUILD",
          "OPERATOR_REQUESTED_REVIEW",
        ].includes(event.kind) &&
        project.lastSupervisoryDecision &&
        (project.lastSupervisoryDecision.action === "OBSERVE_EXECUTOR" ||
          project.lastSupervisoryDecision.action === "WAIT_FOR_DEPENDENCY" ||
          project.lastSupervisoryDecision.action === "RECONCILE_UNCERTAIN_STATE")
      ) {
        project.lastSupervisoryDecision = null;
      }
      // Durable projection first: campaign.json carries both the admitted
      // event and the review transition, so a crash right after this write
      // loses nothing. The append-only journal is written after the commit
      // and repaired from the projection on the next load; the opposite
      // crash (journal written, projection not) is repaired by the same
      // reconciliation, which replays the transition from the journal.
      appendBoundedDirectorEvent(this.deps.store, campaign, admission.record, { journal: false });
      if (admission.scheduleReview) reopenProjectForDirectorReview(campaign, project, event.at);
      campaign.updatedAt = event.at;
      this.commit(campaign, event.at);
      this.deps.store.appendDirectorEvent?.(autopilotId, admission.record);
    }
    return {
      admitted: admission.admitted,
      reason: admission.reason,
      scheduledReview: admission.scheduleReview,
    };
  }

  /**
   * Safe executor session binding & rebinding reconciliation (SAIHANDOFF §8).
   *
   * Prevents unrelated sessions from hijacking an active mission while
   * supporting legitimate replacement when the prior session disappeared,
   * completed, compacted, or the operator explicitly selected another session.
   */
  async reconcileExecutorSession(input: {
    autopilotId: string;
    workspaceKey: string;
    candidateSessionId: string;
    reason?:
      | "initial_bind"
      | "session_replaced"
      | "session_compacted"
      | "operator_selected"
      | "new_task";
    priorSessionInactive?: boolean;
    at?: string;
  }): Promise<{ bound: boolean; sessionId: string | null; status: string; reason: string }> {
    return this.deps.store.withCampaign(input.autopilotId, async () => {
      const at = input.at ?? this.now();
      const campaign = this.deps.store.load(input.autopilotId);
      if (!campaign) {
        return { bound: false, sessionId: null, status: "UNBOUND", reason: "campaign not found" };
      }
      const project = campaign.projects.find((entry) => entry.workspaceKey === input.workspaceKey);
      if (!project) {
        return {
          bound: false,
          sessionId: null,
          status: "UNBOUND",
          reason: "project not in campaign",
        };
      }
      const previous = project.lastExecutorSessionId ?? null;
      if (!previous || previous === input.candidateSessionId) {
        const promotingCandidate =
          previous === input.candidateSessionId &&
          project.bindingReconciliationStatus?.status === "BOUND_CANDIDATE";
        project.lastExecutorSessionId = input.candidateSessionId;
        project.bindingReconciliationStatus = {
          status: "BOUND_ACTIVE",
          sessionId: input.candidateSessionId,
          previousSessionId: previous,
          reason: promotingCandidate
            ? "canonical reconciliation validated the pinned executor session"
            : previous
              ? "session already bound"
              : "bound active executor session",
          at,
        };
        campaign.updatedAt = at;
        this.commit(campaign, at);
        return {
          bound: true,
          sessionId: input.candidateSessionId,
          status: "BOUND_ACTIVE",
          reason: project.bindingReconciliationStatus.reason,
        };
      }

      const explicitOrInactive =
        input.reason === "operator_selected" ||
        input.reason === "session_compacted" ||
        input.reason === "new_task" ||
        input.priorSessionInactive === true;

      let canonicalMatch = false;
      if (!explicitOrInactive && this.deps.resolveDirectorSession) {
        try {
          const resolved = await this.deps.resolveDirectorSession({
            workspaceKey: project.workspaceKey,
            workspacePath: project.workspacePath,
            relatedWorkId: null,
            sourceIdentity: project.sourceIdentity ?? null,
            authorityGranted: Boolean(campaign.grants?.[project.workspaceKey]),
            auditCampaignId: project.campaignId,
          });
          canonicalMatch =
            resolved.status === "RESOLVED" && resolved.sessionId === input.candidateSessionId;
        } catch {
          canonicalMatch = false;
        }
      }

      if (!explicitOrInactive && !canonicalMatch) {
        project.bindingReconciliationStatus = {
          status: "IGNORED_UNRELATED",
          sessionId: previous,
          previousSessionId: previous,
          reason: `refused unrelated session ${input.candidateSessionId} while ${previous} remains active`,
          at,
        };
        campaign.updatedAt = at;
        this.commit(campaign, at);
        return {
          bound: false,
          sessionId: previous,
          status: "IGNORED_UNRELATED",
          reason: project.bindingReconciliationStatus.reason,
        };
      }

      const rebindReason = canonicalMatch
        ? `rebound ${previous} -> ${input.candidateSessionId} via canonical Host session resolver`
        : `rebound ${previous} -> ${input.candidateSessionId} (${input.reason ?? "prior_session_inactive"})`;
      await fenceReplacedSessionLease({ leases: this.resourceLeases, campaign, project, previousSessionId: previous, candidateSessionId: input.candidateSessionId, reason: rebindReason, at });
      project.lastExecutorSessionId = input.candidateSessionId;
      project.bindingReconciliationStatus = {
        status: "REBOUND_REPLACEMENT",
        sessionId: input.candidateSessionId,
        previousSessionId: previous,
        reason: rebindReason,
        at,
      };
      appendBoundedDirectorEvent(this.deps.store, campaign, {
        id: `session-rebind:${campaign.autopilotId}:${input.candidateSessionId}:${Date.parse(at) || Date.now()}`,
        at,
        kind: "EXECUTOR_HAND_BACK",
        key: `session-rebind|${campaign.autopilotId}|${project.workspaceKey}|${previous}|${input.candidateSessionId}`,
        project: project.projectName,
        workspaceKey: project.workspaceKey,
        state: "READY_FOR_REVIEW",
        stage: null,
        sourceHead: project.sourceIdentity ?? "",
        modelIdentity: campaign.directorConfig?.modelId ?? "director",
        policyFingerprint: null,
        sourceOrigin: "remediation",
        evidence: [
          `sessionRebound ${previous} -> ${input.candidateSessionId}`,
          `reason ${rebindReason}`,
        ],
      });
      campaign.updatedAt = at;
      this.commit(campaign, at);
      return {
        bound: true,
        sessionId: input.candidateSessionId,
        status: "REBOUND_REPLACEMENT",
        reason: rebindReason,
      };
    });
  }

  /** D3: Record a provenance-backed verification receipt for one project/source identity. */
  async recordDirectorVerification(
    autopilotId: string,
    workspaceKey: string,
    receipt: ZaicodeDirectorVerificationReceipt,
  ): Promise<ZaicodeAuditAutopilotCampaign | null> {
    return this.mutate(autopilotId, (campaign) => {
      const project = campaign.projects.find((entry) => entry.workspaceKey === workspaceKey);
      if (!project) return;
      project.verificationReceipt = receipt;
      campaign.updatedAt = this.now();
    });
  }

  /**
   * SAIHANDOFF XXV §6: the dependency a supervisory wait may legally name.
   *
   * A wait is a promise that some component will produce the missing evidence.
   * Returning null means no such producer exists, so the caller must initiate a
   * read-only investigation instead of parking the project forever.
   */
  private supervisoryWaitDependency(campaign: ZaicodeAuditAutopilotCampaign, project: ZaicodeAuditAutopilotProject, decision: NonNullable<ZaicodeAuditAutopilotProject["lastSupervisoryDecision"]>, saipenMission?: ZaicodeSaipenMissionSnapshot | null) {
    return resolveSupervisoryWaitDependency({ storeRoot: this.deps.store.root(), campaign, project, decision, saipenMission, verificationAssigned: this.verificationProducerAssigned(campaign, project) });
  }

  /** Whether some dispatched component is actually producing verification evidence. */
  private verificationProducerAssigned(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
  ): boolean {
    if (project.campaignId || project.directorDirectReview) return true;
    return this.attachedVerifications(campaign.autopilotId).some(
      (record) =>
        record.workspaceKey === project.workspaceKey &&
        record.state === "ADMITTED" &&
        record.verification,
    );
  }

  private async observeSupervisoryWait(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decision: NonNullable<ZaicodeAuditAutopilotProject["lastSupervisoryDecision"]>,
    at: string,
  ): Promise<boolean> {
    const wait = decision.wait;
    if (!wait || Date.parse(at) < Date.parse(wait.nextEligibleAt)) return false;
    // Round 2: legal-wait deadline. `wait.startedAt` is now compared to now:
    // past the per-kind bound the wait is void (returned completed so the
    // caller clears the decision and re-consults), stamped with the consult
    // COOLDOWN backoff the stale path uses, and counted per dependency.
    // Three expiries on the same dependency park BLOCKED. The VERIFICATION
    // became-unassigned self-heal below stays ahead of this for its kind --
    // a producer that vanished voids immediately and is not an expiry.
    const deadlineMs =
      ZAICODE_DIRECTOR_SUPERVISORY_WAIT_DEADLINE_MS[wait.dependency];
    const startedMs = Date.parse(wait.startedAt);
    const nowMs = Date.parse(at);
    const expired =
      Number.isFinite(deadlineMs) &&
      Number.isFinite(startedMs) &&
      Number.isFinite(nowMs) &&
      nowMs - startedMs > deadlineMs &&
      !(wait.dependency === "VERIFICATION" && !this.verificationProducerAssigned(campaign, project));
    if (expired) {
      const key = `${wait.dependency}:${wait.dependencyId}`;
      project.expiredSupervisoryWaits ??= {};
      project.expiredSupervisoryWaits[key] = (project.expiredSupervisoryWaits[key] ?? 0) + 1;
      const attempts = project.expiredSupervisoryWaits[key]!;
      project.lastSupervisoryConsult = {
        sourceIdentity: decision.sourceIdentity,
        generation: decision.generation,
        ...(decision.inputKey ? { inputKey: decision.inputKey } : {}),
        decisionId: decision.decisionId,
        at,
        outcome: "COOLDOWN",
        nextEligibleAt: new Date(nowMs + 60_000).toISOString(),
        reason: `supervisory ${wait.dependency} wait on ${wait.dependencyId} expired after ${Math.round((nowMs - startedMs) / 60_000)}min (deadline ${Math.round(deadlineMs / 60_000)}min); expiry ${attempts} of ${ZAICODE_DIRECTOR_SUPERVISORY_WAIT_MAX_EXPIRED}`,
      };
      project.directorStopReason = "WAITING_RESOURCE";
      if (attempts >= ZAICODE_DIRECTOR_SUPERVISORY_WAIT_MAX_EXPIRED) {
        project.state = "BLOCKED";
        project.stop = {
          by: "blocked",
          code: "DIRECTOR_MISSION_BLOCKED",
          reason: `${wait.dependency} dependency ${wait.dependencyId} expired ${attempts} supervisory waits in a row (${wait.completionCondition}); parking BLOCKED instead of waiting forever`,
          at,
        };
        project.directorStopReason = "DIRECTOR_MISSION_BLOCKED";
        this.setProjectLifecycle(
          project,
          "BLOCKED",
          project.stop.reason,
          at,
          {
            nextAction:
              "Restore the stranded dependency producer, then resume the campaign",
            blockerCode: "DIRECTOR_MISSION_BLOCKED",
          },
        );
        zaicodeAuditAutopilotRollUp(campaign, at);
      }
      return true;
    }
    wait.nextEligibleAt = new Date(Date.parse(at) + 60_000).toISOString();
    if (wait.dependency === "AUTHORITY")
      return (await this.verifyGrantForRepair(campaign, project, at)).covered;
    if (wait.dependency === "VERIFICATION") {
      // The producer may have finished without evidence, or may never have been
      // dispatched. Either way the wait is void: let the Director reason again
      // instead of re-polling evidence nobody is producing (XXV §6).
      if (
        !this.deps.readVerificationEvidence ||
        !this.verificationProducerAssigned(campaign, project)
      )
        return true;
      const evidence = await this.boundedObservation(
        "Director verification dependency",
        this.deps.readVerificationEvidence(project.workspacePath, decision.sourceIdentity),
      ).catch(() => null);
      if (
        !evidence ||
        evidence.sourceIdentity !== decision.sourceIdentity ||
        JSON.stringify(evidence) === JSON.stringify(project.verificationReceipt)
      )
        return false;
      project.verificationReceipt = evidence;
      return true;
    }
    if (wait.dependency === "DELIVERY") {
      const handoff = loadDirectorHandoffArtifact(
        this.deps.store.root(),
        campaign.autopilotId,
        wait.dependencyId,
      );
      if (!handoff?.targetSessionId || !handoff.hostCommandId || !this.deps.querySessionCommands)
        return true;
      if (!RECONCILABLE_DELIVERY_STATES.has(handoff.deliveryState)) return true;
      const commands = await this.boundedObservation(
        "Director uncertain command reconciliation",
        this.deps.querySessionCommands({
          workspacePath: project.workspacePath,
          sessionId: handoff.targetSessionId,
          commandIds: [handoff.hostCommandId],
        }),
      ).catch(() => []);
      const status = commands
        .find((command) => command.commandId === handoff.hostCommandId)
        ?.status.toLowerCase();
      if (status !== "admitted" && status !== "rejected" && status !== "noop") return false;
      updateDirectorHandoffArtifact(
        this.deps.store.root(),
        campaign.autopilotId,
        handoff.handoffId,
        {
          deliveryState: status === "admitted" ? "ADMITTED" : "REFUSED_TERMINAL",
          deliveryReason: `CommandInbox reconciled ${handoff.hostCommandId} as ${status}`,
          updatedAt: at,
        },
      );
      return true;
    }
    // The bound executor changed under the wait: the old target cannot produce
    // the completion this wait named, so reconcile the wait instead of stalling.
    if (project.lastExecutorSessionId !== wait.dependencyId) return true;
    return this.reconcileExecutorHandback(
      campaign,
      project,
      wait.dependencyId,
      Date.parse(wait.startedAt),
    );
  }

  private async reconcileExecutorHandback(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    sessionId: string,
    since: number,
  ): Promise<boolean> {
    if (!this.deps.readExecutorHandback) return false;
    const handback = await this.boundedObservation(
      "Director executor dependency",
      this.deps.readExecutorHandback({
        workspacePath: project.workspacePath,
        sessionId,
        since,
      }),
    ).catch(() => null);
    if (!handback) return false;
    const admission = this.admitDirectorLifecycleLocked(campaign, {
      ...handback,
      workspaceKey: project.workspaceKey,
      campaignId: campaign.autopilotId,
    });
    return admission.admitted || admission.scheduledReview;
  }

  /**
   * SAIHANDOFF-6 §3 (T-686): would re-running the requested verification
   * examine anything the certified CLEAN_VERIFIED conclusion has not already
   * covered? Suppression requires the canonical conclusion, a clean verified
   * iteration at the decision's current bytes (inputKey fencing proves the
   * decision describes those bytes), no unresolved findings, and no new
   * evidence: no acceptance-criteria change, no fresh executor handback, and
   * no attached operator verification. Any of those legitimately reopens
   * verification.
   */
  private async directorRedundantVerificationGuard(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    currentSourceIdentity: string | null,
  ): Promise<{ suppressed: boolean; reason: string | null }> {
    if (project.directorConclusionStatus !== "CLEAN_VERIFIED") {
      return { suppressed: false, reason: "no certified CLEAN_VERIFIED conclusion" };
    }
    if (
      !currentSourceIdentity ||
      currentSourceIdentity === "unknown" ||
      currentSourceIdentity.startsWith("partial:")
    ) {
      return { suppressed: false, reason: "current source is not verifiable" };
    }
    if (project.conclusionInputKey !== directorConclusionInput(project)) {
      return { suppressed: false, reason: "objective evidence changed since certification" };
    }
    const verifiedAtCurrentSource = project.iterations
      .slice(project.convergenceBaseIndex ?? 0)
      .some(
        (iteration) =>
          iteration.outcome === "clean" &&
          Boolean(iteration.combinedSha256) &&
          iteration.sourceIdentity === currentSourceIdentity &&
          (iteration.completedSourceIdentity ?? iteration.sourceIdentity) === currentSourceIdentity,
      );
    if (!verifiedAtCurrentSource) {
      return { suppressed: false, reason: "no clean verified iteration at the current source" };
    }
    if (project.findings.some((finding) => !finding.resolved)) {
      return { suppressed: false, reason: "open findings require work" };
    }
    const certifiedCriteria = (
      campaign.directorConfig?.projects.find((entry) => entry.workspaceKey === project.workspaceKey)
        ?.acceptanceCriteria ?? ""
    )
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join("\n");
    if (certifiedCriteria !== (project.conclusionCriteria ?? null)) {
      return { suppressed: false, reason: "acceptance criteria changed since certification" };
    }
    if ((project.lastExecutorHandbackId ?? null) !== (project.conclusionHandbackId ?? null)) {
      return { suppressed: false, reason: "a fresh executor handback arrived since certification" };
    }
    const attachedOperatorVerification = this.deps.store
      .listDirectorOneshots()
      .some(
        (entry) =>
          entry.state === "ADMITTED" &&
          entry.campaignId === campaign.autopilotId &&
          entry.workspaceKey === project.workspaceKey &&
          entry.verification,
      );
    if (attachedOperatorVerification) {
      return { suppressed: false, reason: "an operator-requested verification is still attached" };
    }
    const { receipt, evidenceTrust } = await this.boundedObservation(
      "Director conclusion evidence",
      readDirectorConclusionEvidence(this.deps.readVerificationEvidence, campaign, project, {
        observedSource: currentSourceIdentity,
        resolve: this.deps.resolveVerificationTrust,
        receiptsRoot: join(this.deps.store.root(), campaign.autopilotId, "receipts"),
      }),
    );
    if (
      JSON.stringify(receipt) !== JSON.stringify(project.verificationReceipt ?? null) ||
      !evidenceTrust ||
      buildCleanConclusion(
        campaign,
        project,
        this.now(),
        receipt,
        evidenceTrust,
        currentSourceIdentity,
      )?.conclusionStatus !== "CLEAN_VERIFIED"
    ) {
      return {
        suppressed: false,
        reason: "current verification no longer matches the certified conclusion",
      };
    }
    return {
      suppressed: true,
      reason: `CLEAN_VERIFIED already covers source ${currentSourceIdentity}`,
    };
  }

  private async tryOpenDirectorOrA3Iteration(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
  ): Promise<string> {
    // Round 2: a generation-failure cooldown (same source) is honoured
    // before any dispatch decision, so a dead generate lane backs off
    // instead of being retried at heartbeat rate. A source change resets
    // the gate (the counter is per-source).
    if (
      project.generationNextEligibleAt &&
      project.generationFailureSource &&
      Date.parse(project.generationNextEligibleAt) > Date.parse(at)
    ) {
      this.setProjectLifecycle(
        project,
        "INSPECTING_SOURCE",
        `Audit generation is cooling down until ${project.generationNextEligibleAt} after ${project.generationFailures} failure(s) on ${project.generationFailureSource}`,
        at,
        { nextAction: `Retry audit generation at ${project.generationNextEligibleAt}` },
      );
      return `${project.projectName}: audit generation cooling down until ${project.generationNextEligibleAt}`;
    }
    // SAIHANDOFF-14 §4 (T-686): an in-flight DIRECT REVIEW owns the tick until
    // its job settles. Nothing else may dispatch into the same investigation.
    const settledDirectReview = await this.settleDirectorDirectReview(campaign, project, at);
    if (settledDirectReview) return settledDirectReview;
    const latestHandoff = project.latestHandoffId
      ? loadDirectorHandoffArtifact(
          this.deps.store.root(),
          campaign.autopilotId,
          project.latestHandoffId,
        )
      : null;
    if (
      latestHandoff?.auditCampaignId.startsWith("direct-review:") &&
      latestHandoff.targetSessionId &&
      ["ADMITTED", "QUEUED", "MODEL_INPUT_COMMITTED"].includes(latestHandoff.deliveryState)
    ) {
      const active = await this.reconcileExecutorTurn(campaign, project, {
        sessionId: latestHandoff.targetSessionId,
        at: latestHandoff.createdAt,
      });
      const silent = this.settleSilentDirectHandoff(
        campaign,
        project,
        latestHandoff.handoffId,
        active,
        at,
      );
      if (silent) return silent;
      noteDirectorWaitsForExecutor(
        project,
        `The executor session ${latestHandoff.targetSessionId} works on ${latestHandoff.handoffId}`,
        at,
      );
      return `${project.projectName}: waiting for the bound Direct Review corrective turn`;
    }
    const corrective = project.directorCorrectiveTurn;
    if (corrective) {
      // Auditing a tree its executor is editing pays for a verdict about bytes
      // that are already gone, so this turn ends first.
      const active = await this.reconcileExecutorTurn(campaign, project, corrective);
      if (
        project.directorCorrectiveTurn &&
        !directorCorrectiveTurnWentSilent(
          corrective,
          active,
          at,
          directorExecutorSeenActiveAt(project, corrective.sessionId),
        )
      ) {
        noteDirectorWaitsForExecutor(
          project,
          `The executor session ${corrective.sessionId} works on the Director's decision ${corrective.decisionId}`,
          at,
        );
        return `${project.projectName}: waiting for the executor turn of ${corrective.decisionId}`;
      }
      project.directorCorrectiveTurn = null;
    }
    const saipenMission = await this.observeSaipenMission(campaign, project, at);
    const saipenGate = evaluateSaipenTickGate(project, saipenMission, at, (p, s, m, t, o) =>
      this.setProjectLifecycle(p, s, m, t, o),
    );
    if (saipenGate) return saipenGate;
    let sup = project.lastSupervisoryDecision;
    if (campaign.directorConfig?.enabled && this.deps.generateDirectorText) {
      if (
        this.deps.readDirectorExecutorActivity &&
        project.iteration === 0 &&
        !project.lastExecutorHandbackId
      ) {
        const activity = await this.boundedObservation(
          "Director existing executor activity",
          this.deps.readDirectorExecutorActivity(
            project.workspacePath,
            project.lastExecutorSessionId ?? null,
          ),
        ).catch(() => null);
        if (!activity) {
          this.setProjectLifecycle(
            project,
            "DISCOVERING_PROJECT",
            "Discovering the project baseline: checking existing executor activity before the first review (an absent executor is not a prerequisite)",
            at,
            { nextAction: "Retry executor session check on next tick" },
          );
          return `${project.projectName}: waiting to verify the existing executor's state`;
        }
        if (activity.active) {
          if (
            activity.sessionId &&
            project.bindingReconciliationStatus?.status !== "BOUND_ACTIVE"
          ) {
            project.lastExecutorSessionId = activity.sessionId;
            project.bindingReconciliationStatus = {
              status: "BOUND_ACTIVE",
              sessionId: activity.sessionId,
              previousSessionId: null,
              reason: "Host observed an active interactive executor in this project",
              at,
            };
          }
          project.directorStopReason = "WAITING_FOR_EXECUTOR";
          this.setProjectLifecycle(
            project,
            "OBSERVING_EXECUTOR",
            "Preserving active executor turn; independent review scheduled at next safe boundary",
            at,
            { nextAction: "Review after active executor turn completes" },
          );
          return `${project.projectName}: observing the existing executor's current turn`;
        }
        const binding = project.bindingReconciliationStatus;
        if (binding?.status === "BOUND_ACTIVE" && project.lastExecutorSessionId) {
          await this.reconcileExecutorHandback(
            campaign,
            project,
            project.lastExecutorSessionId,
            Date.parse(binding.at),
          );
        }
      }
      let sourceIdentityError: string | null = null;
      const sourceIdentity = await this.observeSourceIdentity(
        "supervisory source identity read",
        project.workspacePath,
      ).catch((error: unknown) => {
        sourceIdentityError = errorText(error);
        return null;
      });
      if (!sourceIdentity || sourceIdentity === "unknown") {
        this.setProjectLifecycle(
          project,
          "INSPECTING_SOURCE",
          sourceIdentityError
            ? `Source identity read failed (${sourceIdentityError}); retrying on next tick`
            : "Collecting verified workspace source identity before requesting Director decision",
          at,
          {
            nextAction: "Verify workspace source identity",
            ...(sourceIdentityError ? { blockerCode: "SOURCE_IDENTITY_UNAVAILABLE" } : {}),
          },
        );
        return `${project.projectName}: waiting for a verified source identity`;
      }
      const partialSource = sourceIdentity.startsWith("partial:");
      const acceptanceCriteria = campaign.directorConfig.projects.find(
        (entry) => entry.workspaceKey === project.workspaceKey,
      )?.acceptanceCriteria;
      let attached = this.attachedVerifications(campaign.autopilotId).find(
        (record) =>
          record.workspaceKey === project.workspaceKey &&
          record.verification!.acceptanceCriteria === acceptanceCriteria,
      );
      if (attached && !partialSource && attached.verification!.sourceIdentity !== sourceIdentity) {
        attached =
          (await this.updateOneshot(attached.id, (current) => {
            if (
              current.state !== "ADMITTED" ||
              current.campaignId !== campaign.autopilotId ||
              !current.verification
            )
              return current;
            if (current.verification.sourceMode === "EXACT") {
              return {
                ...current,
                state: "SETTLED",
                settledAt: at,
                settleReason: "requested source snapshot unavailable",
              };
            }
            return {
              ...current,
              executorSessionId: project.lastExecutorSessionId ?? null,
              verification: {
                ...current.verification,
                afterIteration: project.iteration,
                sourceIdentity,
              },
              lastAdmissionReason: `verification rebound from ${current.verification.sourceIdentity} to ${sourceIdentity}`,
            };
          })) ?? undefined;
      }
      if (
        attached?.state === "ADMITTED" &&
        !partialSource &&
        attached.verification!.afterIteration >= project.iteration
      ) {
        const admission = decideDirectorDispatch(
          this.deps.store,
          campaign,
          project,
          at,
          undefined,
          this.adaptiveCapacityFor(campaign),
        );
        if ("action" in admission) {
          noteDirectorDispatchGate(project, admission.action, at);
          return admission.action;
        }
        this.cancelSupervisoryConsultations(campaign.autopilotId, project.workspaceKey);
        return this.openIteration(campaign, project, at, admission.leaseId);
      }
      const inputKey = directorSupervisoryInputKey(campaign, project, sourceIdentity, saipenMission);
      if (sup?.inputKey !== inputKey || !sup?.hostValidated) sup = null;
      if (sup?.wait) {
        const completed = await this.observeSupervisoryWait(campaign, project, sup, at);
        if (!completed)
          return `${project.projectName}: Director is waiting for ${sup.wait.completionCondition}`;
        // A normal settlement clears the consult so the fresh decision is
        // consulted immediately. An EXPIRY void (round 2) instead stamped a
        // COOLDOWN consult at `at` inside observeSupervisoryWait -- preserve
        // that stamp: tryOpen honours its nextEligibleAt before queueing, so
        // the voided wait backs off instead of re-consulting at full rate.
        // A BLOCKED park fences the queued consult in Phase 1 regardless.
        const expiredStamp =
          project.lastSupervisoryConsult?.outcome === "COOLDOWN" &&
          project.lastSupervisoryConsult.at === at
            ? project.lastSupervisoryConsult
            : null;
        project.lastSupervisoryConsult = expiredStamp;
        project.lastSupervisoryDecision = null;
        if (expiredStamp) {
          // Expiry void: do NOT force-queue a fresh consult this tick --
          // the COOLDOWN stamp gates re-consult in tryOpen until its
          // window elapses. (A BLOCKED park is already recorded; the
          // stamp is its backoff provenance.)
          if (project.state !== "BLOCKED") project.directorStopReason = "WAITING_RESOURCE";
          return `${project.projectName}: supervisory ${sup.wait.dependency} wait expired (${sup.wait.completionCondition} never arrived); backing off until ${expiredStamp.nextEligibleAt}`;
        }
        project.directorStopReason = null;
        this.supervisoryQueue.set(this.supervisoryKey(campaign.autopilotId, project.workspaceKey), {
          autopilotId: campaign.autopilotId,
          workspaceKey: project.workspaceKey,
          sourceIdentity,
          inputKey: directorSupervisoryInputKey(campaign, project, sourceIdentity, saipenMission),
          saipenMission,
        });
        return `${project.projectName}: dependency settled; requesting a fresh Director decision`;
      }
      const key = this.supervisoryKey(campaign.autopilotId, project.workspaceKey);
      const operation = this.supervisoryInFlight.get(key);
      const pending = project.pendingSupervisoryDecision;
      if (pending && !operation) {
        // A previous Host exited after reserving the request. Its provider
        // outcome is unknown, so retain the charge before considering a retry.
        if (campaign.directorBudget) {
          settleDirectorSingleReservation(
            campaign.directorBudget,
            pending.reservationKey,
            0,
            at,
            true,
          );
        }
        project.pendingSupervisoryDecision = null;
        project.lastSupervisoryConsult = {
          sourceIdentity: pending.sourceIdentity,
          generation: pending.generation,
          ...(pending.inputKey ? { inputKey: pending.inputKey } : {}),
          decisionId: pending.decisionId,
          at,
          outcome: "COOLDOWN",
          nextEligibleAt: new Date(Date.parse(at) + 60_000).toISOString(),
          reason: "previous Host exited with a provider invocation still outstanding",
        };
      }
      // Round 2: a direct-review delivery retry (pendingFeedbackRetry keyed
      // by auditCampaignId `direct-review:<reviewId>`) gates re-consult.
      // Before its bounded backoff elapses the tick waits on the retry
      // instead of re-running the identical review into the identical
      // refusal; once due, the retry re-delivers the persisted handoff
      // first (its reschedule re-arms the gate), and only then may a fresh
      // consult queue.
      if (
        !sup &&
        project.pendingFeedbackRetry &&
        !project.pendingFeedbackRetry.disabled &&
        project.pendingFeedbackRetry.auditCampaignId.startsWith("direct-review:")
      ) {
        const retry = project.pendingFeedbackRetry;
        const retryDue =
          !retry.nextRetryAt || Date.parse(retry.nextRetryAt) <= Date.parse(at);
        if (!retryDue) {
          this.setProjectLifecycle(
            project,
            "INSPECTING_SOURCE",
            `Direct Review corrective handoff ${retry.handoffId} was not deliverable (${retry.lastError}); bounded feedback retry at ${retry.nextRetryAt}`,
            at,
            { nextAction: `Retry the corrective handoff at ${retry.nextRetryAt}` },
          );
          return `${project.projectName}: awaiting the bounded Direct Review delivery retry at ${retry.nextRetryAt}`;
        }
        const retryDecisions: ZaicodeAuditAutopilotStepResult["decisions"] = [];
        const retryActions: string[] = [];
        await this.retryPendingDirectorFeedback(campaign, project, retryDecisions, retryActions, at);
        if (retryActions.length > 0) return retryActions[0]!;
      }
      const consult =
        project.lastSupervisoryConsult?.inputKey === inputKey
          ? project.lastSupervisoryConsult
          : null;
      if (!sup && consult?.outcome === "RESOURCE_REFUSED" && !consult.nextEligibleAt) {
        // Legacy/producer-unknown refusal carrying no eligibility time. The
        // old behaviour parked the lifecycle here forever: NeedsWakeup
        // refused to wake a bare RESOURCE_REFUSED, so no later tick ever
        // re-consulted. Stamp the same bounded 60s retry the sibling
        // COOLDOWN paths use and let the branch below wait on it; the retry
        // still re-resolves the route and re-reserves budget, so a hard
        // limit is re-refused truthfully instead of dispatched blindly.
        consult.nextEligibleAt = new Date(Date.parse(at) + 60_000).toISOString();
      }
      if (!sup && consult?.nextEligibleAt && Date.parse(consult.nextEligibleAt) > Date.parse(at)) {
        const isModelIssue = /model|provider|unavailable|not found|disabled/i.test(
          consult.reason ?? "",
        );
        this.setProjectLifecycle(
          project,
          isModelIssue ? "MODEL_UNAVAILABLE" : "REQUESTING_DIRECTOR_DECISION",
          consult.reason
            ? `${consult.reason} (retrying at ${consult.nextEligibleAt})`
            : `Waiting for Director retry window until ${consult.nextEligibleAt}`,
          at,
          {
            nextAction: `Retry Director consultation at ${consult.nextEligibleAt}`,
            ...(isModelIssue ? { blockerCode: "MODEL_UNAVAILABLE" } : {}),
          },
        );
        return `${project.projectName}: waiting for the Director until ${consult.nextEligibleAt}`;
      }
      if (!sup && (!consult || consult.nextEligibleAt)) {
        if (operation?.request.inputKey !== inputKey) {
          // The Director decides with the authority that stands now; without a
          // recorded answer its first corrective decision would be refused.
          if (!campaign.grants?.[project.workspaceKey]) {
            await this.verifyGrantForRepair(campaign, project, at);
          }
          operation?.controller.abort();
          this.supervisoryQueue.set(key, {
            autopilotId: campaign.autopilotId,
            workspaceKey: project.workspaceKey,
            sourceIdentity,
            inputKey,
            saipenMission,
          });
        }
        this.setProjectLifecycle(
          project,
          "REQUESTING_DIRECTOR_DECISION",
          `Requesting independent Director decision for ${campaign.directorConfig.modelId} on revision ${sourceIdentity.slice(0, 24)}`,
          at,
          { nextAction: "Await independent Director supervisory decision" },
        );
        return `${project.projectName}: awaiting the independent Director's decision for revision ${sourceIdentity}`;
      }
      if (partialSource) {
        return `${project.projectName}: source verification is incomplete${sup ? ` (${sup.rationale})` : ""}`;
      }
      if (
        sup &&
        DIRECT_REVIEW_ACTIONS.has(sup.action) &&
        sup.dispatchedActionId &&
        sup.dispatchedActionId.startsWith("direct-review:")
      ) {
        // A genuinely dispatched review settles at the top of tryOpen...
        // (settleDirectorDirectReview owns every tick while it is in flight).
        // The refused/downgrade stamps below deliberately do NOT use this
        // prefix: they fall through to the plain A3 dispatch instead of
        // parking here forever awaiting a reconciliation that will never run.
        return `${project.projectName}: the focused decision is awaiting Direct Review reconciliation`;
      }
      if (project.directorDirectReview && (!sup || !DIRECT_REVIEW_ACTIONS.has(sup.action))) {
        return `${project.projectName}: outstanding Direct Review admission must settle before another investigation`;
      }
    }
    // Honor a fresh Host-validated supervisory decision from the independent Director model.
    if (
      campaign.directorConfig?.enabled &&
      sup &&
      sup.hostValidated &&
      !sup.dispatchedActionId &&
      sup.generation === (campaign.missionGeneration ?? 1)
    ) {
      if (
        sup.action === "OBSERVE_EXECUTOR" ||
        sup.action === "WAIT_FOR_DEPENDENCY" ||
        sup.action === "RECONCILE_UNCERTAIN_STATE"
      ) {
        // SAIHANDOFF XXV §6: a wait is legal only when a component is actually
        // assigned to produce the missing evidence. A verification receipt or
        // executor handback that nobody is producing is a circular wait, not a
        // dependency: refuse it and fall through to a read-only investigation.
        const dependency = this.supervisoryWaitDependency(campaign, project, sup, saipenMission);
        if (!dependency) {
          sup.dispatchedActionId = `no-producer-investigation:${sup.decisionId}`;
          this.setProjectLifecycle(
            project,
            "INSPECTING_SOURCE",
            `No assigned producer for the Director's ${sup.action}; initiating a read-only examination of the current source`,
            at,
            { nextAction: "Examine current source and acceptance criteria" },
          );
        } else {
          sup.dispatchedActionId = `wait:${sup.decisionId}`;
          sup.wait = {
            dependency: dependency.kind,
            dependencyId: dependency.id,
            startedAt: at,
            nextEligibleAt: at,
            completionCondition: dependency.condition,
          };
          project.directorStopReason =
            dependency.kind === "EXECUTOR" ? "WAITING_FOR_EXECUTOR" : "WAITING_RESOURCE";
          const external = dependency.kind === "VERIFICATION" || dependency.kind === "DELIVERY";
          this.setProjectLifecycle(
            project,
            dependency.kind === "EXECUTOR"
              ? "WAITING_FOR_EXECUTOR"
              : dependency.kind === "AUTHORITY"
                ? "AUTHORIZATION_REQUIRED"
                : external
                  ? "WAITING_FOR_EXTERNAL_DEPENDENCY"
                  : "VERIFYING",
            `Waiting for ${dependency.condition} (owner ${dependency.id})`,
            at,
            {
              nextAction:
                dependency.kind === "AUTHORITY"
                  ? "Re-read canonical SAIPEN authority on the next tick"
                  : "Reconcile the producer's durable outcome on the next tick",
            },
          );
          // RECONCILE_UNCERTAIN_STATE must trigger its reconciliation now, not
          // merely describe one. The delivery wait is the state whose producer
          // (Host CommandInbox) is queryable in this same tick.
          if (
            sup.action === "RECONCILE_UNCERTAIN_STATE" &&
            dependency.kind === "DELIVERY" &&
            (await this.observeSupervisoryWait(campaign, project, sup, at))
          ) {
            const expiredStamp =
              project.lastSupervisoryConsult?.outcome === "COOLDOWN" &&
              project.lastSupervisoryConsult.at === at
                ? project.lastSupervisoryConsult
                : null;
            project.lastSupervisoryConsult = expiredStamp;
            project.lastSupervisoryDecision = null;
            if (expiredStamp) {
              if (project.state !== "BLOCKED") project.directorStopReason = "WAITING_RESOURCE";
              return `${project.projectName}: supervisory DELIVERY wait expired; backing off until ${expiredStamp.nextEligibleAt}`;
            }
            project.directorStopReason = null;
            this.supervisoryQueue.set(
              this.supervisoryKey(campaign.autopilotId, project.workspaceKey),
              {
                autopilotId: campaign.autopilotId,
                workspaceKey: project.workspaceKey,
                sourceIdentity: sup.sourceIdentity,
                inputKey: directorSupervisoryInputKey(
                  campaign,
                  project,
                  sup.sourceIdentity,
                  saipenMission,
                ),
                saipenMission,
              },
            );
            return `${project.projectName}: reconciled the uncertain command outcome; requesting a fresh Director decision`;
          }
          return `${project.projectName}: Director is waiting for ${dependency.condition}`;
        }
      }
      if (sup.action === "ENTER_WATCHING") {
        const openFindings = project.findings.filter((f) => !f.resolved);
        if (openFindings.length === 0) {
          sup.dispatchedActionId = `watch:${sup.decisionId}`;
          // §11 (SAIHANDOFF): ENTER_WATCHING is a proposal, never a second,
          // weaker clean path. A new or unexamined project also has zero
          // findings, so the model's watching proposal may only rest the
          // project AFTER the canonical objective conclusion (acceptance
          // criteria, current source identity, required clean passes, trusted
          // receipts, no unfinished corrective work) certifies it.
          const conclusion = await resolveAndApplyDirectorConclusion(
            this.deps.store,
            this.deps.readVerificationEvidence,
            campaign,
            project,
            at,
            {
              ...(this.deps.resolveVerificationTrust
                ? { resolve: this.deps.resolveVerificationTrust }
                : {}),
              receiptsRoot: join(this.deps.store.root(), campaign.autopilotId, "receipts"),
              observedSource: sup.sourceIdentity,
            },
          );
          if (
            conclusion?.conclusionStatus === "CLEAN_VERIFIED" &&
            zaicodeAuditAutopilotEnterQuiescent(campaign, project.workspaceKey, at, sup.rationale)
          ) {
            this.setProjectLifecycle(
              project,
              "VERIFIED_WATCHING",
              `Canonical conclusion CLEAN_VERIFIED on source ${sup.sourceIdentity}; watching for new evidence`,
              at,
              {
                nextAction: "Reopen investigation only on a genuine new source or completion event",
              },
            );
            return `${project.projectName}: Director entered persistent watching after canonical verification (${sup.rationale})`;
          }
          // Idle/unexamined is not clean: honor the decision by dispatching a
          // fresh audit iteration that examines the current source (fall
          // through to the ordinary dispatch below; `dispatchedActionId`
          // already consumes this decision so it cannot park the project).
          sup.dispatchedActionId = `watch-audit:${sup.decisionId}`;
        }
      }
      if (sup.action === "VERIFY_COMPLETION") {
        sup.dispatchedActionId = `verify:${sup.decisionId}`;
        await resolveAndApplyDirectorConclusion(
          this.deps.store,
          this.deps.readVerificationEvidence,
          campaign,
          project,
          at,
          {
            ...(this.deps.resolveVerificationTrust
              ? { resolve: this.deps.resolveVerificationTrust }
              : {}),
            receiptsRoot: join(this.deps.store.root(), campaign.autopilotId, "receipts"),
            observedSource: sup.sourceIdentity,
          },
        );
        if (project.state !== "RUNNING") {
          return `${project.projectName}: Director verified completion (${project.directorConclusionStatus ?? project.state})`;
        }
      }
      // SAIHANDOFF-6 §3 (T-686): the Host, not the model's manners, ends
      // clean-audit storms. After the canonical conclusion certified
      // CLEAN_VERIFIED for the current source, a repeated verification
      // proposal without new evidence (no source drift, no criteria change,
      // no fresh executor handback, no attached operator verification) is
      // suppressed and the project rests in persistent watching.
      if (
        sup.action === "REQUEST_FULL_A3" ||
        sup.action === "REQUEST_FOCUSED_VERIFICATION" ||
        sup.action === "REQUEST_SPECIALIST_AUDIT" ||
        sup.action === "REQUEST_MISSING_EVIDENCE"
      ) {
        // The consult's inputKey fencing already proved the decision describes
        // the CURRENT bytes (a drift invalidates the decision upstream), so the
        // decision's own source identity is the current one here.
        const guard = await this.directorRedundantVerificationGuard(
          campaign,
          project,
          sup.sourceIdentity,
        );
        if (guard.suppressed) {
          sup.dispatchedActionId = `storm-guard:${sup.decisionId}`;
          project.redundantAuditProposals = (project.redundantAuditProposals ?? 0) + 1;
          const rested = zaicodeAuditAutopilotEnterQuiescent(
            campaign,
            project.workspaceKey,
            at,
            `redundant ${sup.action} suppressed: CLEAN_VERIFIED holds for the current source`,
          );
          if (rested) {
            this.setProjectLifecycle(
              project,
              "VERIFIED_WATCHING",
              `CLEAN_VERIFIED already holds for source ${sup.sourceIdentity}; redundant verification suppressed`,
              at,
              { nextAction: "Watch for new source or completion evidence" },
            );
          }
          return rested
            ? `${project.projectName}: suppressed redundant ${sup.action}; persistent watching retained (clean-audit storm guard)`
            : `${project.projectName}: suppressed redundant ${sup.action}; already CLEAN_VERIFIED at this source (clean-audit storm guard)`;
        }
      }
      if (sup.action === "DISPATCH_CORRECTIVE_WORK" || sup.action === "CHANGE_REPAIR_STRATEGY") {
        const directiveText = sup.strategyChange || sup.directive || sup.rationale;
        project.strategyDirective = `[${sup.action}] ${directiveText}`;
        if (sup.action === "CHANGE_REPAIR_STRATEGY") {
          project.strategyLevel = (project.strategyLevel ?? 0) + 1;
          project.strategyHistory ??= [];
          project.strategyHistory.push({
            level: project.strategyLevel,
            findingFingerprint: project.lastOpenFindingFingerprint ?? "supervisory",
            directive: project.strategyDirective,
            at,
          });
        }
        const granted = await this.verifyGrantForRepair(campaign, project, at);
        const dispatchSource = await this.observeSourceIdentity(
          "Director corrective dispatch source identity",
          project.workspacePath,
          true,
        ).catch(() => null);
        if (dispatchSource !== sup.sourceIdentity) {
          return `${project.projectName}: deferring corrective work until the decision's source can be verified`;
        }
        // Truthful downgrade bookkeeping: when corrective delivery cannot
        // proceed this tick (no grant, no session channel, non-QUEUED
        // delivery), the findings must not vanish silently. pendingFeedbackRetry
        // here is keyed by the SUPERVISORY decision (no SAIHANDOFF artifact
        // exists on this path), so it is a bounded retry/deferral record --
        // bounded by the next A3 audit's own findings delivery, which
        // supersedes it (deliverDirectorRepairFeedback always rewrites this
        // slot for the iteration's handoff). Never dispatch without a grant.
        let correctiveRefusal: string | null = null;
        let deliveredCorrective: Awaited<
          ReturnType<ZaicodeAuditAutopilotService["deliverDirectorSessionFindingLocked"]>
        > | null = null;
        if (
          granted.covered &&
          this.deps.postDirectorSessionMessage &&
          (project.lastExecutorSessionId || this.deps.resolveDirectorSession)
        ) {
          const strikes = directorSourceStrikes(project, sup.sourceIdentity);
          if (strikes >= DIRECTOR_SAME_SOURCE_LIMIT) {
            sup.dispatchedActionId = `parked:${sup.decisionId}`;
            const reason = parkDirectorNoProgress(campaign, project, sup.sourceIdentity, strikes, at);
            return `${project.projectName}: ${reason}; parked`;
          }
          const leaseGate = await acquireCorrectiveResourceLease({
            leases: this.resourceLeases,
            campaign,
            project,
            decisionId: sup.decisionId,
            saipenMission,
            currentMission: await this.observeSaipenMission(campaign, project, at, { fresh: true }),
            at,
            setLifecycle: (p, s, m, t, o) => this.setProjectLifecycle(p, s, m, t, o),
          });
          if (!leaseGate.ok) return leaseGate.action;
          const delivered = await this.deliverDirectorSessionFindingLocked({
            campaign,
            autopilotId: campaign.autopilotId,
            workspaceKey: project.workspaceKey,
            workspacePath: project.workspacePath,
            sessionId: project.lastExecutorSessionId ?? undefined,
            auditCampaignId: `supervise:${sup.decisionId}`,
            auditRunId: sup.decisionId,
            modelIdentity: sup.modelIdentity,
            auditedSourceIdentity: sup.sourceIdentity,
            at,
            finding: buildCorrectiveFindingWithMission({ project, sup, directiveText, saipenMission }),
          });
          if (delivered.deliveryState === "QUEUED" || delivered.deliveryState === "ADMITTED") {
            sup.dispatchedActionId = delivered.commandId ?? delivered.messageId ?? sup.decisionId;
            noteDirectorCorrectiveTurn(project, sup, delivered, at);
            return `${project.projectName}: Director dispatched ${sup.action} to executor session ${delivered.sessionId ?? "resolved"} (${sup.decisionId})`;
          }
          await this.resourceLeases.release({ leaseId: leaseGate.leaseId });
          deliveredCorrective = delivered;
        }
        sup.dispatchedActionId = `audit-after-${sup.action.toLowerCase()}:${sup.decisionId}`;
        // The corrective directive was NOT delivered: record the refusal so
        // the downgrade is never silent, and schedule the bounded feedback
        // retry. The A3 audit below still runs (fail-closed: no corrective
        // work without a grant); its own findings delivery supersedes this
        // record. delivered.retryable is honoured verbatim -- a terminal
        // refusal disables the retry but keeps lastError as the record.
        correctiveRefusal =
          deliveredCorrective?.reason ??
          (!granted.covered
            ? granted.reason
            : !this.deps.postDirectorSessionMessage
              ? "host has no Director session channel"
              : "no bound executor session to deliver corrective work to");
        const priorFeedbackAttempts =
          project.pendingFeedbackRetry?.handoffId === `supervise:${sup.decisionId}`
            ? project.pendingFeedbackRetry.attempts
            : 0;
        const feedbackAttempts = priorFeedbackAttempts + 1;
        const retryable = deliveredCorrective?.retryable ?? granted.covered === false;
        project.pendingFeedbackRetry = {
          handoffId: `supervise:${sup.decisionId}`,
          deliveryKey: `director-corrective:${sup.decisionId}`,
          auditCampaignId: `supervise:${sup.decisionId}`,
          auditRunId: sup.decisionId,
          auditedSourceIdentity: sup.sourceIdentity,
          attempts: feedbackAttempts,
          lastError: correctiveRefusal,
          lastState: deliveredCorrective?.deliveryState ?? "REFUSED_RETRYABLE",
          lastAttemptAt: at,
          nextRetryAt: retryable
            ? new Date(Date.parse(at) + directorFeedbackRetryDelayMs(feedbackAttempts)).toISOString()
            : null,
          disabled: !retryable,
        };
        this.setProjectLifecycle(
          project,
          "INSPECTING_SOURCE",
          `Corrective work not delivered (${correctiveRefusal}); falling through to the plain A3 audit, which re-delivers the findings`,
          at,
          { nextAction: "Dispatch the plain A3 audit for the current source" },
        );
        appendBoundedDirectorEvent(this.deps.store, campaign, {
          id: `corrective-downgrade:${sup.decisionId}:${feedbackAttempts}`,
          at,
          kind: "REMEDIATION_COMPLETED",
          key: `corrective-downgrade|${campaign.autopilotId}|${project.workspaceKey}|${sup.decisionId}|${feedbackAttempts}`,
          project: project.projectName,
          workspaceKey: project.workspaceKey,
          state: "AUDITING",
          stage: null,
          sourceHead: sup.sourceIdentity,
          modelIdentity: sup.modelIdentity,
          policyFingerprint: null,
          evidence: [
            `correctiveWorkDowngraded ${correctiveRefusal}`,
            `decisionId ${sup.decisionId}`,
            `feedbackRetry attempt ${feedbackAttempts}`,
          ],
        });
      } else if (DIRECT_REVIEW_ACTIONS.has(sup.action)) {
        const scope = sup.verificationScope || sup.directive || sup.rationale;
        const specialist =
          sup.action === "REQUEST_SPECIALIST_AUDIT"
            ? campaign.directorConfig.modelPolicy.specialists?.[project.workspaceKey]
            : null;
        if (
          sup.action === "REQUEST_SPECIALIST_AUDIT" &&
          (!specialist?.modelId || !specialist.expertise.trim())
        ) {
          // No authorized specialist: consume this decision for THIS tick
          // only (the downgrade stamp mirrors the corrective-work
          // audit-after-* pattern) and fall through to the plain A3
          // dispatch below. Stamping and returning here parked every later
          // tick at "awaiting Direct Review reconciliation" with nothing
          // dispatched.
          sup.dispatchedActionId = `audit-after-direct-review-refused:${sup.decisionId}`;
          this.setProjectLifecycle(
            project,
            "INSPECTING_SOURCE",
            `No specialist is authorized for this project; running the plain A3 audit for ${sup.action} instead`,
            at,
            { nextAction: "Dispatch the plain A3 audit for the current source" },
          );
        } else {
        const directive = specialist
          ? [`Delegated specialty: ${specialist.expertise}`, sup.directive]
              .filter(Boolean)
              .join("\n")
          : sup.action === "REQUEST_MISSING_EVIDENCE"
            ? [
                "Obtain the specific missing evidence in the stated scope. Report what remains unavailable.",
                sup.directive,
              ]
                .filter(Boolean)
                .join("\n")
            : (sup.directive ?? null);
        const cycleKey = directorVerificationCycleKey(campaign, project);
        let intent = project.directorDirectReview;
        if (!intent) {
          // T43: corrective handoffs on this source already changed nothing;
          // another review of the same bytes could only repeat itself.
          const strikes = directorSourceStrikes(project, sup.sourceIdentity);
          if (strikes >= DIRECTOR_SAME_SOURCE_LIMIT) {
            sup.dispatchedActionId = `parked:${sup.decisionId}`;
            const reason = parkDirectorNoProgress(campaign, project, sup.sourceIdentity, strikes, at);
            return `${project.projectName}: ${reason}; parked`;
          }
          // T-784: every DIRECT_REVIEW_ACTION here is a bounded READ-ONLY
          // examination. The campaign's mission policy plus the Director budget
          // already authorize the model call; requiring a SAIPEN repair grant
          // parked every decision at "awaiting verified authority", so the
          // supervisor was re-consulted forever without a dispatch.
          const admission = decideDirectorDispatch(
            this.deps.store,
            campaign,
            project,
            at,
            1,
            this.adaptiveCapacityFor(campaign),
          );
          if ("action" in admission) {
            noteDirectorDispatchGate(project, admission.action, at);
            return admission.action;
          }
          const reviewId = `direct-${randomUUID()}`;
          intent = {
            reviewId,
            jobId: null,
            scope,
            sourceIdentity: sup.sourceIdentity,
            cycleKey,
            startedAt: at,
            slotLeaseId: admission.leaseId,
          };
          project.directorDirectReview = intent;
          if (admission.leaseId) this.deps.store.bindAuditSlot(admission.leaseId, reviewId);
          const reserved = reserveDirectorCallsOrStop(
            campaign,
            project,
            {
              reservationKey: reviewId,
              auditCampaignId: reviewId,
              calls: 1,
              isNewIteration: false,
              at,
            },
            (entry, timestamp) => this.commit(entry, timestamp),
          );
          if (!reserved.ok) {
            if (admission.leaseId) this.deps.store.releaseAuditSlot({ leaseId: admission.leaseId });
            project.directorDirectReview = null;
            return reserved.stopAction;
          }
          this.commit(campaign, at);
        }
        const effort = campaign.directorConfig.modelPolicy.reasoningEffort;
        const fallback = campaign.directorConfig.modelPolicy.fallback;
        const withEffort = (model: string): string => {
          if (!effort) return model;
          const selection = parseModelPickerValue(model);
          return formatModelPickerValue({
            ...selection,
            options: { ...selection.options, reasoningLevel: effort },
          });
        };
        const dispatched = this.deps.audit.dispatchDirectReview
          ? await this.boundedObservation(
              "Director direct review dispatch",
              this.deps.audit.dispatchDirectReview({
                reviewId: intent.reviewId,
                workspaceKey: project.workspaceKey,
                workspacePath: project.workspacePath,
                projectName: project.projectName,
                scope,
                directive,
                autopilotId: campaign.autopilotId,
                sourceIdentity: sup.sourceIdentity,
                modelId: withEffort(specialist?.modelId ?? sup.modelIdentity),
                fallbackModelId:
                  !specialist && fallback.mode === "fallback" && fallback.modelId
                    ? withEffort(fallback.modelId)
                    : null,
                goal: project.currentGoalSummary ?? saipenMission?.missionCard?.objective ?? null,
                criteria:
                  campaign.directorConfig.projects.find(
                    (entry) => entry.workspaceKey === project.workspaceKey,
                  )?.acceptanceCriteria ?? "",
                requirements: directorReviewRequirementsWithMission(campaign, project, saipenMission),
                priorFindings: project.findings
                  .filter((entry) => !entry.resolved)
                  .map(({ id, ticket }) => ({ id, ticket })),
                at: intent.startedAt,
              }),
            ).catch(() => undefined)
          : null;
        if (dispatched) {
          if (dispatched.reviewId !== intent.reviewId)
            return `${project.projectName}: Direct Review admission returned a conflicting identity`;
          intent.jobId = dispatched.jobId;
          sup.dispatchedActionId = `direct-review:${dispatched.jobId}`;
          this.setProjectLifecycle(
            project,
            sup.action === "REQUEST_FOCUSED_VERIFICATION"
              ? "FOCUSED_REVIEW"
              : "DIRECT_REVIEW",
            `The Director's read-only ${sup.action} is reviewing source ${sup.sourceIdentity}`,
            at,
            { nextAction: `Await the direct review report (${dispatched.reviewId})` },
          );
          this.commit(campaign, at);
          // T32: start it now, after the commit the queue's admission reads. Left
          // to the next tick, every source change in between withdraws the review.
          await this.startOwnQueuedJob(dispatched.jobId);
          return `${project.projectName}: Director dispatched ${sup.action} via DIRECT REVIEW (${dispatched.reviewId})`;
        }
        if (dispatched === undefined) {
          // Admission outcome is unknown (dispatch threw/timed out). The
          // intent stays durable so settleDirectorDirectReview can find a
          // job the queue may have actually admitted; only a bounded grace
          // applies (stall 4 clears a jobless intent once it is provably
          // dead). Return this tick's truth without consuming the decision.
          return `${project.projectName}: Direct Review admission is uncertain; reconciling its durable intent`;
        }
        if (intent.slotLeaseId) this.deps.store.releaseAuditSlot({ leaseId: intent.slotLeaseId });
        if (campaign.directorBudget)
          releaseDirectorReservation(campaign.directorBudget, intent.reviewId, at);
        project.directorDirectReview = null;
        // Refused admission (null): nothing was dispatched, so do not stamp
        // the decision consumed -- clear it and fall through to the plain
        // A3 dispatch in this same tick. The next tick re-consults if A3
        // also cannot dispatch.
        sup.dispatchedActionId = `audit-after-direct-review-refused:${sup.decisionId}`;
        this.setProjectLifecycle(
          project,
          "INSPECTING_SOURCE",
          `Direct Review admission was refused; running the plain A3 audit for ${sup.action} instead`,
          at,
          { nextAction: "Dispatch the plain A3 audit for the current source" },
        );
        this.commit(campaign, at);
        }
      } else if (sup.action === "REQUEST_FULL_A3") {
        if (sup.directive) project.strategyDirective = sup.directive;
        sup.dispatchedActionId = `audit:${sup.decisionId}`;
      }
    }
    const decision = decideDirectorDispatch(
      this.deps.store,
      campaign,
      project,
      at,
      undefined,
      this.adaptiveCapacityFor(campaign),
    );
    if ("action" in decision) {
      noteDirectorDispatchGate(project, decision.action, at);
      return decision.action;
    }
    return this.openIteration(campaign, project, at, decision.leaseId);
  }

  private async advance(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    at: string,
  ): Promise<{ action: string | null; dispatchNext: boolean; directorClean?: boolean }> {
    if (project.campaignId === null) {
      return {
        action: await this.tryOpenDirectorOrA3Iteration(campaign, project, at),
        dispatchNext: false,
      };
    }
    return this.observeIteration(campaign, project, decisions, at);
  }

  /**
   * SAIHANDOFF-14 §4 (T-686): settle an in-flight DIRECT REVIEW. Returns the
   * tick's action while one is open (waiting, or its terminal disposition) and
   * null when no review is in flight. The review's report is judged by the SAME
   * artifact gate as the CORE wave (identity, terminal line, done marker,
   * finding fields), its tickets enter the ledger under the `direct` wave id,
   * and unresolved findings are delivered to the bound executor through the ONE
   * canonical delivery path -- no competing subsystem.
   */
  private async settleDirectorDirectReview(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
  ): Promise<string | null> {
    const review = project.directorDirectReview;
    if (!review) return null;
    if (!review.jobId) {
      const record = await this.deps.audit
        .readDirectReviewRecord?.(review.reviewId)
        .catch(() => null);
      if (
        record?.reviewId === review.reviewId &&
        record.autopilotId === campaign.autopilotId &&
        record.jobId
      ) {
        review.jobId = record.jobId;
      } else if (
        // Stall 4: an intent with no job and no readable record used to
        // return null forever -- tryOpen... then parked every tick at
        // "outstanding Direct Review admission must settle". Clear a
        // PROVABLY dead intent (record definitively absent after a bounded
        // grace since dispatch; a just-dispatched admission may still be
        // starting) so this tick can re-dispatch or fall through to A3.
        // Mirror finish(): release slot, settle the reservation, record the
        // outcome, commit -- then clear the consumed decision's stamp so
        // the decision can be re-dispatched (or A3'd) below.
        record === null &&
        this.deps.audit.readDirectReviewRecord &&
        Date.parse(at) - Date.parse(review.startedAt) > 30_000
      ) {
        if (review.slotLeaseId)
          this.deps.store.releaseAuditSlot({ leaseId: review.slotLeaseId });
        if (campaign.directorBudget)
          settleDirectorSingleReservation(campaign.directorBudget, review.reviewId, 0, at, true);
        project.directorDirectReview = null;
        project.lastDirectReviewOutcome = {
          reviewId: review.reviewId,
          detail:
            "the DIRECT REVIEW intent never admitted a job (no durable record after the dispatch grace); cleared so the tick can re-dispatch",
        };
        const consumed = project.lastSupervisoryDecision;
        if (consumed?.dispatchedActionId?.startsWith("direct-review:"))
          consumed.dispatchedActionId = `audit-after-direct-review-dead-intent:${consumed.decisionId}`;
        campaign.updatedAt = at;
        this.commit(campaign, at);
        return null;
      } else {
        return null;
      }
    }
    let job = await this.boundedObservation(
      "direct review job read",
      this.deps.jobs.get(review.jobId),
    ).catch(() => null);
    if (job?.status === "queued") {
      // T32: the Director starts the review it queued; with the queue's own
      // autopilot off nothing else ever would, and the Director only watched.
      job = (await this.startOwnQueuedJob(review.jobId)) ?? job;
      if (job.status === "queued") {
        // The queue refuses a review of a source that has since changed, so
        // such a review can never start. Withdraw it; the Director decides
        // again on the current source instead of waiting on it forever.
        const observed = await this.observeSourceIdentity(
          "Direct Review start source identity",
          project.workspacePath,
          true,
        ).catch(() => null);
        if (observed && review.sourceIdentity && observed !== review.sourceIdentity) {
          const withdrawn = await this.boundedObservation(
            "direct review withdrawal",
            this.deps.jobs.cancel?.(review.jobId) ?? Promise.resolve(null),
          ).catch(() => null);
          if (withdrawn?.status === "cancelled") {
            project.directorDirectReview = null;
            if (review.slotLeaseId) this.deps.store.releaseAuditSlot({ leaseId: review.slotLeaseId });
            if (campaign.directorBudget)
              settleDirectorSingleReservation(campaign.directorBudget, review.reviewId, 0, at, false);
            const detail = `the source changed before the queued DIRECT REVIEW could start (reviewed ${review.sourceIdentity}, now ${observed}); withdrawn so the Director decides again on the current source`;
            project.lastDirectReviewOutcome = { reviewId: review.reviewId, detail };
            campaign.updatedAt = at;
            this.commit(campaign, at);
            return `${project.projectName}: ${detail}`;
          }
        }
        return `${project.projectName}: the DIRECT REVIEW is queued; the Director starts it as soon as the queue admits it`;
      }
    }
    if (!job || job.status === "draft" || job.status === "queued" || job.status === "running") {
      return `${project.projectName}: waiting for the DIRECT REVIEW (${review.scope.slice(0, 60)})`;
    }
    if (
      job.status === "completed" &&
      typeof job.finishedAt === "number" &&
      !this.deps.audit.readDirectReviewReport
    ) {
      return `${project.projectName}: waiting for the DIRECT REVIEW report reader`;
    }
    const finish = (reason: string): string => {
      // The outcome changes the consult input key, leaving the consumed
      // decision available for provenance without redispatching it.
      project.directorDirectReview = null;
      if (review.slotLeaseId) this.deps.store.releaseAuditSlot({ leaseId: review.slotLeaseId });
      if (campaign.directorBudget)
        settleDirectorSingleReservation(
          campaign.directorBudget,
          review.reviewId,
          job.modelCalls ?? 0,
          at,
          job.modelCalls == null,
        );
      project.lastDirectReviewOutcome = { reviewId: review.reviewId, detail: reason };
      campaign.updatedAt = at;
      this.commit(campaign, at);
      return `${project.projectName}: ${reason}`;
    };
    const report = this.deps.audit.readDirectReviewReport
      ? await this.boundedObservation(
          "direct review report read",
          this.deps.audit.readDirectReviewReport(review.reviewId),
        ).catch(() => null)
      : null;
    if (job.status !== "completed" || !report) {
      if (
        job.status === "completed" &&
        typeof job.finishedAt === "number" &&
        Date.parse(at) - job.finishedAt < 30_000
      ) {
        return `${project.projectName}: waiting for the completed DIRECT REVIEW report`;
      }
      return finish(`the DIRECT REVIEW ended without a report (job ${job.status})`);
    }
    const validation = validateZaicodeAuditArtifact(report, {
      waveId: "core",
      projectName: project.projectName,
      runId: review.reviewId,
      artifactExists: true,
    });
    if (!validation.valid) {
      return finish(
        `the DIRECT REVIEW report was refused by the artifact gate (${validation.reason}: ${validation.detail})`,
      );
    }
    const record = this.deps.audit.readDirectReviewRecord
      ? await this.boundedObservation(
          "direct review record read",
          this.deps.audit.readDirectReviewRecord(review.reviewId),
        ).catch(() => null)
      : null;
    if (!record && typeof job.finishedAt === "number" && Date.parse(at) - job.finishedAt < 30_000) {
      return `${project.projectName}: waiting for the completed DIRECT REVIEW record`;
    }
    const reviewSource = record?.sourceIdentity ?? null;
    const cycleKey = directorVerificationCycleKey(campaign, project);
    const observedSource = await this.observeSourceIdentity(
      "Direct Review settlement source identity",
      project.workspacePath,
      true,
    ).catch(() => null);
    if (
      record?.reviewId !== review.reviewId ||
      record.jobId !== review.jobId ||
      record.autopilotId !== campaign.autopilotId ||
      record.scope !== review.scope ||
      !reviewSource ||
      reviewSource === "unknown" ||
      reviewSource.startsWith("partial:") ||
      review.cycleKey !== cycleKey ||
      (review.sourceIdentity !== undefined && review.sourceIdentity !== reviewSource) ||
      observedSource !== reviewSource
    ) {
      return finish("the DIRECT REVIEW could not verify its recorded source identity");
    }
    const granted = await this.verifyGrantForRepair(campaign, project, at);
    // T-784: the review itself is read-only evidence; a missing repair grant
    // only withholds the corrective delivery below, never the verification.
    if (!job.filesRead?.length) {
      if (typeof job.finishedAt === "number" && Date.parse(at) - job.finishedAt < 30_000) {
        return `${project.projectName}: waiting for the DIRECT REVIEW source-read evidence`;
      }
      return finish("the DIRECT REVIEW has no observed source reads in its investigation run");
    }
    const { found, citesInspectedFile } = mergeDirectReviewFindings({
      project,
      reviewId: review.reviewId,
      scope: review.scope,
      report,
      reviewSource,
      parsedFindings: validation.parsedFindings ?? [],
      filesRead: job.filesRead,
    });
    if (found.length === 0) {
      const covered = new Set(
        [...report.matchAll(/^VERIFIED_REQUIREMENT\s+([1-9]\d*):[ \t]+([^\r\n]+)$/gmu)]
          .filter((match) => match[2] !== undefined && citesInspectedFile(match[2]))
          .map((match) => Number(match[1])),
      );
      const requirements = directorReviewRequirements(campaign, project);
      if (
        project.findings.some((entry) => !entry.resolved) ||
        requirements.some((_, index) => !covered.has(index + 1))
      ) {
        // T-768: this review verified nothing but also did not cover the
        // objective. One retry may be a formatting/comprehension correction;
        // two on the SAME bytes with no new evidence is an unproductive loop
        // that would otherwise spend an unlimited mission budget. Park it with
        // the exact reason instead of dispatching a third identical review.
        const sameSource = project.incompleteDirectReviewSource === reviewSource;
        project.incompleteDirectReviews = sameSource
          ? (project.incompleteDirectReviews ?? 0) + 1
          : 1;
        project.incompleteDirectReviewSource = reviewSource;
        if (project.incompleteDirectReviews >= 2) {
          project.state = "BLOCKED";
          project.stop = {
            by: "blocked",
            code: "AUDIT_INCOMPLETE",
            reason: `two consecutive DIRECT REVIEWs on ${reviewSource} were clean within their scope but left the objective uncovered (${requirements.length} requirement(s) unverified)`,
            at,
          };
          project.directorStopReason = "AUDIT_INCOMPLETE";
          campaign.directorStopReason = "AUDIT_INCOMPLETE";
          project.directorLifecycle = {
            stage: "BLOCKED",
            detail: `Two unproductive DIRECT REVIEWs on the same source; a third identical review is not dispatched.`,
            updatedAt: at,
            nextAction:
              "Provide a review scope that covers the acceptance criteria, or adjust the Director model, then resume",
            blockerCode: "AUDIT_INCOMPLETE",
          };
          zaicodeAuditAutopilotRollUp(campaign, at);
          return finish(
            "the DIRECT REVIEW is clean within its scope but does not cover the objective; parked after two unproductive reviews on the same source",
          );
        }
        return finish(
          "the DIRECT REVIEW is clean within its scope; objective coverage or finding verification is incomplete",
        );
      }
      project.incompleteDirectReviews = 0;
      project.incompleteDirectReviewSource = null;
      const clean = zaicodeAuditAutopilotRecordDirectReviewCleanPass(campaign, {
        workspaceKey: project.workspaceKey,
        runId: review.reviewId,
        sourceIdentity: reviewSource,
        scope: review.scope,
        cycleKey,
        at,
      });
      if (clean.recorded && project.consecutiveClean >= campaign.cleanIterationsRequired) {
        project.directorDirectReview = null;
        await resolveAndApplyDirectorConclusion(
          this.deps.store,
          this.deps.readVerificationEvidence,
          campaign,
          project,
          at,
          {
            resolve: this.deps.resolveVerificationTrust,
            receiptsRoot: join(this.deps.store.root(), campaign.autopilotId, "receipts"),
            observedSource: await this.observeSourceIdentity(
              "Direct Review conclusion source identity",
              project.workspacePath,
              true,
            ).catch(() => null),
            certifyRunningProject: true,
          },
        );
      }
      return finish("the DIRECT REVIEW verified no defects in its scope");
    }
    // Defects were found: whatever the streak was, the tree did not stay clean.
    project.consecutiveClean = 0;
    project.incompleteDirectReviews = 0;
    project.incompleteDirectReviewSource = null;
    // SAIHANDOFF XXIX §4: DIRECTOR ON must bootstrap a project with an empty
    // conversation. Requiring an already-bound executor here made the first
    // verified defect undeliverable forever: the decision was consumed, the
    // review settled, and the next tick re-reviewed the same unchanged source.
    // The canonical delivery path below resolves the executor and CREATES one
    // through the authorized Host route on CREATE_ELIGIBLE; only genuinely
    // unresolvable cases end as a non-deliverable finding.
    const failures = countDirectorSourceStrike(project, reviewSource);
    if (failures > DIRECTOR_SAME_SOURCE_LIMIT) {
      const reason = parkDirectorNoProgress(campaign, project, reviewSource, failures - 1, at);
      return finish(`the DIRECT REVIEW found ${found.length} defect(s); ${reason}; parked`);
    }
    const auditCampaignId = `direct-review:${review.reviewId}`;
    const modelIdentity = job.modelIdentity ?? record.modelId ?? "unknown";
    const artifact = saveDirectReviewHandoff({
      storeRoot: this.deps.store.root(),
      campaign,
      project,
      reviewId: review.reviewId,
      scope: review.scope,
      auditCampaignId,
      modelIdentity,
      report,
      reviewSource,
      observedSource,
      at,
    });
    project.latestHandoffId = artifact.handoffId;
    const retry = { reviewId: review.reviewId, handoffId: artifact.handoffId, reviewSource, attempts: failures, at };
    if (!granted.covered) {
      // The handoff is ready and only the permission is missing: it is sent
      // when that stands again, without paying for a second review.
      project.pendingFeedbackRetry = directReviewRetry({
        ...retry,
        state: "AUTHORITY_BLOCKED",
        reason: granted.reason,
        nextRetryAt: null,
        disabled: false,
      });
      waitForDirectorAuthority(campaign, project, granted.reason, at);
      return finish(`the DIRECT REVIEW found ${found.length} defect(s); ${granted.reason}`);
    }
    // What keeps the corrective handoff out of the executor session, if anything.
    let refusal: { state: ZaicodeDirectorHandoffDeliveryState; reason: string; retryable: boolean } = {
      state: "NO_SESSION",
      reason: "host has no Director session channel",
      retryable: false,
    };
    if (this.deps.postDirectorSessionMessage) {
      const delivered = await this.deliverDirectorSessionFindingLocked({
        campaign,
        autopilotId: campaign.autopilotId,
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath,
        sessionId: project.lastExecutorSessionId ?? undefined,
        auditCampaignId,
        auditRunId: review.reviewId,
        modelIdentity,
        handoff: artifact,
        auditedSourceIdentity: reviewSource,
        at,
        finding: directReviewSessionFinding(project, review.reviewId, review.scope),
      });
      if (delivered.deliveryState === "QUEUED" || delivered.deliveryState === "ADMITTED") {
        return finish(
          `the DIRECT REVIEW found ${found.length} defect(s) and delivered the corrective handoff to the executor (${delivered.sessionId ?? "resolved"})`,
        );
      }
      refusal = {
        state: delivered.deliveryState,
        reason: delivered.reason,
        retryable: delivered.retryable,
      };
    }
    // Round 2: mirror the corrective-work downgrade path -- a not-deliverable
    // handoff is recorded durably in pendingFeedbackRetry, keyed by this
    // review, with backoff honouring `retryable`, and counted as a strike on
    // this source. Three on the same source park BLOCKED instead of paying for
    // the identical review every tick. retryPendingDirectorFeedback re-delivers
    // it on that schedule, and tryOpen withholds the next consult until then.
    project.pendingFeedbackRetry = directReviewRetry({
      ...retry,
      state: refusal.state,
      reason: refusal.reason,
      nextRetryAt: refusal.retryable
        ? new Date(Date.parse(at) + directorFeedbackRetryDelayMs(failures)).toISOString()
        : null,
      disabled: !refusal.retryable,
    });
    if (failures >= DIRECTOR_SAME_SOURCE_LIMIT) {
      parkDirectorUndeliverable(
        campaign,
        project,
        `three consecutive DIRECT REVIEWs on ${reviewSource} found defects whose corrective handoff was not deliverable (${refusal.reason})`,
        at,
      );
      return finish(
        `the DIRECT REVIEW found ${found.length} defect(s); the corrective handoff was not deliverable (${refusal.reason}); parked after three consecutive not-deliverable outcomes on the same source`,
      );
    }
    return finish(
      `the DIRECT REVIEW found ${found.length} defect(s); the corrective handoff was not deliverable yet (${refusal.reason}); bounded feedback retry scheduled (attempt ${failures} of ${DIRECTOR_SAME_SOURCE_LIMIT})`,
    );
  }

  /**
   * T43: the executor session took the corrective handoff and then went idle
   * without ever ending that turn (its Host died, the turn was dropped). The
   * wait is over: the next review decides on the current source, and the strike
   * already counted for this one bounds a session that never answers.
   */
  private settleSilentDirectHandoff(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    handoffId: string,
    executorActive: boolean | null,
    at: string,
  ): string | null {
    const root = this.deps.store.root();
    const handoff = loadDirectorHandoffArtifact(root, campaign.autopilotId, handoffId);
    const seenActiveAt = directorExecutorSeenActiveAt(project, handoff?.targetSessionId);
    if (!handoff || !directorExecutorWentSilent(handoff, executorActive, at, seenActiveAt)) return null;
    const reason = `the executor session ${handoff.targetSessionId} went idle without answering ${handoffId}`;
    updateDirectorHandoffArtifact(root, campaign.autopilotId, handoffId, {
      deliveryState: "REFUSED_TERMINAL",
      deliveryReason: reason,
      updatedAt: at,
    });
    return `${project.projectName}: ${reason}; the Director reviews the current source again`;
  }

  /**
   * Round 2: count one audit-generation failure. Backoff reuses
   * `directorFeedbackRetryDelayMs`; five consecutive failures on the same
   * source park BLOCKED. Caller releases the slot before calling.
   */
  private noteGenerationFailure(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    sourceIdentity: string,
    at: string,
    detail: string,
  ): string {
    const sameSource = project.generationFailureSource === sourceIdentity;
    project.generationFailures = sameSource ? (project.generationFailures ?? 0) + 1 : 1;
    project.generationFailureSource = sourceIdentity;
    const failures = project.generationFailures;
    project.generationNextEligibleAt =
      failures >= 5
        ? null
        : new Date(Date.parse(at) + directorFeedbackRetryDelayMs(failures)).toISOString();
    if (failures >= 5) {
      project.state = "BLOCKED";
      project.stop = {
        by: "blocked",
        code: "DIRECTOR_MISSION_BLOCKED",
        reason: `audit generation failed 5 consecutive times on ${sourceIdentity} (${detail})`,
        at,
      };
      project.directorStopReason = "DIRECTOR_MISSION_BLOCKED";
      this.setProjectLifecycle(project, "BLOCKED", project.stop.reason, at, {
        nextAction: "Repair the audit generation lane for this source, then resume",
        blockerCode: "DIRECTOR_MISSION_BLOCKED",
      });
      zaicodeAuditAutopilotRollUp(campaign, at);
      return `${project.projectName}: audit generation failed 5 consecutive times on the same source (${detail}); parked BLOCKED`;
    }
    this.setProjectLifecycle(
      project,
      "INSPECTING_SOURCE",
      `Audit generation failed (${detail}); retry at ${project.generationNextEligibleAt} (attempt ${failures} of 5)`,
      at,
      { nextAction: `Retry audit generation at ${project.generationNextEligibleAt}` },
    );
    return `${project.projectName}: the audit campaign could not be created (${detail}); attempt ${failures} of 5, retry at ${project.generationNextEligibleAt}`;
  }

  private async openIteration(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
    slotLeaseId: string | null = null,
  ): Promise<string> {
    const releaseSlot = () => {
      if (slotLeaseId) this.deps.store.releaseAuditSlot({ leaseId: slotLeaseId });
    };
    const sourceIdentity = await this.deps.audit.sourceIdentityOf(
      project.workspacePath,
      undefined,
      { fresh: true },
    );
    const reauditCtx = campaign.directorConfig?.enabled
      ? await assembleDirectorReauditContext(
          this.deps,
          campaign,
          project,
          sourceIdentity,
          at,
        ).catch(() => null)
      : null;
    const directorInput = buildDirectorAuditGenerationInput(
      campaign,
      project,
      sourceIdentity,
      at,
      reauditCtx ? formatReauditEvidenceLines(reauditCtx) : [],
    );
    // Round 2: generation runs under boundedObservation like every other
    // external read (a hung generate owned the campaign lock forever), and
    // a null/throwing generation is a counted, backed-off failure instead
    // of an every-tick retry. Five consecutive failures on the same source
    // park BLOCKED. The `audit.work` throw path below keeps its existing
    // re-launch semantics: inventing a clean re-launch lane here would
    // race the campaign the work call may have admitted, so it is noted,
    // not built.
    let generated: Awaited<ReturnType<typeof this.deps.audit.generate>>;
    try {
      generated = await this.boundedObservation(
        "audit generation",
        this.deps.audit.generate(
          {
            workspaceKey: project.workspaceKey,
            workspacePath: project.workspacePath,
            projectName: project.projectName,
          },
          {
            ...directorInput,
            // T-686 §9: the escalation belongs to the iteration this opens, so it
            // travels with the audit campaign and every one of its waves.
            ...(project.strategyDirective ? { strategyDirective: project.strategyDirective } : {}),
          },
        ),
      );
    } catch (error) {
      releaseSlot();
      return this.noteGenerationFailure(campaign, project, sourceIdentity, at, errorText(error));
    }
    if (!generated) {
      releaseSlot();
      return this.noteGenerationFailure(campaign, project, sourceIdentity, at, "audit generation returned null");
    }
    project.generationFailures = 0;
    project.generationFailureSource = null;
    project.generationNextEligibleAt = null;
    if (reauditCtx?.previousHandoff) {
      updateDirectorHandoffArtifact(
        this.deps.store.root(),
        campaign.autopilotId,
        reauditCtx.previousHandoff.handoffId,
        {
          reauditCampaignId: generated.campaignId,
          lifecycleStage: "REAUDIT_STARTED",
          updatedAt: at,
        },
      );
    }
    if (generated.postAuditPolicy === "FIX_WITH_SAIPEN") {
      releaseSlot();
      return `${project.projectName}: refusing an audit wired to self-repair`;
    }

    const reservationKey = `${generated.campaignId}:quick3`;
    const reserved = reserveDirectorCallsOrStop(
      campaign,
      project,
      {
        reservationKey,
        auditCampaignId: generated.campaignId,
        calls: ZAICODE_DIRECTOR_QUICK3_WAVE_CALLS,
        isNewIteration: true,
        at,
      },
      (c, ts) => this.commit(c, ts),
    );
    if (!reserved.ok) {
      releaseSlot();
      return reserved.stopAction;
    }
    const admitted = zaicodeAuditAutopilotAdmitIteration(campaign, {
      workspaceKey: project.workspaceKey,
      campaignId: generated.campaignId,
      runId: generated.runId ?? generated.campaignId,
      sourceIdentity: generated.sourceIdentity ?? sourceIdentity,
      at,
    });
    if (!admitted.admitted) {
      if (campaign.directorBudget)
        releaseDirectorReservation(campaign.directorBudget, reservationKey, at);
      releaseSlot();
      return `${project.projectName}: iteration not admitted (${admitted.reason})`;
    }
    if (slotLeaseId) {
      const bound = this.deps.store.bindAuditSlot(slotLeaseId, generated.campaignId);
      if (!bound) {
        // The reservation was reclaimed while the audit was being created. Do
        // not start an audit on a slot this campaign no longer owns.
        if (campaign.directorBudget)
          releaseDirectorReservation(campaign.directorBudget, reservationKey, at);
        return `${project.projectName}: audit slot was lost during admission`;
      }
    }
    if (campaign.directorConfig?.enabled) {
      this.setProjectLifecycle(
        project,
        "AUDITING",
        `Audit iteration ${admitted.iteration} is running on source ${generated.sourceIdentity ?? sourceIdentity}`,
        at,
        { nextAction: "Await wave completion and objective findings" },
      );
    }
    try {
      await this.deps.audit.work(generated.campaignId);
    } catch (error) {
      let after: ZaicodeAuditCampaign | null = null;
      let observed = false;
      try {
        after = await this.boundedObservation(
          "audit campaign read",
          this.deps.audit.getCampaign(generated.campaignId),
        );
        observed = true;
      } catch {
        // The dispatch may have landed. Releasing the reservation on an unread
        // state would let another iteration claim the same slot; keep it.
      }
      if (observed && campaign.directorBudget && (!after || after.status === "planned")) {
        releaseDirectorReservation(campaign.directorBudget, reservationKey, at);
      }
      if (observed && (!after || after.status === "planned")) releaseSlot();
      throw error;
    }
    return `${project.projectName}: iteration ${admitted.iteration} opened (${generated.campaignId})`;
  }

  private async observeIteration(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    at: string,
  ): Promise<{ action: string | null; dispatchNext: boolean; directorClean?: boolean }> {
    if (this.auditRetryInFlight.has(project.campaignId!))
      return { action: null, dispatchNext: false };
    let audit: ZaicodeAuditCampaign | null;
    try {
      audit = await this.boundedObservation(
        "audit campaign read",
        this.deps.audit.getCampaign(project.campaignId!),
      );
    } catch (error) {
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: "OBSERVATION_DEFERRED",
        reason: `audit campaign read did not answer (${errorText(error)}); the iteration is unchanged`,
      });
      return { action: null, dispatchNext: false };
    }
    if (!audit) {
      return autopilotRecordResult(
        campaign,
        project,
        autopilotFailedObservation(
          project,
          "the audit campaign this iteration was running no longer exists",
          at,
        ),
        decisions,
        `${project.projectName}: audit record lost`,
      );
    }

    const evidence = await readAuditAutopilotEvidence(audit, {
      readReport: (campaignId, waveId) =>
        this.boundedObservation(
          "audit report read",
          this.deps.audit.readReport(campaignId, waveId),
        ),
      ...(this.deps.audit.readCombined
        ? { readCombined: (campaignId: string) => this.deps.audit.readCombined!(campaignId) }
        : {}),
      ...(this.deps.audit.getArtifactPaths
        ? {
            getArtifactPaths: (campaignId: string) => this.deps.audit.getArtifactPaths!(campaignId),
          }
        : {}),
    });
    if (evidence.kind === "waiting") {
      // T32: a wave this autopilot queued starts now, not when the queue's
      // own autopilot happens to be on.
      for (const wave of audit.waves) {
        if (wave.status !== "running" || !wave.jobId) continue;
        const job = await this.boundedObservation("audit wave job read", this.deps.jobs.get(wave.jobId)).catch(
          () => null,
        );
        if (job?.status === "queued") await this.startOwnQueuedJob(wave.jobId);
      }
      return { action: null, dispatchNext: false };
    }
    // The audit is over in every remaining branch: release its global slot before
    // repair/review work, which is not an audit dispatch and must not hold one.
    this.deps.store.releaseAuditSlot({ auditCampaignId: project.campaignId! });
    if (evidence.kind === "blocked") {
      // The one block that is not an outcome: the inspector finished but its
      // report never landed, so nothing was judged and nothing was rejected.
      // Re-running the SAME wave (same indices, same campaign, same frozen
      // source identity) repeats only the finalization step; the campaign's
      // earlier validated artifacts stay binding, and the attempt counter on the
      // campaign is the budget -- never a counter invented here.
      const retry =
        evidence.correctable ??
        (evidence.recoverable
          ? {
              ...evidence.recoverable,
              reason: "did not write a report",
            }
          : null);
      if (retry && retry.attempt < ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT) {
        return {
          action: this.redispatchAuditWave(campaign, project, audit, retry, at),
          dispatchNext: false,
        };
      }
      // A wave that spent its whole dispatch budget without landing a report is
      // a typed failure that names what was tried, not a generic block.
      const exhausted =
        evidence.recoverable && retry
          ? `wave ${evidence.recoverable.waveId} completed ${evidence.recoverable.attempt} dispatch(es) without writing its report (limit ${ZAICODE_AUDIT_WAVE_ATTEMPT_LIMIT})`
          : evidence.reason;
      if (campaign.directorBudget)
        settleDirectorAuditReservation(campaign.directorBudget, audit, at);
      return autopilotRecordResult(
        campaign,
        project,
        autopilotFailedObservation(project, exhausted, at),
        decisions,
        `${project.projectName}: audit blocked (${exhausted})`,
      );
    }
    if (campaign.directorBudget) settleDirectorAuditReservation(campaign.directorBudget, audit, at);
    const remediationStarted =
      Boolean(audit.fixJobId) ||
      audit.delivery?.state === "delivered" ||
      project.executorWait !== null;
    if (!remediationStarted) {
      const currentSourceIdentity = await this.deps.audit.sourceIdentityOf(
        project.workspacePath,
        undefined,
        { fresh: true },
      );
      if (currentSourceIdentity !== project.sourceIdentity) {
        const drifted = autopilotCompletedObservation(project, evidence, at);
        drifted.sourceIdentity = currentSourceIdentity;
        return autopilotRecordResult(
          campaign,
          project,
          drifted,
          decisions,
          `${project.projectName}: audit verdict withheld because source identity changed during the audit`,
        );
      }
    }
    if (evidence.findings.length === 0) {
      if (campaign.directorConfig?.enabled && project.latestHandoffId) {
        const priorHandoff = loadDirectorHandoffArtifact(
          this.deps.store.root(),
          campaign.autopilotId,
          project.latestHandoffId,
        );
        if (priorHandoff && priorHandoff.reauditCampaignId === audit.campaignId) {
          const outcome = `NO_REMAINING_OBJECTIVE_DEFECT (${audit.runId ?? audit.campaignId} clean)`;
          project.lastReauditSummary = outcome;
          updateDirectorHandoffArtifact(
            this.deps.store.root(),
            campaign.autopilotId,
            priorHandoff.handoffId,
            {
              reauditOutcome: outcome,
              lifecycleStage: "REAUDIT_COMPLETED",
              updatedAt: at,
            },
          );
        }
      }
      // The transition closes this iteration first; the conclusion is recorded
      // by the caller after that write so both clean passes are on the record.
      return {
        ...autopilotRecordResult(
          campaign,
          project,
          autopilotCompletedObservation(project, evidence, at),
          decisions,
          `${project.projectName}: audit produced no findings`,
        ),
        ...(campaign.directorConfig?.enabled ? { directorClean: true } : {}),
      };
    }
    return this.repair(campaign, project, evidence, decisions, at);
  }

  /**
   * Ask SAIPEN for this project's authority at the moment repair is decided.
   *
   * The recorded grant is a snapshot of an earlier answer, and an operator can
   * revoke authority at any time. Dispatching an edit on a stale record would
   * let withdrawn authority keep changing source, so the check that actually
   * decides the dispatch is made against the engine NOW. This reads SAIPEN and
   * takes no grant argument, so it can only confirm or withdraw what the
   * operator already granted -- never widen it.
   *
   * An answer that cannot be obtained withdraws as well: unverifiable authority
   * is not permission.
   *
   * This runs once per repair decision, not on every tick: the cost is one
   * launcher call (bounded by SAIPEN_STATUS_TIMEOUT_MS) inside the campaign
   * lock, and a wave that produced no findings never reaches it.
   */
  private verifyGrantForRepair(campaign: ZaicodeAuditAutopilotCampaign, project: ZaicodeAuditAutopilotProject, at: string) {
    return verifySaipenGrantForRepair({ readGrant: (ws, mission) => this.deps.readGrant(ws, mission), recordGrantAnswer: (c, k, a, t) => this.recordGrantAnswer(c, k, a, t), campaign, project, at });
  }

  /**
   * T-611 / SAIHANDOFF-25 Wave 2 & 3: build and persist one complete
   * SAIHANDOFF-grade artifact from verified Quick3 evidence (preserving real
   * severities, affected files, evidence, reproduction/investigation, previous
   * executor report, original goal, and exact artifact paths), detect source
   * drift without relabeling stale audits, and deliver via the canonical Host
   * session path with typed outcomes and durable retry on temporary failure.
   */
  private async deliverDirectorRepairFeedback(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    evidence: Audited,
    audit: import("@zcode/shared").ZaicodeAuditCampaign | null,
    at: string,
  ): Promise<{
    code: ZaicodeAuditAutopilotCode;
    reason: string;
    deliveryState: ZaicodeDirectorHandoffDeliveryState;
    retryable: boolean;
    handoffId: string;
    handoffSha256: string;
  }> {
    const auditedSourceIdentity =
      project.sourceIdentity ?? audit?.sourceIdentity ?? evidence.auditedSourceIdentity;
    const observedSourceIdentity = await this.deps.audit.sourceIdentityOf(
      project.workspacePath,
      undefined,
      { fresh: true },
    );
    const sourceDriftDetected =
      Boolean(auditedSourceIdentity && auditedSourceIdentity !== "unknown") &&
      observedSourceIdentity !== auditedSourceIdentity;

    const workKeys = [
      ...new Set(
        evidence.findings
          .map((finding) => /^([A-Z]+-\d+)/.exec(finding.ticket)?.[1])
          .filter((key): key is string => Boolean(key)),
      ),
    ];
    const relatedWorkId = workKeys[0] ?? null;
    const projectConfig = campaign.directorConfig?.projects.find(
      (entry) => entry.workspaceKey === project.workspaceKey,
    );
    const acceptanceCriteria = (projectConfig?.acceptanceCriteria ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const storeRoot = this.deps.store.root();
    const previousHandoff = project.latestHandoffId
      ? loadDirectorHandoffArtifact(storeRoot, campaign.autopilotId, project.latestHandoffId)
      : null;
    if (previousHandoff && previousHandoff.reauditCampaignId === project.campaignId) {
      const outcome = `${evidence.findings.length} open finding(s) remain on ${audit?.runId ?? project.runId ?? project.campaignId}`;
      project.lastReauditSummary = outcome;
      updateDirectorHandoffArtifact(storeRoot, campaign.autopilotId, previousHandoff.handoffId, {
        reauditOutcome: outcome,
        lifecycleStage: "REAUDIT_COMPLETED",
        updatedAt: at,
      });
    }

    const seqNum = nextDirectorHandoffSequence(storeRoot, campaign.autopilotId);
    const modelIdentity =
      audit?.effectiveModelIdentity ??
      audit?.modelIdentity ??
      campaign.directorConfig?.modelId ??
      "unknown";
    const sourceDiffSummary = await readGitDiffStatSafe(
      project.workspacePath,
      previousHandoff?.sourceIdentity ?? null,
      auditedSourceIdentity,
    );
    const built = buildDirectorSaihandoffArtifact(storeRoot, {
      campaign,
      project,
      evidence,
      auditCampaignId: project.campaignId!,
      auditRunId: project.runId!,
      auditedSourceIdentity,
      observedDeliverySourceIdentity: observedSourceIdentity,
      sourceDriftDetected,
      modelIdentity,
      policyVersion:
        audit?.directorPrompt?.binding.version ??
        campaign.directorConfig?.policy.version ??
        "2.0.0",
      policyFingerprint: audit?.directorPrompt?.binding.fingerprint ?? null,
      // T-620 (§8): an acceptance criterion is NOT the operator's goal, and a
      // fabricated generation is worse than an honest unknown. The goal comes
      // from the recorded project goal or the previous artifact; the generation
      // is the SAIPEN goal ingress the grant was actually issued for.
      originalGoal: project.currentGoalSummary ?? previousHandoff?.originalGoal ?? null,
      goalGeneration:
        campaign.grants?.[project.workspaceKey]?.goalIngress ??
        previousHandoff?.goalGeneration ??
        null,
      previousHandoff,
      previousExecutorReplyRef:
        project.lastExecutorReplyId ?? previousHandoff?.executorResponseId ?? null,
      previousExecutorReplySummary:
        project.lastExecutorReplySummary ?? previousHandoff?.executorResponseSummary ?? null,
      sourceDiffSummary,
      verificationReceipt: project.verificationReceipt ?? null,
      saipenLayerRel: audit?.delivery?.rel ?? null,
      acceptanceCriteria,
      linkedWorkIds: workKeys,
      sequenceNumber: seqNum,
      at,
    });
    const persisted = saveDirectorHandoffArtifact(storeRoot, built);
    project.latestHandoffId = persisted.handoffId;

    appendBoundedDirectorEvent(this.deps.store, campaign, {
      id: `handoff:${persisted.handoffId}`,
      at,
      kind: "REMEDIATION_COMPLETED",
      key: `handoff-persisted|${campaign.autopilotId}|${project.workspaceKey}|${persisted.handoffId}`,
      project: project.projectName,
      workspaceKey: project.workspaceKey,
      state: "READY_FOR_REVIEW",
      stage: null,
      sourceHead: auditedSourceIdentity,
      modelIdentity,
      policyFingerprint: persisted.policyFingerprint,
      ...(relatedWorkId ? { ticketId: relatedWorkId } : {}),
      evidence: [
        `handoffPersisted ${persisted.handoffId}`,
        `handoffId ${persisted.handoffId}`,
        `handoffDigest ${persisted.contentSha256}`,
        ...(persisted.artifactPath ? [`handoffPath ${persisted.artifactPath}`] : []),
        `auditCampaign ${project.campaignId!}`,
        `auditRun ${project.runId!}`,
        `findings ${persisted.findings.map((f) => `[${f.severity}] ${f.ticket}`).join("; ")}`,
      ],
    });

    if (sourceDriftDetected) {
      const driftReason = `source drifted between audit (${auditedSourceIdentity}) and delivery (${observedSourceIdentity}); stale handoff ${persisted.handoffId} withheld for revalidation`;
      updateDirectorHandoffArtifact(storeRoot, campaign.autopilotId, persisted.handoffId, {
        deliveryState: "SOURCE_DRIFT",
        deliveryReason: driftReason,
        updatedAt: at,
      });
      appendBoundedDirectorEvent(this.deps.store, campaign, {
        id: `drift:${persisted.handoffId}`,
        at,
        kind: "REMEDIATION_COMPLETED",
        key: `handoff-drift|${campaign.autopilotId}|${project.workspaceKey}|${persisted.handoffId}`,
        project: project.projectName,
        workspaceKey: project.workspaceKey,
        state: "BLOCKED",
        stage: null,
        sourceHead: auditedSourceIdentity,
        modelIdentity,
        policyFingerprint: persisted.policyFingerprint,
        evidence: [
          `delivery refused: ${driftReason}`,
          "deliveryState SOURCE_DRIFT",
          `handoffId ${persisted.handoffId}`,
        ],
      });
      return {
        code: "DIRECTOR_FEEDBACK_SOURCE_DRIFT",
        reason: driftReason,
        deliveryState: "SOURCE_DRIFT",
        retryable: false,
        handoffId: persisted.handoffId,
        handoffSha256: persisted.contentSha256,
      };
    }

    const sessionFindings = persisted.findings.map((finding) => ({
      severity: finding.severity,
      title: finding.ticket,
      evidence: finding.evidence,
      affectedFiles: finding.affectedFiles,
      reproduction: finding.reproduction,
    }));
    const requiredFixes = persisted.findings.flatMap((f) => f.requiredFixes);
    const acceptanceTests = [
      ...new Set([...persisted.findings.flatMap((f) => f.acceptanceTests), ...acceptanceCriteria]),
    ];

    // The caller already holds this campaign's lock via step(); calling the
    // public locked entry here would deadlock on the same lock.
    const result = await this.deliverDirectorSessionFindingLocked({
      campaign,
      autopilotId: campaign.autopilotId,
      workspaceKey: project.workspaceKey,
      workspacePath: project.workspacePath,
      relatedWorkId,
      auditCampaignId: project.campaignId!,
      auditRunId: project.runId!,
      modelIdentity,
      handoff: persisted,
      auditedSourceIdentity,
      at,
      // T-612 / §8: deliver into the session the campaign bound through
      // admission instead of demanding a Work/agent association that plain
      // operator-driven executor sessions never have.
      sessionId: project.lastExecutorSessionId ?? undefined,
      finding: {
        goalIdentity: persisted.originalGoal ?? relatedWorkId ?? project.runId ?? "unknown",
        checkedSummary: `${persisted.findings.length} verified finding(s) in SAIHANDOFF #${persisted.sequenceNumber} at ${auditedSourceIdentity}`,
        findings: sessionFindings,
        requiredFixes:
          requiredFixes.length > 0
            ? requiredFixes
            : evidence.findings.map((f) => `Resolve ${f.ticket}`),
        acceptanceTests:
          acceptanceTests.length > 0
            ? acceptanceTests
            : ["Run RED/GREEN regressions and re-run A3 Quick3 audit with zero open defects"],
        linkedWork: relatedWorkId,
        fullReportRef:
          persisted.artifactPath ?? persisted.combinedArtifactPath ?? evidence.combinedSha256,
      },
    });

    if (result.retryable) {
      const deliveryKey = `director-delivery:${project.runId!}|${project.workspaceKey}|${auditedSourceIdentity}`;
      const attempts =
        (project.pendingFeedbackRetry?.handoffId === persisted.handoffId
          ? project.pendingFeedbackRetry.attempts
          : 0) + 1;
      project.pendingFeedbackRetry = {
        handoffId: persisted.handoffId,
        deliveryKey,
        auditCampaignId: project.campaignId!,
        auditRunId: project.runId!,
        auditedSourceIdentity,
        attempts,
        lastError: result.reason,
        lastState: result.deliveryState,
        lastAttemptAt: at,
        // T-620 (§9): bounded backoff. A retryable refusal is not an invitation
        // to re-mutate the executor on every Host heartbeat.
        nextRetryAt: new Date(
          Date.parse(at) + directorFeedbackRetryDelayMs(attempts),
        ).toISOString(),
        disabled: false,
      };
      appendBoundedDirectorEvent(this.deps.store, campaign, {
        id: `retry-sched:${persisted.handoffId}:${project.pendingFeedbackRetry.attempts}`,
        at,
        kind: "REMEDIATION_COMPLETED",
        key: `feedback-retry|${campaign.autopilotId}|${persisted.handoffId}|${project.pendingFeedbackRetry.attempts}`,
        project: project.projectName,
        workspaceKey: project.workspaceKey,
        state: "WAITING_FOR_EXECUTOR",
        stage: null,
        sourceHead: auditedSourceIdentity,
        modelIdentity,
        policyFingerprint: persisted.policyFingerprint,
        evidence: [
          `feedbackRetry scheduled for ${persisted.handoffId} (attempt ${project.pendingFeedbackRetry.attempts}): ${result.reason}`,
          `handoffId ${persisted.handoffId}`,
        ],
      });
    } else if (result.deliveryState === "QUEUED" || result.deliveryState === "ADMITTED") {
      project.pendingFeedbackRetry = null;
    }

    return {
      code: result.decisionCode,
      reason: result.messageId
        ? `Director SAIHANDOFF ${persisted.handoffId} (${result.messageId}): ${result.reason}`
        : `Director SAIHANDOFF ${persisted.handoffId} not sent: ${result.reason}`,
      deliveryState: result.deliveryState,
      retryable: result.retryable,
      handoffId: persisted.handoffId,
      handoffSha256: persisted.contentSha256,
    };
  }

  /**
   * SAIHANDOFF-25 §8: durably retry a temporarily refused SAIHANDOFF bound to
   * the exact same logical handoff identity, reconciling against CommandInbox
   * and guarding against source drift or explicit Stop.
   */
  private async retryPendingDirectorFeedback(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    actions: string[],
    at: string,
  ): Promise<void> {
    const pending = project.pendingFeedbackRetry;
    if (!pending || pending.disabled || project.stop || campaign.state === "STOPPED") return;
    // Cooldown gate: the delivery is retried on its own bounded schedule, not on
    // the Host heartbeat rate.
    if (pending.nextRetryAt) {
      const dueAt = Date.parse(pending.nextRetryAt);
      const nowMs = Date.parse(at);
      if (Number.isFinite(dueAt) && Number.isFinite(nowMs) && nowMs < dueAt) return;
    }
    const handoff = loadDirectorHandoffArtifact(
      this.deps.store.root(),
      campaign.autopilotId,
      pending.handoffId,
    );
    if (!handoff) {
      project.pendingFeedbackRetry = null;
      return;
    }
    // T-620 (§9): authority is re-verified before EVERY repeated mutation. A
    // grant revoked after the original audit must not be bypassed by a retry.
    const granted = await this.verifyGrantForRepair(campaign, project, at);
    if (!granted.covered) {
      project.pendingFeedbackRetry = { ...pending, disabled: true, lastError: granted.reason };
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: "DIRECTOR_FEEDBACK_AUTHORITY_BLOCKED",
        reason: `pending retry for ${handoff.handoffId} stopped: ${granted.reason}`,
      });
      return;
    }
    // T-620 (§8): a handoff written for an older authorized goal must not be
    // delivered against a new goal generation.
    if (
      granted.goalIngress &&
      handoff.goalGeneration &&
      granted.goalIngress !== handoff.goalGeneration
    ) {
      project.pendingFeedbackRetry = null;
      updateDirectorHandoffArtifact(
        this.deps.store.root(),
        campaign.autopilotId,
        handoff.handoffId,
        {
          deliveryState: "AUTHORITY_BLOCKED",
          deliveryReason: `superseded by goal generation change (${handoff.goalGeneration} -> ${granted.goalIngress})`,
          updatedAt: at,
        },
      );
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: "DIRECTOR_FEEDBACK_GOAL_SUPERSEDED",
        reason: `pending retry for ${handoff.handoffId} cleared because the authorized goal changed`,
      });
      return;
    }
    const currentSource = await this.deps.audit.sourceIdentityOf(project.workspacePath, undefined, {
      fresh: true,
    });
    if (currentSource !== pending.auditedSourceIdentity) {
      // Tree already moved: the old pending feedback is superseded by the new source revision.
      project.pendingFeedbackRetry = null;
      updateDirectorHandoffArtifact(
        this.deps.store.root(),
        campaign.autopilotId,
        handoff.handoffId,
        {
          deliveryState: "SOURCE_DRIFT",
          deliveryReason: `superseded by source movement (${pending.auditedSourceIdentity} -> ${currentSource})`,
          updatedAt: at,
        },
      );
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: "DIRECTOR_FEEDBACK_SOURCE_DRIFT",
        reason: `pending retry for ${handoff.handoffId} cleared because source moved`,
      });
      return;
    }
    const result = await this.deliverDirectorSessionFindingLocked({
      campaign,
      autopilotId: campaign.autopilotId,
      workspaceKey: project.workspaceKey,
      workspacePath: project.workspacePath,
      relatedWorkId: handoff.linkedWorkIds[0] ?? null,
      auditCampaignId: handoff.auditCampaignId,
      auditRunId: handoff.auditRunId,
      modelIdentity: handoff.modelIdentity,
      handoff,
      auditedSourceIdentity: handoff.sourceIdentity,
      at,
      sessionId: project.lastExecutorSessionId ?? undefined,
      finding: {
        goalIdentity: handoff.originalGoal ?? handoff.goalIdentity,
        checkedSummary: `${handoff.findings.length} verified finding(s) in SAIHANDOFF #${handoff.sequenceNumber} at ${handoff.sourceIdentity}`,
        findings: handoff.findings.map((f) => ({
          severity: f.severity,
          title: f.ticket,
          evidence: f.evidence,
          affectedFiles: f.affectedFiles,
          reproduction: f.reproduction,
        })),
        requiredFixes: handoff.findings.flatMap((f) => f.requiredFixes),
        acceptanceTests: handoff.findings.flatMap((f) => f.acceptanceTests),
        linkedWork: handoff.linkedWorkIds[0] ?? null,
        fullReportRef:
          handoff.artifactPath ?? handoff.combinedArtifactPath ?? handoff.combinedSha256,
      },
    });
    decisions.push({
      workspaceKey: project.workspaceKey,
      code: result.decisionCode,
      reason: `retry ${handoff.handoffId}: ${result.reason}`,
    });
    if (result.retryable) {
      const attempts = pending.attempts + 1;
      project.pendingFeedbackRetry = {
        ...pending,
        attempts,
        lastError: result.reason,
        lastState: result.deliveryState,
        lastAttemptAt: at,
        nextRetryAt: new Date(
          Date.parse(at) + directorFeedbackRetryDelayMs(attempts),
        ).toISOString(),
      };
    } else {
      project.pendingFeedbackRetry = null;
      actions.push(
        `${project.projectName}: retried ${handoff.handoffId} -> ${result.deliveryState}`,
      );
    }
  }

  /**
   * Findings exist, so this iteration cannot close until a repair has been
   * attempted. The audit service is idempotent on its own fix title, so a
   * restart cannot create a second job for the same campaign.
   */
  private async repair(
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    evidence: Audited,
    decisions: ZaicodeAuditAutopilotStepResult["decisions"],
    at: string,
  ): Promise<{ action: string | null; dispatchNext: boolean }> {
    // Repair is the one step that needs authority, and the audit engine may not
    // grant it to itself. It is verified against SAIPEN on every repair decision
    // rather than trusting the campaign's memory, so an authorized campaign
    // continues with no operator interaction and a revoked one stops here.
    const granted = await this.verifyGrantForRepair(campaign, project, at);
    if (!granted.covered && campaign.directorConfig?.enabled) {
      // The iteration stays open with its reports; it is repaired when the
      // permission stands again. A repair queued under the old permission waits
      // for the new one too.
      await cancelQueuedRepairJobs(this.jobCancellation, campaign, project.workspaceKey);
      waitForDirectorAuthority(campaign, project, granted.reason, at);
      return { action: `${project.projectName}: ${granted.reason}`, dispatchNext: false };
    }
    if (!granted.covered) {
      // The findings stay recorded; nothing dispatches.
      return autopilotRecordResult(
        campaign,
        project,
        autopilotFailedObservation(project, granted.reason, at),
        decisions,
        `${project.projectName}: ${granted.reason}`,
      );
    }

    // The iteration stays open while the repair runs, but what it found is
    // already a fact: record it now so the operator can see it and a restart
    // does not have to re-derive it from artifacts.
    zaicodeAuditAutopilotNoteFindings(campaign, {
      workspaceKey: project.workspaceKey,
      campaignId: project.campaignId!,
      runId: project.runId!,
      findings: evidence.findings,
    });

    // T-611: the Director's independent findings must reach the authoritative
    // executor session automatically. This is a handback, not a second
    // implementer: SAIPEN still owns remediation and the existing wait/fix path
    // below stays the only writer to the tree.
    let audit: ZaicodeAuditCampaign | null = null;
    try {
      audit = await this.boundedObservation(
        "audit campaign read",
        this.deps.audit.getCampaign(project.campaignId!),
      );
    } catch (error) {
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: "OBSERVATION_DEFERRED",
        reason: `audit campaign read did not answer (${errorText(error)}); delivery is unchanged`,
      });
    }
    let feedback: Awaited<
      ReturnType<ZaicodeAuditAutopilotService["deliverDirectorRepairFeedback"]>
    > | null = null;
    if (
      campaign.directorConfig?.enabled &&
      this.deps.resolveDirectorSession &&
      this.deps.postDirectorSessionMessage
    ) {
      feedback = await this.deliverDirectorRepairFeedback(
        campaign,
        project,
        evidence,
        audit,
        at,
      );
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: feedback.code,
        reason: feedback.reason,
      });
    }

    // T-430: a published audit belongs to SAIPEN. Its findings are SAIPEN Work
    // now, and whoever executes them must be that Work's admitted executor. This
    // driver cannot observe another harness's Work through the job queue, so
    // instead of parking (which would end every governed campaign after its
    // first audit) it enters a durable WAIT on the published layer itself. The
    // inbox is then the observation channel, and the next audit happens only
    // once that layer is closed AND the bytes moved.
    //
    // The condition is DELIVERY, not the recorded post-audit policy. Delivery is
    // the fact that the findings are physically in SAIPEN's inbox, and from that
    // moment SAIPEN's maintainer will read them there; the policy field only says
    // what the audit campaign itself intended to do afterwards. Keying on the
    // policy would miss every audit generated under REPORTS_ONLY -- which is
    // exactly what this parent generates -- and would then fall through to
    // `fixWithSaipen`, starting a SECOND implementer on a tree whose findings
    // another harness has already been handed. One audit, one implementer.
    if (audit?.delivery?.state === "delivered") {
      const where = audit.delivery.rel;
      if (!where) {
        // A delivered receipt without a layer path cannot be observed: the
        // whole wait depends on naming the publication. Parking keeps the
        // findings and the campaign intact and states the real defect instead
        // of guessing a layer name and watching the wrong file.
        return autopilotRecordResult(
          campaign,
          project,
          autopilotFailedObservation(
            project,
            "the published audit has no layer path to observe",
            at,
          ),
          decisions,
          `${project.projectName}: published audit records no layer path`,
        );
      }
      const decision = zaicodeAuditAutopilotDeferToExecutor(
        campaign,
        autopilotCompletedObservation(project, evidence, at),
        { rel: where, sha256: audit.delivery.bodySha256 },
        null,
      );
      if (decision.recorded) noteDirectorWaitsForExecutor(project, `SAIPEN owns ${where}`, at);
      decisions.push({
        workspaceKey: project.workspaceKey,
        code: decision.code,
        reason: decision.reason,
      });
      return {
        action: `${project.projectName}: ${evidence.findings.length} finding(s) published as ${where}; waiting for the SAIPEN executor that owns them`,
        dispatchNext: decision.dispatchNext,
      };
    }

    // T43: with no SAIPEN store the executor session is the one implementer.
    // Once it holds the handoff (or the bounded retry is still delivering it),
    // a remediation job would be a second writer on the same tree, so the
    // campaign waits for the session's handback like for any other owner.
    if (
      feedback &&
      (feedback.retryable ||
        feedback.deliveryState === "QUEUED" ||
        feedback.deliveryState === "ADMITTED")
    ) {
      const decision = zaicodeAuditAutopilotDeferToExecutor(
        campaign,
        autopilotCompletedObservation(project, evidence, at),
        { rel: directorSessionLayerRel(feedback.handoffId), sha256: feedback.handoffSha256 },
        null,
      );
      if (decision.recorded)
        noteDirectorWaitsForExecutor(project, `The executor session owns ${feedback.handoffId}`, at);
      const reason = decision.recorded
        ? `the executor session owns these findings through ${feedback.handoffId}; this campaign waits for its handback instead of starting a second implementer`
        : decision.reason;
      decisions.push({ workspaceKey: project.workspaceKey, code: decision.code, reason });
      return {
        action: `${project.projectName}: ${evidence.findings.length} finding(s) handed to the executor session; waiting for its handback`,
        dispatchNext: decision.dispatchNext,
      };
    }

    // Round 2: durable retry budget for the fix lane. A fixWithSaipen that
    // creates no job (or a job that never reaches terminal) used to loop
    // every tick forever. `repairRetry` (keyed by campaignId) backs the
    // lane off with directorFeedbackRetryDelayMs and, after 3 failures,
    // records a failed observation and parks BLOCKED truthfully. The
    // created-but-never-terminal age check uses the job record's own
    // `startedAt` when the jobs port exposes one (it currently does not --
    // `get` returns status/finishedAt/modelCalls only), so a live job is
    // still awaited within this tick's observation and the retry budget
    // bounds the no-job loop; a startedAt-based age gate is noted, not
    // invented, in the round-2 report.
    const retryState =
      project.repairRetry?.campaignId === project.campaignId ? project.repairRetry : null;
    if (
      retryState?.nextRetryAt &&
      Date.parse(retryState.nextRetryAt) > Date.parse(at)
    ) {
      return {
        action: `${project.projectName}: remediation job creation is backing off until ${retryState.nextRetryAt} (attempt ${retryState.attempts} of 3)`,
        dispatchNext: false,
      };
    }
    const noteRepairFailure = (reason: string) => {
      const attempts = (retryState?.attempts ?? 0) + 1;
      project.repairRetry = {
        campaignId: project.campaignId!,
        attempts,
        nextRetryAt:
          attempts >= 3
            ? null
            : new Date(Date.parse(at) + directorFeedbackRetryDelayMs(attempts)).toISOString(),
      };
    };
    const fixed = await this.deps.audit.fixWithSaipen(project.campaignId!);
    const jobId = fixed?.fixJobId;
    if (!jobId) {
      noteRepairFailure("fixWithSaipen created no remediation job");
      if ((project.repairRetry?.attempts ?? 0) >= 3) {
        return autopilotRecordResult(
          campaign,
          project,
          autopilotFailedObservation(
            project,
            "fixWithSaipen created no remediation job on 3 consecutive attempts; findings are recorded but no repair lane exists",
            at,
          ),
          decisions,
          `${project.projectName}: remediation unavailable after 3 attempts (no job created)`,
        );
      }
      return {
        action: `${project.projectName}: findings reported but no remediation job was created (attempt ${project.repairRetry?.attempts} of 3; retry at ${project.repairRetry?.nextRetryAt ?? at})`,
        dispatchNext: false,
      };
    }
    let job = await this.deps.jobs.get(jobId);
    if (job?.status === "queued") {
      // T32/T43: the Director waits on this job, so it starts it even while the
      // queue's own autopilot is off.
      job = (await this.startOwnQueuedJob(jobId)) ?? job;
    }
    const finished = job?.status === "completed";
    if (!job || (!finished && !TERMINAL_JOB_FAILURES.includes(job.status)))
      return { action: null, dispatchNext: false };
    project.repairRetry = null;

    const sourceNow = await this.deps.audit.sourceIdentityOf(project.workspacePath, undefined, {
      fresh: true,
    });
    const observation: ZaicodeAuditAutopilotObservation = {
      // The report was produced on the admitted revision, so the artifact
      // evidence is the admitted one; the revision named here is the tree the
      // observation is made against, which is what the drift check compares.
      ...autopilotCompletedObservation(project, evidence, at),
      sourceIdentity: sourceNow,
      remediation: { jobIds: [jobId], applied: finished },
    };
    return autopilotRecordResult(
      campaign,
      project,
      observation,
      decisions,
      `${project.projectName}: ${evidence.findings.length} finding(s), remediation ${finished ? "finished" : "did not finish"}`,
    );
  }
}
