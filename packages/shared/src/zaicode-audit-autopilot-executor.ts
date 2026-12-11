import type {
  ZaicodeAuditAutopilotFinding,
  ZaicodeAuditAutopilotFoundFinding,
  ZaicodeAuditAutopilotProject,
} from "./zaicode-audit-autopilot.js";
import { zaicodeAuditAutopilotFindingId } from "./zaicode-audit-autopilot.js";

/**
 * The wait between "our audit published its findings" and "the executor that
 * owns them has finished".
 *
 * T-430 established that a published audit belongs to SAIPEN: ZAICODE is not
 * allowed to become a second implementer of the same findings, and it cannot
 * verify another harness's edit. The consequence that was left open is the one
 * that matters for an unattended campaign -- parking there means the campaign
 * stops after its FIRST audit and never loops. So the wait is a durable state
 * of its own: the project keeps its claim on the workspace, dispatches nothing,
 * and answers "may I start the next audit?" only from what the owner reports.
 *
 * Everything here is a pure function over recorded facts. The reader of the
 * inbox lives in the service; this file decides what its answer means.
 */

/** What the owning executor reports about one published layer. */
export type ZaicodeAuditAutopilotExecutorPhase =
  /** The owner has not picked the audit up yet. */
  | "pending"
  /** The owner admitted it as Work and is working. */
  | "working"
  /** The owner closed it. This is the only phase that ends the wait. */
  | "closed"
  /** The report could not be obtained. Not a verdict. */
  | "unknown";

export interface ZaicodeAuditAutopilotAwait {
  /** The iteration whose findings were published. */
  iteration: number;
  /** The published artifact's project-relative path, from the delivery receipt. */
  layerRel: string;
  /** The artifact digest the delivery proved. */
  layerSha256: string;
  /** The Work the owner linked, once it links one. */
  workRef: string | null;
  /** The source revision the audit ran against; the repair must move it. */
  auditedSourceIdentity: string;
  since: string;
  lastCheckAt: string;
  /** Bounded observation count, recorded so a stuck wait is visible. */
  checks: number;
  /**
   * How many consecutive checks reported the owner unreachable. Kept apart
   * from `checks` because "SAIPEN did not answer" and "SAIPEN is still
   * working" are different facts and must not be blended into one counter.
   */
  unanswered: number;
}

export interface ZaicodeAuditAutopilotExecutorObservation {
  phase: ZaicodeAuditAutopilotExecutorPhase;
  /** The source revision on disk now. Never the audited one. */
  sourceIdentity: string;
  /** The owner's own words about the layer, or why it could not be read. */
  detail: string;
  at: string;
  /**
   * True only when objective evidence classifies the closure as a legitimate
   * diagnostic, configuration, artifact or evidence-only resolution that
   * intentionally required no tracked source mutation.
   */
  diagnosticNoChange?: boolean;
  /** True when the source identity itself could not be computed cleanly. */
  sourceIdentityUnavailable?: boolean;
}

export interface ZaicodeAuditAutopilotExecutorOutcome {
  /** False while the wait continues: the caller records and dispatches nothing. */
  closed: boolean;
  code:
    | "EXECUTOR_WORKING"
    | "EXECUTOR_UNREACHABLE"
    | "EXECUTOR_CLOSED"
    | "EXECUTOR_NO_SOURCE_CHANGE"
    | "EXECUTOR_DIAGNOSTIC_NO_CHANGE";
  reason: string;
  /** True only when the wait ended AND the bytes moved (or legitimate diagnostic closure settled). */
  dispatchNext: boolean;
}

/**
 * Whether an observed phase ends the wait.
 *
 * Only `closed` does. `pending` and `working` are the owner doing its job, and
 * `unknown` is the ABSENCE of an answer -- treating either as closure would let
 * a failing launcher invent a repair, which is the exact inference this whole
 * design refuses.
 */
export function zaicodeAuditAutopilotExecutorClosed(
  phase: ZaicodeAuditAutopilotExecutorPhase,
): boolean {
  return phase === "closed";
}

/**
 * Decide what one observation means for an awaited iteration.
 *
 * The drift check is the load-bearing part. A closed Work is a claim that the
 * repair happened; the bytes are the proof. If the tree still sits at the
 * audited revision, the owner either changed nothing or changed something it
 * has not saved, and re-auditing those identical bytes would be a free pass:
 * the next audit would either re-report the same findings (no-progress) or, if
 * the auditor happened to word them differently, look like progress that was
 * never made. So an unmoved tree is a named outcome, never a clean iteration.
 */
