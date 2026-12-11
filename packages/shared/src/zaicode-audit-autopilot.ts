/**
 * The durable parent campaign for the A3 Quick3 autopilot.
 *
 * Two audit subsystems already exist and both keep their own unit of work:
 * `zaicodeAuditService` runs ONE three-wave Quick3 campaign, and
 * `zaicodeAuditLoopService` runs the review / remediate / verify cycle inside
 * one run. Neither owns the loop ACROSS campaigns, which is what "start it once
 * and leave it running" actually requires: which source revision is under
 * audit, which findings are still open, whether a clean verdict belongs to the
 * bytes on disk now, and whether two consecutive clean iterations really
 * happened.
 *
 * This module is that missing record and nothing else. It never dispatches,
 * never writes and never reads a file: the service hands in an observation and
 * gets back the next parent state, so there is exactly one transition path and
 * a restart replays the same decision from the same persisted facts. A finding
 * is data here -- nothing in this module grants authority or widens a scope.
 */

import type { ZaicodeAuditAutopilotAwait } from "./zaicode-audit-autopilot-executor.js";
import type { ZaicodeAuditStrategyStep } from "./zaicode-audit-strategy.js";
import {
  cloneZaicodeDirectorConfig,
  type ZaicodeDirectorBindingStatus,
  type ZaicodeDirectorBudgetState,
  type ZaicodeDirectorConclusionStatus,
  type ZaicodeDirectorConfig,
  type ZaicodeDirectorLifecycleRecord,
  type ZaicodeDirectorMissionMode,
  type ZaicodeDirectorMissionPolicy,
  type ZaicodeDirectorPendingDecision,
  type ZaicodeDirectorPendingFeedbackRetry,
  type ZaicodeDirectorSupervisoryConsult,
  type ZaicodeDirectorSupervisoryDecision,
  type ZaicodeDirectorVerificationReceipt,
} from "./zaicode-ai-director.js";

export const ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION = 2;

/**
 * How many consecutive full clean iterations prove convergence. This is the
 * operator's own definition rather than a tunable: one clean audit can be a
 * lucky reviewer, but two in a row on freshly dispatched campaigns cannot be
 * the same artifact counted twice.
 */
export const ZAICODE_AUDIT_AUTOPILOT_CLEAN_ITERATIONS = 2;

/**
 * How often a converged or parked project re-observes its source identity.
 *
 * A dormant campaign is not abandoned: the workspace can move without any
 * survivor event reaching this process. The observation is cheap (the source
 * cache keeps it bounded); this interval only decides how promptly an external
 * edit reopens supervision. Fifteen minutes is slower than a heartbeat and
 * faster than a human noticing a stale clean verdict.
 */
export const ZAICODE_AUDIT_SOURCE_WATCH_INTERVAL_MS = 15 * 60_000;

export type ZaicodeAuditAutopilotMode = "UNTIL_CLEAN" | "BOUNDED";

export type ZaicodeAuditAutopilotState =
  | "RUNNING"
  | "PUBLISHING"
  /**
   * The iteration's findings were published into the project's SAIPEN inbox, so
   * an admitted SAIPEN executor owns the repair. This is a WAIT, not a block:
   * the campaign keeps its workspace claim and dispatches nothing, and it
   * resumes on its own once the owner reports the layer closed. Parking here
   * instead would end every governed campaign after its first audit, which is
   * precisely the babysitting the operator asked to remove.
   */
  | "WAITING_EXECUTOR"
  | "RE_AUDITING"
  | "QUIESCENT"
  | "PAUSED"
  | "STOPPED"
  | "CLEAN_VERIFIED"
  | "NO_PROGRESS"
  | "BLOCKED"
  | "WAITING_AUTHORIZATION";

/**
 * A project state that no ordinary tick advances: only an explicit operator
 * action or a verified source-drift watch reopens it.
 */
export function zaicodeAuditAutopilotIsTerminal(state: ZaicodeAuditAutopilotState): boolean {
  return state === "CLEAN_VERIFIED" || state === "STOPPED" || state === "NO_PROGRESS";
}

/** A project state waiting on a human or resting quietly rather than on its own active dispatch. */
export function zaicodeAuditAutopilotIsParked(state: ZaicodeAuditAutopilotState): boolean {
  return (
    state === "PAUSED" ||
    state === "BLOCKED" ||
    state === "QUIESCENT" ||
    state === "WAITING_AUTHORIZATION"
  );
}

/**
 * A project state that still owns its workspace and may advance by itself.
 *
 * `WAITING_EXECUTOR` belongs here on purpose: another executor is holding the
 * tree, so a second campaign must not start editing it, and this campaign must
 * be woken again. Only a project that neither runs nor waits releases its claim.
 */
export function zaicodeAuditAutopilotHoldsWorkspace(state: ZaicodeAuditAutopilotState): boolean {
  return (
    state === "RUNNING" ||
    state === "PUBLISHING" ||
    state === "WAITING_EXECUTOR" ||
    state === "RE_AUDITING" ||
    state === "PAUSED" ||
    state === "WAITING_AUTHORIZATION"
  );
}

/** Dormant states that still deserve a periodic source-drift check. */
export function zaicodeAuditAutopilotIsDormant(state: ZaicodeAuditAutopilotState): boolean {
  return state === "QUIESCENT" || state === "CLEAN_VERIFIED" || state === "NO_PROGRESS";
}

/**
 * Whether a dormant project's source watch is due. Pure: the caller performs
 * the observation; this only says the interval elapsed.
 */
export function zaicodeAuditAutopilotSourceWatchDue(
  project: Pick<ZaicodeAuditAutopilotProject, "state" | "autopilotEnabled" | "lastSourceWatchAt">,
  nowIso: string = new Date().toISOString(),
  intervalMs: number = ZAICODE_AUDIT_SOURCE_WATCH_INTERVAL_MS,
): boolean {
  if (project.autopilotEnabled === false) return false;
  if (!zaicodeAuditAutopilotIsDormant(project.state)) return false;
  const now = Date.parse(nowIso);
  if (!Number.isFinite(now)) return false;
  const last = project.lastSourceWatchAt ? Date.parse(project.lastSourceWatchAt) : Number.NaN;
  if (!Number.isFinite(last)) return true;
  return now - last >= intervalMs;
}

export type ZaicodeAuditSourceWatchDecision = "SKIP" | "RECORD" | "REOPEN";

/**
 * Decide one dormant watch observation without mutating anything.
 *
 * `RECORD` is the first observation or an unchanged source: record the
 * generation and timestamp, keep the project dormant. `REOPEN` is real drift:
 * the certified or no-progress generation is no longer what is on disk, so the
 * verdict no longer covers the bytes and supervision must resume.
 */
export function zaicodeAuditAutopilotSourceWatchDecision(input: {
  state: ZaicodeAuditAutopilotState;
  lastSourceWatchAt?: string | null;
  watchedSourceIdentity?: string | null;
  currentSourceIdentity: string;
  nowIso: string;
  intervalMs?: number;
}): ZaicodeAuditSourceWatchDecision {
  if (!zaicodeAuditAutopilotIsDormant(input.state)) return "SKIP";
  const interval = input.intervalMs ?? ZAICODE_AUDIT_SOURCE_WATCH_INTERVAL_MS;
  const now = Date.parse(input.nowIso);
  const last = input.lastSourceWatchAt ? Date.parse(input.lastSourceWatchAt) : Number.NaN;
  if (Number.isFinite(now) && Number.isFinite(last) && now - last < interval) return "SKIP";
  const current = input.currentSourceIdentity.trim();
  if (!current || current === "unknown" || current.startsWith("partial:")) return "RECORD";
  if (!input.watchedSourceIdentity) return "RECORD";
  return current === input.watchedSourceIdentity ? "RECORD" : "REOPEN";
}

