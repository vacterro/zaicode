import {
  zaicodeAuditAutopilotFindingId,
  zaicodeAuditAutopilotProject,
  zaicodeAuditAutopilotRollUp,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotCode,
  type ZaicodeAuditAutopilotDecision,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
} from "./zaicode-audit-autopilot.js";
import {
  zaicodeAuditAutopilotAwaitAfterObservation,
  zaicodeAuditAutopilotExecutorOutcome,
  zaicodeAuditAutopilotMergeFindings,
  type ZaicodeAuditAutopilotAwait,
  type ZaicodeAuditAutopilotExecutorObservation,
} from "./zaicode-audit-autopilot-executor.js";
import { zaicodeAuditAutopilotClosesOnReaudit } from "./zaicode-audit-autopilot-transitions.js";
import {
  ZAICODE_AUDIT_NO_CHANGE_RECOVERY_LIMIT,
  zaicodeAuditNoSourceChangeDirective,
} from "./zaicode-audit-strategy.js";

/**
 * The transitions for an iteration whose repair belongs to another executor.
 *
 * Two facts decide everything here, and they are deliberately not merged:
 *
 *   - the AUDIT is finished and successful, so its findings are recorded and
 *     the iteration closes as `findings`;
 *   - the REPAIR is somebody else's Work, so this campaign cannot close a
 *     finding, cannot call the tree clean, and cannot start the next audit
 *     until the bytes actually move.
 *
 * Keeping them apart is what makes the wait honest. A campaign that recorded
 * the iteration as clean would converge on an audit it never verified; one that
 * recorded it as failed would throw away a perfectly good audit.
 */

/**
 * Close the open iteration as DELEGATED and enter the durable wait.
 *
 * `layerRel` and `layerSha256` must be the delivery receipt's own values: they
 * name the exact bytes this campaign is waiting on, so the observation pass can
 * never pick up a different layer that happens to be in the same inbox.
 */
export function zaicodeAuditAutopilotDeferToExecutor(
  campaign: ZaicodeAuditAutopilotCampaign,
  observation: ZaicodeAuditAutopilotObservation,
  layer: { rel: string; sha256: string },
  workRef: string | null,
): ZaicodeAuditAutopilotDecision {
  const project = zaicodeAuditAutopilotProject(campaign, observation.workspaceKey);
  if (!project) return refusal(campaign, project, "PROJECT_UNKNOWN", "no such project in this campaign");
  if (project.state !== "RUNNING") {
    return refusal(campaign, project, "CAMPAIGN_NOT_RUNNING", `this project's campaign is ${project.state}`);
  }
  const open = project.iterations.at(-1);
  if (!open || open.outcome !== "open") {
    return refusal(campaign, project, "ALREADY_RECORDED", "this project has no open iteration to record");
  }
  if (open.campaignId !== observation.campaignId || open.runId !== observation.runId) {
    return refusal(campaign, project, "ITERATION_UNKNOWN", "the observation does not belong to the open iteration");
  }

  open.waveArtifacts = { ...observation.waveArtifacts };
  open.combinedSha256 = observation.combinedSha256;
  open.completedSourceIdentity = observation.sourceIdentity;
  const reportedIds = new Set(
    observation.findings.map((finding) => zaicodeAuditAutopilotFindingId(finding.waveId, finding.ticket)),
  );
  for (const id of reportedIds) {
    if (!open.findingIds.includes(id)) open.findingIds.push(id);
  }
  zaicodeAuditAutopilotMergeFindings(project, open.iteration, observation.findings);
  // T-619: when a full three-wave re-audit on the post-repair revision finds
  // new defects without reproducing an earlier repaired finding, that earlier
  // finding was verified gone by the same re-audit rule used on clean passes.
  for (const entry of project.findings) {
    if (entry.resolved || reportedIds.has(entry.id)) continue;
    const seenAt = project.iterations.find((candidate) => candidate.iteration === entry.lastIteration);
    if (!zaicodeAuditAutopilotClosesOnReaudit(seenAt, open.sourceIdentity)) continue;
    entry.resolved = true;
    entry.resolution ??= `not reproduced by the full audit of ${open.sourceIdentity}`;
  }

  open.outcome = "findings";
  open.outcomeCode = "REMEDIATION_DELEGATED";
  open.completedAt = observation.at;
  project.campaignId = null;
  project.runId = null;
  project.sourceIdentity = null;
  // Defects were found, so the tree did not stay clean. The no-progress streak
  // is untouched: another executor is working, so an unchanged open set from
  // this iteration says nothing about whether repair is converging.
  project.consecutiveClean = 0;
  project.state = "WAITING_EXECUTOR";
  project.stop = null;
  project.executorWait = {
    iteration: open.iteration,
    layerRel: layer.rel,
    layerSha256: layer.sha256,
    workRef,
    auditedSourceIdentity: observation.sourceIdentity,
    since: observation.at,
    lastCheckAt: observation.at,
    checks: 0,
    unanswered: 0,
  };
  campaign.updatedAt = observation.at;
  zaicodeAuditAutopilotRollUp(campaign, observation.at);
  const where = workRef ? `${layer.rel} (${workRef})` : layer.rel;
  return {
    recorded: true,
    state: project.state,
    campaignState: campaign.state,
    code: "REMEDIATION_DELEGATED",
    reason:
      `the audit is published as ${where}, so an admitted SAIPEN executor owns these findings; ` +
      "this campaign waits for that Work to close instead of dispatching a second implementer",
    dispatchNext: false,
  };
}

