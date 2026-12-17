import type {
  ZCodeMessageWithParts,
  ZCodeSessionEvent,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditAutopilotCode,
  ZaicodeAuditAutopilotExecutorObservation,
  ZaicodeAuditAutopilotMode,
  ZaicodeAuditBatchModelPolicy,
  ZaicodeAuditCampaign,
  ZaicodeDirectorConfig,
  ZaicodeDirectorPolicyBinding,
  ZaicodeDirectorVerificationReceipt,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import type { AuditAutopilotEvidence } from "./zaicodeAuditAutopilotEvidence.js";
import type { DirectorTrustContext, DirectorVerificationTrust } from "./zaicodeDirectorEvidenceTrust.js";
import type { DirectorSessionResolution } from "./zaicodeDirectorSessionResolution.js";
import type { LifecycleAdmissionEvent } from "./zaicodeDirectorRuntime.js";
import type {
  ReadSaipenMissionOptions,
  ZaicodeSaipenMissionSnapshot,
} from "./zaicodeSaipenMissionCard.js";
import type { ZaicodeResourceLeaseManager } from "./zaicodeDirectorResourceLease.js";
import type { ZaicodeDirectorTelemetryCollector } from "./zaicodeDirectorTelemetry.js";

/**
 * The autopilot's dependencies, declared apart from the sequencer that uses them.
 *
 * These are deliberately narrow ports rather than the concrete audit and job
 * services: the driver has to be testable without a queue, and it must not be
 * able to reach a capability nobody granted it. Keeping the shapes here also
 * keeps the driver itself to sequencing, which is the one thing this subsystem
 * is allowed to own.
 */

/** The audit service surface this driver needs; the real service satisfies it. */
export interface ZaicodeAuditAutopilotAuditPort {
  /** Reconcile every active campaign with its jobs, so the read below is fresh. */
  settle(): Promise<void>;
  /** Generate a campaign into the review queue. It must not auto-repair. */
  generate(project: {
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
  }, options?: {
    modelPolicy?: ZaicodeAuditBatchModelPolicy;
    directorPrompt?: { text: string; binding: ZaicodeDirectorPolicyBinding };
    /** T-686 §9: host-selected escalation strategy for this iteration's waves. */
    strategyDirective?: string;
  }): Promise<ZaicodeAuditCampaign | null>;
  work(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  getCampaign(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  /** Stop a campaign's in-flight wave. Refuses (returns it unchanged) if the worker will not stop. */
  cancel(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  /**
   * Re-dispatch the wave a blocked campaign is stopped at, preserving the wave
   * identity and its already-inspected context. Only the output-finalization
   * step is repeated; the audit is not restarted from scratch.
   */
  retry(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  fixWithSaipen(campaignId: string): Promise<ZaicodeAuditCampaign | null>;
  readReport(campaignId: string, waveId: string): Promise<string | null>;
  /** Verified combined A3 handoff markdown when durable. */
  readCombined?(campaignId: string): Promise<string | null>;
  /** Exact on-disk paths of verified wave reports and combined handoff. */
  getArtifactPaths?(campaignId: string): Promise<{
    dir: string;
    combinedPath: string | null;
    wavePaths: Record<string, string>;
  } | null>;
  /** Content identity of a project's sources, from the helper the audit freezes. */
  sourceIdentityOf(workspacePath: string, signal?: AbortSignal, options?: { fresh?: boolean }): Promise<string>;
  /** Drop a cached observation after a known source mutation (executor handback). */
  invalidateSourceIdentity?(workspacePath?: string): void;
  /**
   * SAIHANDOFF-14 §4/§5 (T-686): dispatch ONE read-only DIRECT REVIEW
   * investigation into the Director's private mirror lane. Genuinely distinct
   * from `generate`: no 3-wave A3 campaign, no iteration, no convergence
   * counting -- a single bounded investigation of `scope` whose validated
   * report feeds the ordinary finding-admission path. Returns null when the
   * queue refuses.
   */
  dispatchDirectReview?(input: {
    reviewId: string;
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
    scope: string;
    directive: string | null;
    autopilotId: string;
    sourceIdentity: string;
    modelId: string;
    fallbackModelId: string | null;
    goal: string | null;
    criteria: string;
    requirements: readonly string[];
    priorFindings: readonly { id: string; ticket: string }[];
    at: string;
  }): Promise<{ reviewId: string; jobId: string; modelId?: string } | null>;
  /** Read a completed direct review's report artifact (null until it lands). */
  readDirectReviewReport?(reviewId: string): Promise<string | null>;
  /** Read a direct review's durable record (its examined source identity). */
  readDirectReviewRecord?(reviewId: string): Promise<{
    reviewId: string;
    jobId: string | null;
    scope: string;
    autopilotId: string;
    modelId?: string;
    reportFile?: string;
    sourceIdentity: string | null;
  } | null>;
}

export interface ZaicodeAuditAutopilotJobsPort {
  get(jobId: string): Promise<{ status: string; finishedAt?: number; modelCalls?: number | null; modelIdentity?: string | null;
    filesRead?: readonly string[] | null } | null>;
  cancel?(jobId: string): Promise<{ status: string } | null>;
  /**
   * T32: start the one queued job this autopilot is waiting on, as the
   * operator's Run would, even when the queue's own autopilot is off.
   */
  dispatchForOwner?(jobId: string): Promise<{ status: string } | null>;
}

export interface ZaicodeAuditAutopilotDeps {
  store: ZaicodeAuditAutopilotStore;
  audit: ZaicodeAuditAutopilotAuditPort;
  jobs: ZaicodeAuditAutopilotJobsPort;
  /**
   * Ask what repair authority this workspace has. Read-only. `mission` is the
   * operator action the asking campaign stands on (DIRECTOR ON), or why it has
   * none; the reader decides what it is worth.
   */
  readGrant: (
    workspacePath: string,
    mission?: { authorityId: string | null; reason: string },
  ) => Promise<ZaicodeAuditAutopilotGrantAnswer>;
  /**
   * Canonical SAIPEN mission-card, routing, blocker and scope-ownership reader.
   * Consumes SAIPEN's `context.build_mission_card` and `supervisor.decide`.
   */
  readSaipenMission?: (
    workspacePath: string,
    options?: ReadSaipenMissionOptions,
  ) => Promise<ZaicodeSaipenMissionSnapshot>;
  /** Durable atomic per-resource mutation lease manager (defaults to store root). */
  resourceLeases?: ZaicodeResourceLeaseManager;
  /** Operational Director economy & latency telemetry collector. */
  telemetry?: ZaicodeDirectorTelemetryCollector;
  /**
   * Read ONE published audit layer's own lifecycle from the project's inbox.
   * Read-only, and the only way this service can learn whether the executor
   * that owns a published audit has finished with it.
   */
  readLayer: (
    workspacePath: string,
    layerRel: string,
    sourceIdentity: string,
    at: string,
  ) => Promise<ZaicodeAuditAutopilotExecutorObservation>;
  /**
   * D3: Optional provenance-backed verification evidence reader for a project at
   * `sourceIdentity`. Returning null means no verification receipt was observed;
   * the Director never fabricates passing tests or matching builds from silence.
   */
  readVerificationEvidence?: (
    workspacePath: string,
    sourceIdentity: string,
  ) => Promise<ZaicodeDirectorVerificationReceipt | null>;
  /**
   * D3: Resolve a claimed receipt into per-fact trust. Optional so a caller can
   * inject the authoritative readers; the default resolves trusted execution
   * receipts and the SAIPEN task state and never promotes the claim itself.
   */
  resolveVerificationTrust?: (
    claim: ZaicodeDirectorVerificationReceipt | null,
    context: DirectorTrustContext,
  ) => Promise<DirectorVerificationTrust>;
  /**
   * T-609: deliver one structured Director finding into a real work session
   * through the Host's existing deferred-input path. The host owns session
   * identity and admission; the autopilot never fabricates a user message.
   */
  /**
   * T-612: resolve the one authoritative executor session for this finding.
   * The Host owns session identity; the autopilot never guesses one.
   */
  resolveDirectorSession?: (input: {
    workspaceKey: string;
    workspacePath: string;
    relatedWorkId: string | null;
    sourceIdentity: string | null;
    authorityGranted: boolean;
    /** Audited campaign whose fix job is the authoritative executor, when known. */
    auditCampaignId?: string | null;
    /**
     * T-612 / SAIHANDOFF-25 §8: the session the campaign itself bound through
     * admission (lastExecutorSessionId) or the supervisory dispatch target.
     * The Host resolver treats it as the explicit candidate before falling
     * back to Work/agent association.
     */
    explicitSessionId?: string | null;
  }) => Promise<DirectorSessionResolution>;
  /**
   * T-619: canonical Host session-creation route used ONLY when
   * `resolveDirectorSession` returns `CREATE_ELIGIBLE` under valid authority.
   * Must re-verify the canonical session registry before creation so existing
   * MAIN sessions are never duplicated.
   */
  createDirectorExecutorSession?: (input: {
    workspaceKey: string;
    workspacePath: string;
    goalObjective: string;
    relatedWorkId: string | null;
    auditCampaignId: string;
    sourceIdentity: string;
  }) => Promise<
    | { created: true; sessionId: string; resolutionSource: "created_executor_session" }
    | { created: false; reason: string; code: "AUTHORITY_BLOCKED" | "MAIN_EXISTS" | "CREATION_FAILED" }
  >;
  /**
   * T-619: optional CommandInbox query so pending retryable deliveries can
   * reconcile lost ACKs before re-submitting (never duplicating admitted commands).
   */
  querySessionCommands?: (input: {
    workspacePath: string;
    sessionId: string;
    commandIds: string[];
  }) => Promise<Array<{ commandId: string; status: string }>>;
  postDirectorSessionMessage?: (message: {
    workspaceKey: string;
    workspacePath: string;
    sessionId: string;
    inputId: string;
    deliveryId?: string;
    text: string;
    provenance: { origin: string; source: string; producerId: string };
  }) => Promise<{
    queued: boolean;
    pendingInputId?: string;
    reason?: string;
    /** T-610: the authoritative V4 ACK state, never inferred from RPC success. */
    admissionState?: "ADMITTED" | "DUPLICATE" | "REJECTED" | "NOOP";
    authoritativeCommandId?: string;
    /**
     * §9 (SAIHANDOFF MODE-2): the Host refused because the target queue is
     * held by a deliberate operator pause. Terminal park, never a resend loop.
     */
    operatorHold?: boolean;
  }>;
  /** T-619: read-only session event reader for live model/tool stream projection. */
  readSessionEvents?: (params: {
    workspacePath: string;
    sessionId: string;
    afterSeq?: number;
    limit?: number;
  }) => Promise<ZCodeSessionEvent[]>;
  /** T-619: read-only session message reader for canonical Director <-> Executor correlation. */
  readSessionMessages?: (params: {
    workspacePath: string;
    sessionId: string;
    limit?: number;
  }) => Promise<ZCodeMessageWithParts[]>;
  readExecutorHandback?: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string;
    since?: number;
  }) => Promise<Omit<LifecycleAdmissionEvent, "workspaceKey" | "campaignId"> | null>;
  /** T-619: Host-backed read-only audit campaign list for live stream/conversation enrichment. */
  listAuditCampaigns?: () => Promise<ZaicodeAuditCampaign[]>;
  readDirectorPreferences?: () => Promise<ZaicodeDirectorConfig | null>;
  readDirectorExecutorActivity?: (workspacePath: string, sessionId: string | null) => Promise<{
    active: boolean;
    sessionId: string | null;
  }>;
  readDirectorOneshotBoundary?: (record: import("@zcode/shared").ZaicodeDirectorOneshotRecord) => Promise<
    | { ready: true; turnId: string | null }
    | { ready: false; reason: string; turnId?: string | null; terminal?: boolean }
  >;
  /** T-619: authorized Host-backed model route for direct Director chat (preserves selected model). */
  generateDirectorText?: (params: {
    operationId?: string;
    workspacePath: string;
    modelId: string;
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
    maxOutputTokens?: number;
    signal?: AbortSignal;
  }) => Promise<{ text: string; modelIdentity?: string | null }>;
  supervisoryInferenceTimeoutMs?: number;
  /**
   * SAIHANDOFF XXVI §2/§5: live resource-derived capacity for ADAPTIVE
   * admission. The Host samples actual CPU/memory pressure; a missing port or
   * null sample means adaptive admission stays unlimited and the console must
   * say so instead of inventing a number.
   */
  readAdaptiveCapacity?: (running: number) => number | null;
  now?: () => Date;
  logger?: { warn(message: string, error?: unknown): void; info?(message: string): void };
  /**
   * T-637: a rejected-report retry awaits the audit owner, which may never
   * answer (observed as a frozen packaged Director: one hung retry wedged the
   * whole heartbeat). The deadline turns that into a reported refusal.
   */
  retryTimeoutMs?: number;
  /**
   * T-649 §10: audit reads, layer reads and the global settle run under the
   * campaign lock. A dependency that never answers must not own the lock (and
   * therefore operator Stop/Pause) forever; each observation gets this bound.
   */
  observationTimeoutMs?: number;
}

/** What asking SAIPEN produced. A refusal is an answer, not an error. */
export interface ZaicodeAuditAutopilotGrantAnswer {
  granted: boolean;
  grant?: {
    authoritySource: string;
    scope: "goal_complete" | "continuous_maintenance";
    goalIngress: string;
    checkpointDue: boolean;
    detail: string;
  };
  detail: string;
}

export interface ZaicodeAuditAutopilotStartInput {
  operatorActionId: string;
  mode: ZaicodeAuditAutopilotMode;
  maxIterations?: number | null;
  directorConfig?: ZaicodeDirectorConfig;
  projects: readonly {
    workspaceKey: string;
    workspacePath: string;
    projectName: string;
    /**
     * Binding hint, not authority: pin this executor session at campaign birth
     * (composer "Director here"). Grants still come only from SAIPEN answers.
     */
    executorSessionId?: string | null;
  }[];
}

export interface ZaicodeAuditAutopilotStepResult {
  autopilotId: string;
  state: ZaicodeAuditAutopilotCampaign["state"];
  actions: string[];
  decisions: { workspaceKey: string; code: ZaicodeAuditAutopilotCode; reason: string }[];
}

/** A finished audit that produced at least one re-proven finding. */
export type Audited = Extract<AuditAutopilotEvidence, { kind: "audited" }>;