/** Closed vocabulary: why the parent is where it is. Never free prose. */
export type ZaicodeAuditAutopilotCode =
  | "ITERATION_STARTED"
  | "AUDIT_INCOMPLETE"
  /** T-626: a rejected artifact became valid after a gate repair; same wave, no new audit. */
  | "REJECTED_AUDIT_RECOVERED"
  /**
   * T-649 §10: an external observation (audit settle, campaign read, layer
   * read) did not answer inside its bound. The step released its caller and
   * made no decision from stale state; a later tick re-reads the durable fact.
   */
  | "OBSERVATION_DEFERRED"
  | "AUDIT_REUSED"
  | "ITERATION_LIMIT"
  | "FINDINGS_REQUIRE_REMEDIATION"
  | "REMEDIATION_UNVERIFIED"
  /**
   * SAIHANDOFF-14 §15: trusted verification arrived after the conclusion had
   * already parked the project `REMEDIATION_UNVERIFIED`. The same canonical
   * conclusion re-evaluated the durable facts and restored the converged
   * state; no model call and no source mutation happened.
   */
  | "LATE_VERIFICATION_RECOVERED"
  | "REMEDIATION_NO_SOURCE_CHANGE"
  /**
   * The audit found real defects and its complete handoff went to the project's
   * SAIPEN inbox, so SAIPEN owns the findings and its admitted executor does the
   * repair. The iteration closes as `findings` -- that is what it produced -- and
   * the project WAITS for that executor. It is not a block and not a failure:
   * nothing is wrong, the campaign is simply not the one doing the repair.
   */
  | "REMEDIATION_DELEGATED"
  | "EXECUTOR_WORKING"
  | "EXECUTOR_UNREACHABLE"
  | "EXECUTOR_CLOSED"
  | "EXECUTOR_NO_SOURCE_CHANGE"
  | "EXECUTOR_DIAGNOSTIC_NO_CHANGE"
  | "SOURCE_DRIFT"
  | "CLEAN_ITERATION"
  /**
   * SAIHANDOFF-14 §9/§14 (T-686): a DIRECT REVIEW that verified no defects in
   * its scope was recorded as a clean pass on the source generation it
   * examined, advancing the consecutive-clean counter exactly like a clean
   * A3 iteration.
   */
  | "DIRECT_REVIEW_CLEAN"
  | "DEFECTS_REPAIRED"
  | "CONVERGED"
  | "NO_PROGRESS"
  /**
   * T-686 §9: the same open set repeated and the Host answered with a
   * materially different verification strategy instead of ending supervision.
   * NO_PROGRESS still exists, but only after the ladder is exhausted.
   */
  | "STRATEGY_ESCALATED"
  | "ALREADY_RECORDED"
  | "ITERATION_UNKNOWN"
  | "CAMPAIGN_NOT_RUNNING"
  | "PROJECT_UNKNOWN"
  | "WORKSPACE_CLAIMED_ELSEWHERE"
  | "PUBLISHING_STARTED"
  | "PUBLISHED_TO_SAIPEN"
  | "RE_AUDIT_STARTED"
  | "QUIESCENT_VERIFIED"
  | "WAITING_AUTHORIZATION"
  /** T-611: the Director's verified finding was queued to the Work's executor. */
  | "DIRECTOR_FEEDBACK_QUEUED"
  /** T-619: typed Director feedback delivery & session outcomes (never conflated with QUEUED). */
  | "DIRECTOR_FEEDBACK_ADMITTED"
  | "DIRECTOR_FEEDBACK_REFUSED_RETRYABLE"
  | "DIRECTOR_FEEDBACK_REFUSED_TERMINAL"
  | "DIRECTOR_FEEDBACK_NO_SESSION"
  | "DIRECTOR_FEEDBACK_AMBIGUOUS_SESSION"
  | "DIRECTOR_FEEDBACK_AUTHORITY_BLOCKED"
  | "DIRECTOR_FEEDBACK_SOURCE_DRIFT"
  /** T-620: the authorized goal generation changed, so the pending handoff is stale. */
  | "DIRECTOR_FEEDBACK_GOAL_SUPERSEDED"
  | "DIRECTOR_SESSION_CREATED"
  | "DIRECTOR_SUPERVISORY_DECISION"
  | "DIRECTOR_SUPERVISORY_REFUSED"
  | "DIRECTOR_MISSION_COOLDOWN"
  | "DIRECTOR_MISSION_BLOCKED";

export interface ZaicodeAuditAutopilotStop {
  by: "operator" | "converged" | "no_progress" | "blocked" | "limit";
  code: ZaicodeAuditAutopilotCode | null;
  reason: string;
  at: string;
}

/** One completed iteration. A new iteration always creates a NEW record. */
export interface ZaicodeAuditAutopilotIteration {
  iteration: number;
  /** The Quick3 campaign for this iteration. Never reused across iterations. */
  campaignId: string;
  /** The dispatch run id. Never reused across iterations. */
  runId: string;
  /** The source revision this iteration audited, frozen at admission. */
  sourceIdentity: string;
  /** The source revision seen when the iteration closed, or null while open. */
  completedSourceIdentity: string | null;
  startedAt: string;
  completedAt: string | null;
  /** Saved three-wave artifact digests, keyed by wave id. */
  waveArtifacts: Record<string, string>;
  /** Digest of the synthesized combined report the validator judged. */
  combinedSha256: string | null;
  /** Findings this iteration's own validated artifacts produced. */
  findingIds: string[];
  remediationJobIds: string[];
  remediationApplied: boolean;
  /**
   * `clean` means the audit itself found nothing. An iteration that found
   * defects and repaired them is `findings`: it proves work happened, not that
   * the tree converged, so it never counts toward the clean streak.
   */
  outcome: "open" | "clean" | "findings" | "failed";
  outcomeCode: ZaicodeAuditAutopilotCode | null;
  /** Set when the iteration failed; keeps the evidence of why. */
  failure: string | null;
}

/**
 * One finding the audit gate itself validated, as this parent records it.
 *
 * Deliberately its own small shape rather than the loop's richer finding: the
 * Quick3 gate proves a ticket is well-formed and belongs to this run, but it
 * does not produce a severity or a reproduction, and manufacturing those here
 * would be inventing evidence. Identity is (wave, ticket) because that is
 * exactly what the gate hands back, and it is stable across iterations -- which
 * is what lets the no-progress guard see the same defect twice.
 */
export interface ZaicodeAuditAutopilotFinding {
  /** `<waveId>:<ticket>`; stable across iterations, so repetition is visible. */
  id: string;
  waveId: string;
  /** The ticket line the wave filed, verbatim. */
  ticket: string;
  firstIteration: number;
  lastIteration: number;
  /** How many verified remediations this same finding has survived. */
  attempts: number;
  /** The remediation's own evidence, when it claimed closure. */
  resolution: string | null;
  /** True only when a verification actually proved the finding gone. */
  resolved: boolean;
  /** Source generation on which the Direct Review most recently saw this defect. */
  lastSightedSource?: string | null;
  directEvidence?: import("./zaicode-audit-validate.js").ZaicodeAuditValidatedFinding;
  directVerification?: {
    runId: string;
    sourceIdentity: string;
    scope: string;
    disposition: string;
    evidence: string;
  };
}