/**
 * One observation pass over the awaited layer.
 *
 * A continuing wait still writes: `checks`, `unanswered` and `lastCheckAt` are
 * the only evidence an operator has that the campaign is alive rather than
 * wedged, so they are persisted on every pass. The `reported` flag on the
 * decision says whether anything a reader would call a change happened.
 */
export function zaicodeAuditAutopilotObserveExecutor(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  observation: ZaicodeAuditAutopilotExecutorObservation,
): ZaicodeAuditAutopilotDecision {
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  if (!project) return refusal(campaign, null, "PROJECT_UNKNOWN", "no such project in this campaign");
  if (project.state !== "WAITING_EXECUTOR" || !project.executorWait) {
    return refusal(campaign, project, "CAMPAIGN_NOT_RUNNING", `this project's campaign is ${project.state}`);
  }

  const outcome = zaicodeAuditAutopilotExecutorOutcome(project.executorWait, observation);
  project.executorWait = zaicodeAuditAutopilotAwaitAfterObservation(project.executorWait, observation, null);
  campaign.updatedAt = observation.at;

  if (!outcome.closed) {
    // Still the owner's turn. The project stays exactly where it is; only the
    // observation counters moved.
    return {
      recorded: true,
      state: project.state,
      campaignState: campaign.state,
      code: outcome.code,
      reason: outcome.reason,
      dispatchNext: false,
    };
  }

  const awaited = project.executorWait;
  project.executorWait = null;
  if (!outcome.dispatchNext) {
    // Closed with the audited bytes still in place. Re-auditing identical bytes
    // is not a free pass -- but parking on the FIRST false closure is the other
    // failure this campaign exists to avoid: one unproven completion claim must
    // not end supervision (T-686 §8). A bounded number of fresh verified
    // attempts is opened, each carrying a directive that names the no-change
    // evidence the audit must establish; only when those are spent does the
    // project park, with that exact reason.
    const recoveries = project.noChangeRecoveries ?? 0;
    if (
      outcome.code === "EXECUTOR_NO_SOURCE_CHANGE" &&
      recoveries < ZAICODE_AUDIT_NO_CHANGE_RECOVERY_LIMIT
    ) {
      project.noChangeRecoveries = recoveries + 1;
      project.strategyLevel = Math.max(project.strategyLevel ?? 0, 1);
      project.strategyDirective = zaicodeAuditNoSourceChangeDirective({
        layerRel: awaited.layerRel,
        auditedSourceIdentity: awaited.auditedSourceIdentity,
      });
      project.state = "RUNNING";
      project.stop = null;
      campaign.updatedAt = observation.at;
      zaicodeAuditAutopilotRollUp(campaign, observation.at);
      return {
        recorded: true,
        state: project.state,
        campaignState: campaign.state,
        code: outcome.code,
        reason:
          `${outcome.reason}; recovery ${project.noChangeRecoveries} of ` +
          `${ZAICODE_AUDIT_NO_CHANGE_RECOVERY_LIMIT}: a fresh verified audit must establish what the closure did not`,
        dispatchNext: true,
      };
    }
    project.state = "BLOCKED";
    project.stop = {
      by: "blocked",
      code: outcome.code,
      reason:
        outcome.code === "EXECUTOR_NO_SOURCE_CHANGE"
          ? `${outcome.reason}; no-source-change recovery exhausted after ${recoveries} attempt(s)`
          : outcome.reason,
      at: observation.at,
    };
    campaign.updatedAt = observation.at;
    zaicodeAuditAutopilotRollUp(campaign, observation.at);
    return {
      recorded: true,
      state: project.state,
      campaignState: campaign.state,
      code: outcome.code,
      reason: project.stop.reason,
      dispatchNext: false,
    };
  }

  // Closed AND the tree moved. The findings the executor was given are now the
  // previous revision's problem: they are recorded as attempted (not resolved,
  // because only a fresh audit on the new bytes can prove them gone) and the
  // campaign returns to RUNNING so the next full Quick3 iteration opens.
  const delegated = project.iterations.find((entry) => entry.iteration === awaited.iteration);
  if (delegated) {
    delegated.remediationApplied = true;
    delegated.completedSourceIdentity = observation.sourceIdentity;
  }
  // The tree moved, so the no-change failure mode ended: its recovery budget
  // belongs to that closure, not to the project forever.
  project.noChangeRecoveries = 0;
  for (const entry of project.findings) {
    if (!entry.resolved) entry.attempts += 1;
  }
  // A repair that moved the bytes answers every finding the audit filed, so the
  // no-progress streak restarts. If the same defects come back on the next
  // audit, `lastOpenFindingFingerprint` will match THIS iteration's open set and
  // the second recurrence will be counted from here.
  project.state = "RUNNING";
  project.stop = null;
  campaign.updatedAt = observation.at;
  zaicodeAuditAutopilotRollUp(campaign, observation.at);
  return {
    recorded: true,
    state: project.state,
    campaignState: campaign.state,
    code: outcome.code === "EXECUTOR_DIAGNOSTIC_NO_CHANGE" ? "EXECUTOR_DIAGNOSTIC_NO_CHANGE" : "EXECUTOR_CLOSED",
    reason:
      outcome.code === "EXECUTOR_DIAGNOSTIC_NO_CHANGE"
        ? outcome.reason
        : `${awaited.layerRel} closed on ${observation.sourceIdentity}; a fresh full audit is required`,
    dispatchNext: true,
  };
}