export function zaicodeAuditAutopilotExecutorOutcome(
  await_: Pick<ZaicodeAuditAutopilotAwait, "auditedSourceIdentity" | "layerRel">,
  observation: ZaicodeAuditAutopilotExecutorObservation,
): ZaicodeAuditAutopilotExecutorOutcome {
  if (observation.phase === "unknown") {
    return {
      closed: false,
      code: "EXECUTOR_UNREACHABLE",
      reason: `could not read the owner's state for ${await_.layerRel}: ${observation.detail}`,
      dispatchNext: false,
    };
  }
  if (!zaicodeAuditAutopilotExecutorClosed(observation.phase)) {
    return {
      closed: false,
      code: "EXECUTOR_WORKING",
      reason:
        observation.phase === "pending"
          ? `${await_.layerRel} is published but not picked up yet`
          : `${await_.layerRel} is owned and being worked (${observation.detail})`,
      dispatchNext: false,
    };
  }
  if (observation.sourceIdentityUnavailable || !observation.sourceIdentity || observation.sourceIdentity === "unknown") {
    return {
      closed: false,
      code: "EXECUTOR_UNREACHABLE",
      reason: `source identity is unavailable for ${await_.layerRel}; reconciliation required before judging closure`,
      dispatchNext: false,
    };
  }
  if (observation.sourceIdentity === await_.auditedSourceIdentity) {
    if (observation.diagnosticNoChange === true) {
      return {
        closed: true,
        code: "EXECUTOR_DIAGNOSTIC_NO_CHANGE",
        reason: `${await_.layerRel} closed with verified diagnostic/evidence-only resolution on ${await_.auditedSourceIdentity}`,
        dispatchNext: true,
      };
    }
    return {
      closed: true,
      code: "EXECUTOR_NO_SOURCE_CHANGE",
      reason:
        `the owner closed ${await_.layerRel} but the source is still ${await_.auditedSourceIdentity}; ` +
        "re-auditing identical bytes would prove nothing",
      dispatchNext: false,
    };
  }
  return {
    closed: true,
    code: "EXECUTOR_CLOSED",
    reason: `${await_.layerRel} is closed and the source moved to ${observation.sourceIdentity}`,
    dispatchNext: true,
  };
}

/**
 * Fold an iteration's validated findings into the cross-iteration ledger.
 *
 * Findings stay open until verified and reopen on a new verified sighting.
 */
export function zaicodeAuditAutopilotMergeFindings(
  project: ZaicodeAuditAutopilotProject,
  iteration: number,
  incoming: readonly ZaicodeAuditAutopilotFoundFinding[],
): void {
  const byId = new Map(project.findings.map((entry) => [entry.id, entry]));
  for (const finding of incoming) {
    const id = finding.id ?? zaicodeAuditAutopilotFindingId(finding.waveId, finding.ticket);
    const existing = byId.get(id);
    if (!existing) {
      const entry: ZaicodeAuditAutopilotFinding = {
        id,
        waveId: finding.waveId,
        ticket: finding.ticket,
        firstIteration: iteration,
        lastIteration: iteration,
        attempts: 0,
        resolution: null,
        resolved: false,
      };
      project.findings.push(entry);
      byId.set(id, entry);
      continue;
    }
    existing.ticket = finding.ticket;
    existing.lastIteration = iteration;
    if (existing.resolved) {
      existing.resolved = false;
      existing.resolution = null;
      existing.directVerification = undefined;
    }
  }
}

/**
 * Record one observation of an awaited layer, without deciding its meaning.
 *
 * Separate from {@link zaicodeAuditAutopilotExecutorOutcome} on purpose: the
 * counters are evidence that the campaign is still looking, and they must be
 * persisted even on a pass that ends the wait, or the operator's view of "how
 * long was this blocked" would lose its last entry.
 */
export function zaicodeAuditAutopilotAwaitAfterObservation(
  before: ZaicodeAuditAutopilotAwait,
  observation: ZaicodeAuditAutopilotExecutorObservation,
  workRef: string | null,
): ZaicodeAuditAutopilotAwait {
  return {
    ...before,
    workRef: workRef ?? before.workRef,
    lastCheckAt: observation.at,
    checks: before.checks + 1,
    unanswered: observation.phase === "unknown" ? before.unanswered + 1 : 0,
  };
}