/** A finding as one audit iteration reported it. */
export interface ZaicodeAuditAutopilotFoundFinding {
  waveId: string;
  ticket: string;
  /** A persistent identity when the reporter's ticket numbers are local to the run. */
  id?: string;
}

/**
 * The ticket's stable key: `CORE-3`, not `CORE-3 Something is wrong today`.
 *
 * The gate accepts any title after the key, and a model rewords titles freely
 * between audits. Identity has to ignore that, or the same defect reported
 * twice under two phrasings would look like two defects and the no-progress
 * guard would never see a repeat.
 */
export function zaicodeAuditAutopilotTicketKey(ticket: string): string {
  const match = /^([A-Z]+-\d+)/.exec(ticket.trim());
  return match ? match[1]! : ticket.trim();
}

/** The stable identity of a finding across iterations. */
export function zaicodeAuditAutopilotFindingId(waveId: string, ticket: string): string {
  return `${waveId}:${zaicodeAuditAutopilotTicketKey(ticket)}`;
}

export type ZaicodeDirectorLifecycleStage =
  | "OFF"
  | "INITIALIZING"
  /**
   * SAIHANDOFF XXV §9: an unexamined project is DISCOVERING, not WATCHING.
   * The operator-facing lifecycle has to distinguish "we have not looked yet"
   * from a project whose current source was objectively verified.
   */
  | "DISCOVERING_PROJECT"
  | "INSPECTING_SOURCE"
  | "AUDITING"
  | "WAITING_FOR_EXTERNAL_DEPENDENCY"
  | "VERIFIED_WATCHING"
  | "RESOLVING_SESSION"
  | "OBSERVING_EXECUTOR"
  | "CHECKING_SOURCE"
  | "WAITING_FOR_SLOT"
  | "QUEUED_FOR_SLOT"
  | "MODEL_UNAVAILABLE"
  | "REQUESTING_DIRECTOR_DECISION"
  | "DIRECT_REVIEW"
  | "FOCUSED_REVIEW"
  | "A3_REVIEW"
  | "PREPARING_HANDOFF"
  | "WAITING_FOR_EXECUTOR"
  | "VERIFYING"
  | "CLEAN_WATCHING"
  | "AUTHORIZATION_REQUIRED"
  | "BLOCKED";

export interface ZaicodeDirectorLifecycleState {
  stage: ZaicodeDirectorLifecycleStage;
  detail: string;
  updatedAt: string;
  nextAction?: string | null;
  blockerCode?: string | null;
}