/**
 * Attach the Work reference the owner reported, without ending the wait.
 *
 * Reading the reference is a separate step from reading the layer's state: an
 * inbox can know a layer is ACTIVE while the receipt's linked Work is still
 * being recorded. Recording it when it appears keeps the operator's view honest
 * without inventing a closure.
 */
export function zaicodeAuditAutopilotNoteWorkRef(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  workRef: string | null,
): boolean {
  if (!workRef) return false;
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  if (!project?.executorWait || project.executorWait.workRef === workRef) return false;
  project.executorWait.workRef = workRef;
  return true;
}

function refusal(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject | null,
  code: ZaicodeAuditAutopilotCode,
  reason: string,
): ZaicodeAuditAutopilotDecision {
  return {
    recorded: false,
    state: project?.state ?? campaign.state,
    campaignState: campaign.state,
    code,
    reason,
    dispatchNext: false,
  };
}

/**
 * Round-2 autonomy bounds for the executor wait, shared so the service and
 * this transition agree on exactly when "still waiting" becomes "unreachable".
 *
 * `unanswered` counts CONSECUTIVE checks the owner did not answer (reset by any
 * answered check -- see {@link zaicodeAuditAutopilotAwaitAfterObservation}).
 * `MAX_AGE_MS` bounds the wait itself, measured from `executorWait.since` and
 * consulted only while unanswered, so a working-but-progressing executor is
 * never parked by age alone.
 */
export const ZAICODE_AUDIT_EXECUTOR_WAIT_MAX_UNANSWERED = 10;
export const ZAICODE_AUDIT_EXECUTOR_WAIT_MAX_AGE_MS = 6 * 60 * 60_000;

/**
 * Whether a continuing executor wait has crossed into unreachable territory.
 * Pure over the recorded counters and the wait's own start, so the park
 * decision is identical for every caller and every tick.
 */
export function zaicodeAuditAutopilotExecutorWaitUnreachable(
  wait: Pick<ZaicodeAuditAutopilotAwait, "since" | "unanswered">,
  at: string,
): boolean {
  if (wait.unanswered >= ZAICODE_AUDIT_EXECUTOR_WAIT_MAX_UNANSWERED) return true;
  const sinceMs = Date.parse(wait.since);
  const atMs = Date.parse(at);
  return (
    Number.isFinite(sinceMs) &&
    Number.isFinite(atMs) &&
    atMs - sinceMs > ZAICODE_AUDIT_EXECUTOR_WAIT_MAX_AGE_MS
  );
}

/**
 * Park a WAITING_EXECUTOR project BLOCKED with EXECUTOR_UNREACHABLE semantics.
 * The wait record is kept (not cleared) as the evidence of how long the owner
 * was unreachable; `stop` names the exact bound that fired.
 */
export function zaicodeAuditAutopilotParkExecutorWaitUnreachable(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  at: string,
  reason: string,
): boolean {
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  if (!project || project.state !== "WAITING_EXECUTOR" || !project.executorWait) return false;
  project.state = "BLOCKED";
  project.stop = { by: "blocked", code: "EXECUTOR_UNREACHABLE", reason, at };
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return true;
}

export type { ZaicodeAuditAutopilotAwait };