export interface ZaicodeAuditAutopilotProject {
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
  state: ZaicodeAuditAutopilotState;
  /** Project-scoped operator intent: A3_AUTOPILOT_ENABLED (Brick A / G2). */
  autopilotEnabled?: boolean;
  /** The current iteration number (1-based); 0 before the first admission. */
  iteration: number;
  /** The open iteration's campaign, or null between iterations. */
  campaignId: string | null;
  runId: string | null;
  /** The open iteration's audited revision, or null between iterations. */
  sourceIdentity: string | null;
  /**
   * The source generation a dormant verdict covers (CLEAN_VERIFIED,
   * QUIESCENT or NO_PROGRESS). A periodic watch compares this with the bytes
   * on disk; a mismatch means the verdict is stale and supervision reopens.
   */
  watchedSourceIdentity?: string | null;
  /** Last dormant source observation, used to bound the watch cadence. */
  lastSourceWatchAt?: string | null;
  /**
   * The published layer this project is waiting on, or null when it is not
   * waiting. Recorded rather than re-derived: a restart must resume observing
   * the SAME publication, never guess which layer was its own.
   */
  executorWait: ZaicodeAuditAutopilotAwait | null;
  /** Trailing consecutive full clean iterations. Any finding resets it. */
  consecutiveClean: number;
  /**
   * SAIHANDOFF §11: iterations before this index belong to a previous review
   * cycle and are not convergence evidence for the current one. A genuine
   * completion fact that reopens the project fences the history: the certified
   * conclusion must be re-established by fresh clean passes, never inherited
   * from the cycle the new work just superseded.
   */
  convergenceBaseIndex?: number;
  /** Advances when a new review cycle opens, including cycles with no A3 iterations. */
  reviewCycle?: number;
  /** Open-finding fingerprint after the last closed iteration. */
  lastOpenFindingFingerprint: string | null;
  /**
   * How many times in a row an iteration's open set repeated the previous
   * iteration's set. One means two consecutive iterations agree; it now opens
   * the next rung of `strategyLevel` instead of ending supervision.
   */
  repeatedFindingStreak: number;
  /**
   * T-686 §9: durable strategy escalation level. 0 is the ordinary corrective
   * handoff; 1..MAX are the admissible materially-different strategies. Host-
   * owned, so a restart resumes the same rung.
   */
  strategyLevel?: number;
  /** The directive the next open iteration carries, persisted with the plan. */
  strategyDirective?: string | null;
  /** Bounded rungs already spent, newest last. */
  strategyHistory?: ZaicodeAuditStrategyStep[];
  /**
   * T-686 §8: how many times an executor closed its layer without moving the
   * audited bytes and the campaign chose another verified attempt instead of
   * parking. Bounded, so a false closure cannot spend quota forever.
   */
  noChangeRecoveries?: number;
  /**
   * T-768: consecutive DIRECT REVIEWs that were clean within their scope but
   * did not cover the objective on the SAME source. A weak model can otherwise
   * re-request the same unproductive review forever under an unlimited budget;
   * the Host bounds it and parks the project truthfully. Reset by any real
   * progress (a defect, a clean pass, new work, a source change).
   */
  incompleteDirectReviews?: number;
  incompleteDirectReviewSource?: string | null;
  iterations: ZaicodeAuditAutopilotIteration[];
  /**
   * SAIHANDOFF-14 §9/§14 (T-686): clean DIRECT REVIEW passes, newest last.
   * A direct review that verified no defects in its scope is objective
   * verification evidence on the source generation it examined, and counts
   * toward canonical convergence exactly like a clean A3 iteration. Each
   * pass records the convergenceBaseIndex it was earned under, so a reopened
   * review cycle fences the previous cycle's direct passes the same way it
   * fences its iterations.
   */
  directReviewPasses?: {
    runId: string;
    sourceIdentity: string;
    baseIndex: number;
    cycleKey?: string;
    scope?: string;
    at: string;
  }[];
  findings: ZaicodeAuditAutopilotFinding[];
  stop: ZaicodeAuditAutopilotStop | null;
  /** Latest provenance-backed verification receipt observed for this project (D3). */
  verificationReceipt?: ZaicodeDirectorVerificationReceipt | null;
  /** Honest Director conclusion classification for the latest clean pass (D3). */
  directorConclusionStatus?: ZaicodeDirectorConclusionStatus | null;
  /** Explicit Director stop/wait reason when budget, slot, or no-progress applies (D5). */
  directorStopReason?: string | null;
  /** Handoff 33 (§5): truthful canonical Director lifecycle stage (never concealed by generic WATCHING). */
  directorLifecycle?: ZaicodeDirectorLifecycleState | null;
  /** T-619: durable pending retry state when feedback admission fails retryably. */
  pendingFeedbackRetry?: ZaicodeDirectorPendingFeedbackRetry | null;
  /** T-619: latest persisted SAIHANDOFF artifact ID for this project. */
  latestHandoffId?: string | null;
  /** T-619: authoritative target executor session bound for this project, when known. */
  lastExecutorSessionId?: string | null;
  /** T-619: latest correlated executor assistant response id & summary for re-audit context. */
  lastExecutorReplyId?: string | null;
  lastExecutorReplySummary?: string | null;
  /** T-619: latest re-audit outcome summary for operator inspection. */
  lastReauditSummary?: string | null;
  /** T-619: original user goal summary bound to this project, when known. */
  currentGoalSummary?: string | null;
  /** Explicit supervisory operating mode (existing goal vs general quality). */
  missionMode?: ZaicodeDirectorMissionMode;
  /** Pending non-blocking supervisory model decision, cleared on commit/reconciliation. */
  pendingSupervisoryDecision?: ZaicodeDirectorPendingDecision | null;
  /** Latest Host-validated supervisory decision from the independent Director model. */
  lastSupervisoryDecision?: ZaicodeDirectorSupervisoryDecision | null;
  /** T-687: last supervisory consult attempt for (generation, source), any outcome. */
  lastSupervisoryConsult?: ZaicodeDirectorSupervisoryConsult | null;
  /**
   * SAIHANDOFF-14 §4/§5 (T-686): the in-flight DIRECT REVIEW investigation.
   * Set when REQUEST_FOCUSED_VERIFICATION dispatches one bounded read-only
   * investigation instead of a full A3 campaign; null whenever none is open.
   */
  directorDirectReview?: {
    reviewId: string;
    jobId: string | null;
    slotLeaseId?: string | null;
    scope: string;
    sourceIdentity?: string;
    cycleKey?: string;
    startedAt: string;
  } | null;
  lastDirectReviewOutcome?: { reviewId: string; detail: string } | null;
  /** Latest admitted Host handback, including turns with no assistant message. */
  lastExecutorHandbackId?: string;
  lastExecutorHandbackAt?: string;
  lastExecutorReplyFinal?: boolean;
  lastExecutorGoalBound?: boolean;
  lastExecutorToolReceipts?: string[];
  conclusionInputKey?: string | null;
  supervisionGeneration?: number;
  detachedState?: ZaicodeAuditAutopilotState;
  /** Latest truthful executor session binding / rebinding status. */
  bindingReconciliationStatus?: ZaicodeDirectorBindingStatus | null;
  /**
   * SAIHANDOFF-6 §3 (T-686): acceptance-criteria fingerprint certified by the
   * last CLEAN_VERIFIED conclusion. A criteria change is genuine new evidence
   * that legitimately reopens verification.
   */
  conclusionCriteria?: string | null;
  /**
   * SAIHANDOFF-6 §3 (T-686): executor handback id covered by the last
   * CLEAN_VERIFIED certification. A handback that arrived afterwards is fresh
   * operator work the storm guard must not swallow.
   */
  conclusionHandbackId?: string | null;
  /**
   * SAIHANDOFF-6 §3 (T-686): how many supervisory verification proposals the
   * Host suppressed as redundant at already-converged bytes. Diagnostic only;
   * the guard itself is Host-side and never depends on model manners.
   */
  redundantAuditProposals?: number;
  /**
   * Round 2: expired supervisory waits, keyed by dependency kind+id. A legal
   * wait that outlives its per-kind deadline is voided with a consult
   * COOLDOWN backoff and counted here; three expiries on the same dependency
   * park the project BLOCKED. A settled wait does not clear the count (the
   * dependency proved it can strand the project three times), but a
   * genuinely different dependencyId starts its own count.
   */
  expiredSupervisoryWaits?: Record<string, number> | null;
  /**
   * Round 2: consecutive DIRECT REVIEW defect deliveries that were not
   * deliverable, on the same review source. Mirrors the incomplete-review
   * strikes; three consecutive park the project BLOCKED instead of
   * re-delivering the identical findings every tick.
   */
  directReviewDeliveryFailures?: number;
  directReviewDeliveryFailureSource?: string | null;
  /**
   * Round 2: durable retry budget for the `fixWithSaipen` repair path.
   * `attempts` counts consecutive no-job/never-terminal outcomes for the
   * current campaignId; `nextRetryAt` gates `repair()` so a dead fix lane
   * backs off instead of re-calling every tick. Three failures record a
   * failed observation and park BLOCKED.
   */
  repairRetry?: { campaignId: string; attempts: number; nextRetryAt: string | null } | null;
  /**
   * Round 2: consecutive audit-generation failures (`audit.generate`
   * returning null or throwing) for the current source. `nextEligibleAt`
   * is the cooldown honoured in `tryOpen`; five consecutive failures on
   * the same source park BLOCKED. Reset by any successful generation.
   */
  generationFailures?: number;
  generationFailureSource?: string | null;
  generationNextEligibleAt?: string | null;
}

/**
 * The persistent grant SAIPEN reports, recorded verbatim.
 *
 * Never fabricated: the audit engine cannot enlarge its own permissions, so an
 * absent, unverified or unmatched record covers nothing. The field names are
 * SAIPEN's own, including `scope` -- SAIPEN's `authority_until` is a closed
 * grant scope (`goal_complete` | `continuous_maintenance`), NOT an expiry
 * timestamp, and inventing a deadline here would mean enforcing a rule the
 * authority never stated.
 */
export interface ZaicodeAuditAutopilotGrant {
  authoritySource: string;
  scope: string;
  goalIngress: string;
  issuedAt: string;
  /**
   * SAIPEN's own budget-checkpoint flag. Recorded for visibility: a persistent
   * grant keeps covering continuation when this is true, which is the whole
   * point of persistence, so it is deliberately NOT a refusal here.
   */
  checkpointDue?: boolean;
}

/** SAIPEN's closed set of grant scopes. Anything else is not a grant. */
export const ZAICODE_AUDIT_AUTOPILOT_GRANT_SCOPES = [
  "goal_complete",
  "continuous_maintenance",
] as const;

export interface ZaicodeAuditAutopilotCampaign {
  directorOneshotId?: string;
  schemaVersion: typeof ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION;
  autopilotId: string;
  /** The operator Start that created this campaign. One Start, one campaign. */
  operatorActionId: string;
  mode: ZaicodeAuditAutopilotMode;
  /**
   * Only honoured in BOUNDED mode. UNTIL_CLEAN has no cycle cap on purpose:
   * the campaign stops on convergence or on no-progress, never on a round
   * number the operator did not ask for.
   */
  maxIterations: number | null;
  cleanIterationsRequired: number;
  state: ZaicodeAuditAutopilotState;
  projects: ZaicodeAuditAutopilotProject[];
  /** Frozen AI Director settings for this campaign; absent on ordinary A3 runs. */
  directorConfig?: ZaicodeDirectorConfig;
  /** Bounded active projection of recent lifecycle admissions; full history lives in append-only store log. */
  directorEvents?: ZaicodeDirectorLifecycleRecord[];
  /** Total durable lifecycle events recorded across the campaign's full history (P1). */
  directorEventsTotal?: number;
  /** Durable enforced budget counters; absent on ordinary A3 runs. */
  directorBudget?: ZaicodeDirectorBudgetState;
  /** Host-owned multiday mission policy (authority, horizon, call/cost caps, cooldown, revocation). */
  missionPolicy?: ZaicodeDirectorMissionPolicy | null;
  /** Monotonic generation incremented on config change, stop, or mission reset to fence stale inference. */
  missionGeneration?: number;
  /** Explicit campaign-level Director stop/wait reason (D5). */
  directorStopReason?: string | null;
  /**
   * SAIHANDOFF XXVI §2: the last live resource-derived capacity the Host
   * computed for ADAPTIVE admission. Null/absent means no sample yet (or not
   * adaptive), which the console must show as unmeasured rather than as a
   * configured number.
   */
  directorAdaptiveCapacity?: number | null;
  /**
   * Verified authority per workspace key. Never one grant shared across the
   * campaign: SAIPEN is asked about a directory, so an answer about project A
   * says nothing about project B, and recording it for B would be fabricating
   * permission. A project without an entry here is simply unprivileged.
   */
  grants: Record<string, ZaicodeAuditAutopilotGrant>;
  createdAt: string;
  updatedAt: string;
  /** T-619: non-destructive hide/archive marker for terminal campaigns; immutable NDJSON files stay on disk. */
  archivedAt?: string | null;
  stop: ZaicodeAuditAutopilotStop | null;
}

export interface ZaicodeAuditAutopilotProjectInput {
  workspaceKey: string;
  workspacePath: string;
  projectName: string;
  /**
   * Binding hint, not authority: the executor session the operator pinned when
   * starting from a composer ("Director here"). The campaign is born with this
   * session bound; a later admission never overrides it (it only fills a null).
   */
  executorSessionId?: string | null;
}

export interface ZaicodeAuditAutopilotCampaignInput {
  autopilotId: string;
  operatorActionId: string;
  mode: ZaicodeAuditAutopilotMode;
  maxIterations?: number | null;
  directorConfig?: ZaicodeDirectorConfig;
  projects: readonly ZaicodeAuditAutopilotProjectInput[];
  now: string;
}

export function zaicodeAuditAutopilotNewCampaign(
  input: ZaicodeAuditAutopilotCampaignInput,
): ZaicodeAuditAutopilotCampaign {
  const bounded = input.mode === "BOUNDED";
  const requested = input.maxIterations ?? null;
  return {
    schemaVersion: ZAICODE_AUDIT_AUTOPILOT_SCHEMA_VERSION,
    autopilotId: input.autopilotId,
    operatorActionId: input.operatorActionId,
    mode: input.mode,
    // A bounded run without a real bound would silently become until-clean.
    maxIterations: bounded
      ? Number.isInteger(requested) && (requested as number) > 0
        ? (requested as number)
        : 1
      : null,
    cleanIterationsRequired: ZAICODE_AUDIT_AUTOPILOT_CLEAN_ITERATIONS,
    ...(input.directorConfig
      ? { directorConfig: cloneZaicodeDirectorConfig(input.directorConfig) }
      : {}),
    state: "RUNNING",
    projects: input.projects.map((project) => ({
      workspaceKey: project.workspaceKey,
      workspacePath: project.workspacePath,
      projectName: project.projectName,
      state: "RUNNING",
      iteration: 0,
      campaignId: null,
      runId: null,
      sourceIdentity: null,
      executorWait: null,
      consecutiveClean: 0,
      lastOpenFindingFingerprint: null,
      repeatedFindingStreak: 0,
      iterations: [],
      directReviewPasses: [],
      findings: [],
      stop: null,
      ...(input.directorConfig?.enabled
        ? {
            directorLifecycle: {
              stage: "INITIALIZING" as const,
              detail: "Campaign admitted; starting initial project inspection",
              updatedAt: input.now,
              nextAction: "Resolve executor session and verify source identity",
            },
          }
        : {}),
      ...(project.executorSessionId
        ? {
            lastExecutorSessionId: project.executorSessionId,
            bindingReconciliationStatus: {
              status: "BOUND_CANDIDATE",
              sessionId: project.executorSessionId,
              previousSessionId: null,
              reason:
                "pinned executor session hint from composer start — awaiting canonical Host validation",
              at: input.now,
            },
          }
        : {}),
    })),
    grants: {},
    createdAt: input.now,
    updatedAt: input.now,
    stop: null,
  };
}

export function zaicodeAuditAutopilotProject(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
): ZaicodeAuditAutopilotProject | null {
  return campaign.projects.find((project) => project.workspaceKey === workspaceKey) ?? null;
}

/** Every finding the campaign has not proven closed, across every iteration. */
export function zaicodeAuditAutopilotOpenFindings(
  project: ZaicodeAuditAutopilotProject,
): ZaicodeAuditAutopilotFinding[] {
  return project.findings.filter((entry) => !entry.resolved);
}

/**
 * Why this campaign may not work a project another campaign is already working.
 *
 * The store serializes writes per campaign, which cannot see a second campaign
 * holding the same workspace. Two campaigns repairing one tree would interleave
 * their edits and each reads the other's half-finished revision as drift, so the
 * claim is checked across campaigns before any plan or repair is dispatched.
 *
 * A campaign that has stopped, converged or failed its project holds nothing:
 * its claim would otherwise block the workspace forever. A PAUSED campaign is
 * different and still holds its claim, because its open iteration is intact and
 * resuming would put it back to work on this very revision.
 */
export function zaicodeAuditAutopilotWorkspaceConflict(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  others: readonly ZaicodeAuditAutopilotCampaign[],
): ZaicodeAuditAutopilotCampaign | null {
  for (const other of others) {
    if (other.autopilotId === campaign.autopilotId) continue;
    if (other.state !== "RUNNING" && other.state !== "PAUSED" && other.state !== "WAITING_EXECUTOR")
      continue;
    const rival = zaicodeAuditAutopilotProject(other, workspaceKey);
    if (!rival) continue;
    // The project's own state is what decides: a project already converged,
    // blocked or stopped inside a live campaign is not holding anything.
    if (!zaicodeAuditAutopilotHoldsWorkspace(rival.state)) continue;
    return other;
  }
  return null;
}

/**
 * The open set's identity, for the no-progress guard. FNV-1a over sorted ids:
 * this runs in a decision path and must be cheap and synchronous; the value is
 * an equality witness, not a security claim.
 */
export function zaicodeAuditAutopilotFindingsFingerprint(
  findings: readonly { id: string }[],
): string {
  const canonical = findings
    .map((finding) => finding.id)
    .sort()
    .join(",");
  let hash = 0xcbf29ce484222325;
  for (let index = 0; index < canonical.length; index += 1) {
    hash ^= canonical.charCodeAt(index);
    hash = Math.imul(hash, 0x100000001b3);
  }
  return `fnv1a64:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export interface ZaicodeAuditAutopilotAdmitInput {
  workspaceKey: string;
  campaignId: string;
  runId: string;
  sourceIdentity: string;
  at: string;
}

export interface ZaicodeAuditAutopilotAdmitResult {
  admitted: boolean;
  code: ZaicodeAuditAutopilotCode;
  reason: string;
  iteration: number;
}

export interface ZaicodeAuditAutopilotObservation {
  workspaceKey: string;
  /** The Quick3 campaign the observation is about; must be the open one. */
  campaignId: string;
  runId: string;
  /** Saved wave artifact digests, keyed by wave id. */
  waveArtifacts: Readonly<Record<string, string>>;
  combinedSha256: string | null;
  /** The source revision observed when the iteration finished. */
  sourceIdentity: string;
  /** Validated findings this iteration's own artifacts filed. */
  findings: readonly ZaicodeAuditAutopilotFoundFinding[];
  /**
   * Findings a verification proved gone, by id. Closure is an explicit claim
   * with evidence behind it; a finding merely absent from a later audit stays
   * open, because silence is not repair.
   */
  resolvedFindingIds?: readonly string[];
  /**
   * The remediation this iteration dispatched, once its job reached a terminal
   * state. `applied` says the implementer finished and the sources moved; it
   * does NOT say the finding is gone. Only the next audit can show that, which
   * is why an applied repair still forces a fresh full audit.
   */
  remediation: { jobIds: readonly string[]; applied: boolean } | null;
  /** Set when the iteration failed before producing trustworthy artifacts. */
  failure?: string | null;
  at: string;
}

export interface ZaicodeAuditAutopilotDecision {
  /** False means nothing changed: a replay, or an input the parent refuses. */
  recorded: boolean;
  /** The project state after the call. */
  state: ZaicodeAuditAutopilotState;
  campaignState: ZaicodeAuditAutopilotState;
  code: ZaicodeAuditAutopilotCode;
  reason: string;
  /** Whether a NEW iteration may be dispatched right now. */
  dispatchNext: boolean;
}

// ---------------------------------------------------------------------------
// Campaign lifecycle
// ---------------------------------------------------------------------------

export function zaicodeAuditAutopilotRollUp(
  campaign: ZaicodeAuditAutopilotCampaign,
  at: string,
): ZaicodeAuditAutopilotState {
  if (campaign.state === "STOPPED" || campaign.state === "PAUSED") return campaign.state;
  const states = campaign.projects.map((project) => project.state);
  let next: ZaicodeAuditAutopilotState;
  if (states.length === 0) next = "STOPPED";
  else if (states.some((state) => state === "RUNNING")) next = "RUNNING";
  else if (states.some((state) => state === "RE_AUDITING")) next = "RE_AUDITING";
  else if (states.some((state) => state === "PUBLISHING")) next = "PUBLISHING";
  else if (states.every((state) => state === "CLEAN_VERIFIED")) next = "CLEAN_VERIFIED";
  else if (states.every((state) => state === "QUIESCENT")) next = "QUIESCENT";
  // A wait is live work: the campaign still owns its projects and something
  // outside it is expected to move them. Calling that "RUNNING" would be a lie
  // about this campaign's own activity, so it keeps its own campaign-level
  // state and still counts as unfinished.
  //
  // Order matters and it is not cosmetic (T-686). A live WAITING_EXECUTOR is a
  // healthy project whose next observation is already due; a sibling's
  // WAITING_AUTHORIZATION, NO_PROGRESS or BLOCKED is a fact about THAT sibling.
  // Ranking the sibling facts first let one authority-blocked project relabel a
  // whole campaign and -- through the old `watchable` gate -- stop the healthy
  // one from ever being observed. Real work outranks a neighbour's park.
  else if (states.some((state) => state === "WAITING_EXECUTOR")) next = "WAITING_EXECUTOR";
  else if (states.some((state) => state === "WAITING_AUTHORIZATION"))
    next = "WAITING_AUTHORIZATION";
  else if (states.some((state) => state === "NO_PROGRESS")) next = "NO_PROGRESS";
  else if (states.some((state) => state === "BLOCKED")) next = "BLOCKED";
  else if (
    states.every(
      (state) => state === "STOPPED" || state === "CLEAN_VERIFIED" || state === "QUIESCENT",
    )
  )
    next = "STOPPED";
  else next = "RUNNING";
  campaign.state = next;
  campaign.updatedAt = at;
  return next;
}

/** Projects whose next iteration may be dispatched right now. */
export function zaicodeAuditAutopilotRunnable(
  campaign: ZaicodeAuditAutopilotCampaign,
): ZaicodeAuditAutopilotProject[] {
  if (campaign.state !== "RUNNING") return [];
  return campaign.projects.filter(
    (project) => project.state === "RUNNING" && project.campaignId === null,
  );
}

/**
 * Projects a tick must look at.
 *
 * Both halves matter: a RUNNING project needs either a fresh iteration opened or
 * its open one observed, and a WAITING_EXECUTOR project needs the published
 * layer read. This is the single declaration of that set -- a driver that grew
 * its own list would be a second source of truth about who is still live.
 */
export function zaicodeAuditAutopilotWatchable(
  campaign: ZaicodeAuditAutopilotCampaign,
): ZaicodeAuditAutopilotProject[] {
  // Only a genuine campaign-wide boundary closes this set: an operator Stop, an
  // operator Pause, or a converged quiescent campaign. `WAITING_AUTHORIZATION`
  // is an AGGREGATE label derived from one project's need (see roll-up above),
  // so treating it as a campaign-wide stop let one authority-blocked sibling
  // silence the observation of a healthy executor wait (T-686, F14/F32).
  // Authority stays per-project: the blocked project is simply not in this set.
  if (campaign.state === "STOPPED" || campaign.state === "PAUSED" || campaign.state === "QUIESCENT")
    return [];
  return campaign.projects.filter(
    (project) =>
      // SAIHANDOFF §4: an explicit project-local OFF (composer "Director here"
      // on a multi-project campaign) is a supervisory boundary for that one
      // project. Late executor completions must not reopen stopped supervision,
      // so a detached project is not watchable even while its campaign runs on.
      project.autopilotEnabled !== false &&
      (project.state === "RUNNING" ||
        project.state === "RE_AUDITING" ||
        project.state === "PUBLISHING" ||
        (project.state === "WAITING_EXECUTOR" && project.executorWait !== null)),
  );
}

/**
 * Single authoritative recovery-wakeup eligibility policy shared by the Host
 * heartbeat and startup reconciliation (SAIHANDOFF §10).
 *
 * Covers every recoverable state without busy polling:
 * - active executor wait (`WAITING_EXECUTOR` with `executorWait`)
 * - `PUBLISHING`, `RE_AUDITING`, `WAITING_AUTHORIZATION`
 * - `RUNNING` with an open audit iteration OR between iterations (`campaignId === null`),
 *   including `WAITING_FOR_AUDIT_SLOT`
 * - `BLOCKED` with `stop.code === "AUDIT_INCOMPLETE"` (automatic rejected-report recovery)
 * - `BLOCKED` with `stop.code === "SOURCE_DRIFT"` (automatic recovery: the next audit
 *   runs on the new source generation; the drifted iteration is already closed)
 * - `BLOCKED` with `stop.code === "REMEDIATION_UNVERIFIED"` (automatic recovery when
 *   trusted verification arrives after the conclusion was evaluated; the
 *   re-evaluation reads durable receipts and spends no model calls)
 * - pending feedback retry whose cooldown (`nextRetryAt`) has elapsed
 * - pending supervisory decision reconciliation
 * - mission policy cooldown whose `nextEligibleAt` has elapsed
 *
 * Never wakes an explicitly `PAUSED`, `STOPPED`, or revoked campaign.
 */
export function zaicodeAuditAutopilotNeedsWakeup(
  campaign: Pick<
    ZaicodeAuditAutopilotCampaign,
    "state" | "projects" | "missionPolicy" | "directorConfig"
  >,
  nowIso: string = new Date().toISOString(),
): boolean {
  if (campaign.state === "PAUSED" || campaign.state === "STOPPED") return false;
  if (campaign.missionPolicy?.revokedAt) return false;
  const nowMs = Date.parse(nowIso);
  // If mission policy is in an active provider cooldown whose deadline has not
  // elapsed yet, wait durably without spinning.
  const nextEligible = campaign.missionPolicy?.nextEligibleAt;
  if (nextEligible) {
    const eligibleMs = Date.parse(nextEligible);
    if (Number.isFinite(eligibleMs) && Number.isFinite(nowMs) && nowMs < eligibleMs) {
      // Only zero-model-call observations proceed during provider cooldown:
      // executor waits and late-verification recovery both read durable facts.
      return campaign.projects.some(
        (project) =>
          (project.state === "WAITING_EXECUTOR" && project.executorWait !== null) ||
          (project.state === "BLOCKED" &&
            (project.stop?.code === "REMEDIATION_UNVERIFIED" ||
              project.stop?.code === "SOURCE_DRIFT")),
      );
    }
  }
  return campaign.projects.some((project) => {
    if (project.autopilotEnabled === false) return false;
    if (project.state === "WAITING_EXECUTOR" && project.executorWait !== null) return true;
    if (project.state === "PUBLISHING" || project.state === "RE_AUDITING") return true;
    if (project.state === "WAITING_AUTHORIZATION") return true;
    const consult = project.lastSupervisoryConsult;
    if (
      project.state === "RUNNING" &&
      project.campaignId === null &&
      !project.pendingSupervisoryDecision &&
      consult
    ) {
      if (consult.nextEligibleAt && Date.parse(consult.nextEligibleAt) > nowMs) return false;
      // A RESOURCE_REFUSED consult with no eligibility time is a legacy or
      // producer-unknown refusal. The tick re-stamps it with a bounded retry
      // (60s like the sibling COOLDOWN paths), so the heartbeat must still
      // wake once to let that stamp land -- never park on it forever.
      if (consult.outcome === "RESOURCE_REFUSED" && !consult.nextEligibleAt) {
        const refusedAt = Date.parse(consult.at);
        if (!Number.isFinite(refusedAt) || nowMs < refusedAt + 60_000) return false;
      }
    }
    if (
      project.state === "RUNNING" &&
      (typeof project.campaignId === "string" ||
        project.campaignId === null ||
        project.directorStopReason === "WAITING_FOR_AUDIT_SLOT" ||
        project.directorStopReason === "WAITING_RESOURCE")
    ) {
      return true;
    }
    if (
      project.state === "BLOCKED" &&
      (project.stop?.code === "AUDIT_INCOMPLETE" ||
        project.stop?.code === "SOURCE_DRIFT" ||
        project.stop?.code === "REMEDIATION_UNVERIFIED")
    )
      return true;
    if (project.pendingSupervisoryDecision) return true;
    const retry = project.pendingFeedbackRetry;
    if (retry && !retry.disabled) {
      if (!retry.nextRetryAt) return true;
      const dueMs = Date.parse(retry.nextRetryAt);
      if (!Number.isFinite(dueMs) || !Number.isFinite(nowMs) || nowMs >= dueMs) return true;
    }
    // A dormant Director project re-observes its source on a bounded cadence.
    // Without this a clean or parked verdict would outlive the bytes it covered.
    if (
      campaign.directorConfig?.enabled === true &&
      zaicodeAuditAutopilotSourceWatchDue(project, nowIso)
    ) {
      return true;
    }
    return false;
  });
}

/**
 * Pause the whole campaign. A paused campaign dispatches nothing.
 *
 * A campaign waiting on an executor is pausable too: the operator must be able
 * to park a campaign whose repairs somebody else is running, without first
 * waiting for that executor to finish.
 */
export function zaicodeAuditAutopilotPause(
  campaign: ZaicodeAuditAutopilotCampaign,
  at: string,
): boolean {
  if (
    campaign.state !== "RUNNING" &&
    campaign.state !== "WAITING_EXECUTOR" &&
    campaign.state !== "RE_AUDITING" &&
    campaign.state !== "PUBLISHING" &&
    campaign.state !== "QUIESCENT" &&
    campaign.state !== "WAITING_AUTHORIZATION"
  ) {
    return false;
  }
  campaign.state = "PAUSED";
  campaign.updatedAt = at;
  return true;
}

/**
 * Resume a paused campaign. It returns to RUNNING only while some project can
 * still make progress; a campaign paused after convergence stays converged.
 */
export function zaicodeAuditAutopilotResume(
  campaign: ZaicodeAuditAutopilotCampaign,
  at: string,
): boolean {
  if (campaign.state !== "PAUSED") return false;
  campaign.state = "RUNNING";
  zaicodeAuditAutopilotRollUp(campaign, at);
  return true;
}

/**
 * Stop the whole campaign for good. Individual project states are preserved.
 *
 * A project waiting on an executor is stopped as well. Its wait record stays on
 * the project -- it names what was published -- but the campaign is over, and
 * the heartbeat skips stopped campaigns, so the layer is never observed again.
 */
export function zaicodeAuditAutopilotStop(
  campaign: ZaicodeAuditAutopilotCampaign,
  at: string,
  reason: string,
): boolean {
  if (campaign.state === "STOPPED") return false;
  campaign.state = "STOPPED";
  campaign.stop = { by: "operator", code: null, reason, at };
  for (const project of campaign.projects) {
    if (
      [
        "RUNNING",
        "PAUSED",
        "WAITING_EXECUTOR",
        "RE_AUDITING",
        "PUBLISHING",
        "QUIESCENT",
        "WAITING_AUTHORIZATION",
        "BLOCKED",
        "NO_PROGRESS",
      ].includes(project.state)
    ) {
      project.state = "STOPPED";
      project.stop = { by: "operator", code: null, reason, at };
      // T-619: stopping a campaign closes any open iteration so historical
      // stopped campaigns never keep showing stale "open" iterations.
      for (const iter of project.iterations) {
        if (iter.outcome === "open") {
          iter.outcome = "failed";
          iter.completedAt = at;
          iter.failure = reason;
        }
      }
      project.campaignId = null;
      project.runId = null;
    }
  }
  campaign.updatedAt = at;
  return true;
}

/**
 * Whether the recorded grant covers this project. Purely a read: an absent or
 * unmatched grant covers nothing, and no caller may treat this answer as
 * permission to widen a scope.
 *
 * There is no expiry check because SAIPEN's grant carries a SCOPE, not a
 * deadline. Standing authority ends by SAIPEN no longer verifying it, which the
 * reader reports as no grant at all -- not by a clock this module invented.
 */
export function zaicodeAuditAutopilotGrantCovers(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
): { covered: boolean; reason: string } {
  if (!zaicodeAuditAutopilotProject(campaign, workspaceKey)) {
    return { covered: false, reason: "no such project in this campaign" };
  }
  // Read defensively: this record comes from disk, so `grants` may be absent in
  // a file written before authority became per-project. An absent map means no
  // project is covered, which fails closed instead of throwing inside repair.
  const grant = (campaign.grants ?? {})[workspaceKey];
  if (!grant) return { covered: false, reason: "this campaign recorded no persistent grant" };
  if (!/^goal-[0-9a-f]{16}$/.test(grant.goalIngress)) {
    return { covered: false, reason: "the recorded grant carries no valid goal ingress" };
  }
  if (!/^(?:E|SRC)-0*[1-9][0-9]*$/.test(grant.authoritySource)) {
    return {
      covered: false,
      reason: `the recorded authority source ${grant.authoritySource || "(none)"} is not an event id`,
    };
  }
  if (!(ZAICODE_AUDIT_AUTOPILOT_GRANT_SCOPES as readonly string[]).includes(grant.scope)) {
    // SAIPEN has exactly two grant scopes. Anything else is a value this module
    // does not understand, which cannot be read as permission.
    return {
      covered: false,
      reason: `the recorded grant scope ${grant.scope || "(none)"} is not a SAIPEN grant scope`,
    };
  }
  return { covered: true, reason: `covered by ${grant.authoritySource} (${grant.scope})` };
}

// ---------------------------------------------------------------------------
// Brick A (G2) — Authoritative A3 Autopilot Precedence Policy
// ---------------------------------------------------------------------------

export type ZaicodeAuditAutopilotPrecedenceLevel =
  | "GLOBAL_STOP"
  | "PROJECT_OFF"
  | "MANUAL_PAUSE"
  | "AUTHORIZATION_REQUIRED"
  | "PROVIDER_UNAVAILABLE"
  | "AUTOPILOT_ON"
  | "AUTOMATIC_SCHEDULING";

export interface ZaicodeA3AutopilotPolicyInput {
  globalStop?: boolean;
  projectEnabled?: boolean;
  manualPause?: boolean;
  saipenAuthorized?: boolean;
  providerAvailable?: boolean;
}

export interface ZaicodeA3AutopilotEffectiveStatus {
  enabled: boolean;
  precedence: ZaicodeAuditAutopilotPrecedenceLevel;
  effectiveStatus:
    | "STOPPED"
    | "DISABLED"
    | "PAUSED"
    | "WAITING_AUTHORIZATION"
    | "BLOCKED_PROVIDER"
    | "RUNNING"
    | "SCHEDULED";
  reason: string;
}

/**
 * Deterministic 7-level precedence contract for A3 Autopilot (Brick A / G2):
 * 1. Emergency/global Stop.
 * 2. Explicit project A3 OFF.
 * 3. Explicit manual Pause.
 * 4. Canonical SAIPEN authorization and Work ownership.
 * 5. Resource/provider availability.
 * 6. Project A3 ON.
 * 7. Automatic scheduling.
 */
export function evaluateA3AutopilotPrecedence(
  input: ZaicodeA3AutopilotPolicyInput,
): ZaicodeA3AutopilotEffectiveStatus {
  if (input.globalStop) {
    return {
      enabled: false,
      precedence: "GLOBAL_STOP",
      effectiveStatus: "STOPPED",
      reason: "Emergency/global Stop is active",
    };
  }
  if (input.projectEnabled === false) {
    return {
      enabled: false,
      precedence: "PROJECT_OFF",
      effectiveStatus: "DISABLED",
      reason: "A3 Autopilot is explicitly OFF for this project",
    };
  }
  if (input.manualPause) {
    return {
      enabled: true,
      precedence: "MANUAL_PAUSE",
      effectiveStatus: "PAUSED",
      reason: "A3 Autopilot is manually paused",
    };
  }
  if (!input.saipenAuthorized) {
    return {
      enabled: true,
      precedence: "AUTHORIZATION_REQUIRED",
      effectiveStatus: "WAITING_AUTHORIZATION",
      reason: "Canonical SAIPEN authorization is required before autonomous execution",
    };
  }
  if (input.providerAvailable === false) {
    return {
      enabled: true,
      precedence: "PROVIDER_UNAVAILABLE",
      effectiveStatus: "BLOCKED_PROVIDER",
      reason: "Required model provider is unavailable",
    };
  }
  if (input.projectEnabled) {
    return {
      enabled: true,
      precedence: "AUTOPILOT_ON",
      effectiveStatus: "RUNNING",
      reason: "A3 Autopilot is enabled and authorized",
    };
  }
  return {
    enabled: true,
    precedence: "AUTOMATIC_SCHEDULING",
    effectiveStatus: "SCHEDULED",
    reason: "A3 Autopilot automatic scheduling is active",
  };
}

// ---------------------------------------------------------------------------
// Brick C (G5) — Lifecycle Vocabulary Transitions
// ---------------------------------------------------------------------------

export const ZAICODE_AUDIT_AUTOPILOT_ALLOWED_TRANSITIONS: Readonly<
  Record<ZaicodeAuditAutopilotState, readonly ZaicodeAuditAutopilotState[]>
> = {
  RUNNING: [
    "PUBLISHING",
    "WAITING_EXECUTOR",
    "PAUSED",
    "STOPPED",
    "CLEAN_VERIFIED",
    "QUIESCENT",
    "NO_PROGRESS",
    "BLOCKED",
    "WAITING_AUTHORIZATION",
  ],
  PUBLISHING: ["WAITING_EXECUTOR", "BLOCKED", "PAUSED", "STOPPED"],
  WAITING_EXECUTOR: ["RE_AUDITING", "RUNNING", "BLOCKED", "PAUSED", "STOPPED"],
  RE_AUDITING: [
    "RUNNING",
    "PUBLISHING",
    "WAITING_EXECUTOR",
    "CLEAN_VERIFIED",
    "QUIESCENT",
    "NO_PROGRESS",
    "BLOCKED",
    "PAUSED",
    "STOPPED",
  ],
  QUIESCENT: ["RE_AUDITING", "RUNNING", "PAUSED", "STOPPED"],
  WAITING_AUTHORIZATION: ["RUNNING", "PAUSED", "STOPPED", "BLOCKED"],
  PAUSED: ["RUNNING", "RE_AUDITING", "WAITING_EXECUTOR", "PUBLISHING", "QUIESCENT", "STOPPED"],
  CLEAN_VERIFIED: ["QUIESCENT", "RE_AUDITING", "RUNNING", "STOPPED", "BLOCKED"],
  NO_PROGRESS: ["RUNNING", "STOPPED"],
  BLOCKED: ["RUNNING", "STOPPED", "CLEAN_VERIFIED"],
  STOPPED: [],
};

export function zaicodeAuditAutopilotCanTransition(
  from: ZaicodeAuditAutopilotState,
  to: ZaicodeAuditAutopilotState,
): boolean {
  if (from === to) return true;
  return (ZAICODE_AUDIT_AUTOPILOT_ALLOWED_TRANSITIONS[from] ?? []).includes(to);
}

export function zaicodeAuditAutopilotBeginPublishing(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  at: string,
): boolean {
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  if (!project || (project.state !== "RUNNING" && project.state !== "RE_AUDITING")) return false;
  project.state = "PUBLISHING";
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return true;
}

export function zaicodeAuditAutopilotBeginReaudit(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  at: string,
): boolean {
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  if (
    !project ||
    (project.state !== "WAITING_EXECUTOR" &&
      project.state !== "RUNNING" &&
      project.state !== "QUIESCENT")
  ) {
    return false;
  }
  project.state = "RE_AUDITING";
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return true;
}

export function zaicodeAuditAutopilotEnterQuiescent(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  at: string,
  reason = "no current verified actionable work; campaign quiescent",
): boolean {
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  if (!project) return false;
  if (project.state !== "CLEAN_VERIFIED" && project.state !== "RUNNING") return false;
  if (campaign.directorConfig?.enabled && project.directorConclusionStatus !== "CLEAN_VERIFIED")
    return false;
  project.state = "QUIESCENT";
  project.stop = { by: "converged", code: "QUIESCENT_VERIFIED", reason, at };
  project.watchedSourceIdentity ??=
    project.sourceIdentity ??
    project.iterations.at(-1)?.completedSourceIdentity ??
    project.iterations.at(-1)?.sourceIdentity ??
    null;
  project.lastSourceWatchAt = null;
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return true;
}
