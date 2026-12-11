import { ZAICODE_AUDIT_QUICK3_PROFILE } from "./zaicode-audit-quick3.js";
import {
  ZAICODE_AUDIT_LOOP_NO_PROGRESS_CYCLES,
} from "./zaicode-audit-loop.js";
import {
  zaicodeAuditAutopilotFindingId,
  zaicodeAuditAutopilotFindingsFingerprint,
  zaicodeAuditAutopilotOpenFindings,
  zaicodeAuditAutopilotProject,
  zaicodeAuditAutopilotRollUp,
  type ZaicodeAuditAutopilotAdmitInput,
  type ZaicodeAuditAutopilotAdmitResult,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotCode,
  type ZaicodeAuditAutopilotDecision,
  type ZaicodeAuditAutopilotFinding,
  type ZaicodeAuditAutopilotFoundFinding,
  type ZaicodeAuditAutopilotIteration,
  type ZaicodeAuditAutopilotObservation,
  type ZaicodeAuditAutopilotProject,
} from "./zaicode-audit-autopilot.js";
import { zaicodeAuditAutopilotMergeFindings } from "./zaicode-audit-autopilot-executor.js";
import {
  ZAICODE_AUDIT_STRATEGY_MAX_LEVEL,
  zaicodeAuditStrategyNextStep,
} from "./zaicode-audit-strategy.js";

/**
 * The parent campaign s transitions: admitting an iteration and recording its
 * result. Kept apart from the state contract so the shapes a persisted campaign
 * must satisfy stay readable without wading through the decision logic, and so
 * neither file outgrows the repository code budget.
 */
/**
 * Open the next iteration. The only way an iteration can begin, so a restart
 * that replays this call with the same identities is refused rather than
 * duplicated.
 */
export function zaicodeAuditAutopilotAdmitIteration(
  campaign: ZaicodeAuditAutopilotCampaign,
  input: ZaicodeAuditAutopilotAdmitInput,
): ZaicodeAuditAutopilotAdmitResult {
  const project = zaicodeAuditAutopilotProject(campaign, input.workspaceKey);
  if (!project) return { admitted: false, code: "PROJECT_UNKNOWN", reason: "no such project in this campaign", iteration: 0 };
  if (project.state !== "RUNNING") {
    return {
      admitted: false,
      code: "CAMPAIGN_NOT_RUNNING",
      reason: `this project's campaign is ${project.state}`,
      iteration: project.iteration,
    };
  }
  if (project.campaignId !== null) {
    return {
      admitted: false,
      code: "ALREADY_RECORDED",
      reason: `iteration ${project.iteration} is still open (campaign ${project.campaignId})`,
      iteration: project.iteration,
    };
  }
  // A used identity would let a new iteration inherit the old artifacts: every
  // artifact carries its run id, so repeating one here is the exact defect this
  // record exists to make impossible.
  if (
    project.iterations.some(
      (iteration) => iteration.runId === input.runId || iteration.campaignId === input.campaignId,
    )
  ) {
    return {
      admitted: false,
      code: "AUDIT_REUSED",
      reason: "that run or campaign identity already belongs to an earlier iteration",
      iteration: project.iteration,
    };
  }
  // SAIHANDOFF-12 §10: no route bypasses a declared bound. Standalone AUDIT 1x
  // campaigns are created UNTIL_CLEAN (mission-bounded, iteration count uncapped
  // by design), so only genuine operator BOUNDED campaigns ever stop here.
  if (
    campaign.mode === "BOUNDED" &&
    campaign.maxIterations !== null &&
    project.iteration >= campaign.maxIterations
  ) {
    project.state = "STOPPED";
    project.stop = {
      by: "limit",
      code: "ITERATION_LIMIT",
      reason: `the configured maximum of ${campaign.maxIterations} iterations is reached`,
      at: input.at,
    };
    campaign.updatedAt = input.at;
    zaicodeAuditAutopilotRollUp(campaign, input.at);
    return { admitted: false, code: "ITERATION_LIMIT", reason: project.stop.reason, iteration: project.iteration };
  }
  project.iteration += 1;
  project.campaignId = input.campaignId;
  project.runId = input.runId;
  project.sourceIdentity = input.sourceIdentity;
  project.iterations.push({
    iteration: project.iteration,
    campaignId: input.campaignId,
    runId: input.runId,
    sourceIdentity: input.sourceIdentity,
    completedSourceIdentity: null,
    startedAt: input.at,
    completedAt: null,
    waveArtifacts: {},
    combinedSha256: null,
    findingIds: [],
    remediationJobIds: [],
    remediationApplied: false,
    outcome: "open",
    outcomeCode: null,
    failure: null,
  });
  campaign.updatedAt = input.at;
  return {
    admitted: true,
    code: "ITERATION_STARTED",
    reason: `iteration ${project.iteration} is open`,
    iteration: project.iteration,
  };
}

/**
 * Record what an OPEN iteration has found so far, without deciding its outcome.
 *
 * An iteration whose repair is still running is not a result yet, but its
 * findings are already facts: the operator must be able to see what was found,
 * and a restart must not have to re-derive it. This is the narrow, idempotent
 * write for that case; it never closes, never counts, never increments.
 */
export function zaicodeAuditAutopilotNoteFindings(
  campaign: ZaicodeAuditAutopilotCampaign,
  observation: Pick<ZaicodeAuditAutopilotObservation, "workspaceKey" | "campaignId" | "runId" | "findings">,
): boolean {
  const project = zaicodeAuditAutopilotProject(campaign, observation.workspaceKey);
  const open = project?.iterations.at(-1);
  if (!project || !open || open.outcome !== "open") return false;
  if (open.campaignId !== observation.campaignId || open.runId !== observation.runId) return false;
  const reported = observation.findings.map((finding) =>
    zaicodeAuditAutopilotFindingId(finding.waveId, finding.ticket),
  );
  const before = open.findingIds.length + project.findings.length;
  for (const id of reported) {
    if (!open.findingIds.includes(id)) open.findingIds.push(id);
  }
  mergeFindings(project, open.iteration, observation.findings);
  return open.findingIds.length + project.findings.length !== before;
}

/**
 * The single authoritative transition for an iteration's result. Mutates
 * `campaign` in place; the caller persists it. Replaying the same observation
 * changes nothing, which is what makes a restart safe.
 */
export function zaicodeAuditAutopilotRecordIteration(
  campaign: ZaicodeAuditAutopilotCampaign,
  observation: ZaicodeAuditAutopilotObservation,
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
    // Not this iteration's evidence. Recording it would let a stale or foreign
    // campaign close the current one.
    return refusal(campaign, project, "ITERATION_UNKNOWN", "the observation does not belong to the open iteration");
  }
  if (!observation.remediation && observation.sourceIdentity !== open.sourceIdentity) {
    return park(
      campaign,
      project,
      open,
      "SOURCE_DRIFT",
      observation.at,
      `source identity changed during the audit (${open.sourceIdentity} -> ${observation.sourceIdentity})`,
    );
  }

  const wavesPresent = ZAICODE_AUDIT_QUICK3_PROFILE.waves.filter(
    (wave) => typeof observation.waveArtifacts[wave.id] === "string" && observation.waveArtifacts[wave.id]!.length > 0,
  );
  const combined = typeof observation.combinedSha256 === "string" && observation.combinedSha256.length > 0;
  if (observation.failure || wavesPresent.length < ZAICODE_AUDIT_QUICK3_PROFILE.waves.length || !combined) {
    // A finished iteration without all three wave artifacts and the combined
    // report is not an audit. Calling it clean would be an inference from
    // partial evidence, which is the exact thing this record forbids.
    const missing = ZAICODE_AUDIT_QUICK3_PROFILE.waves
      .filter((wave) => !wavesPresent.some((present) => present.id === wave.id))
      .map((wave) => wave.id);
    const detail =
      observation.failure ??
      `the iteration did not produce ${missing.length ? `wave(s) ${missing.join(", ")}` : "the combined report"}`;
    open.outcome = "failed";
    open.outcomeCode = "AUDIT_INCOMPLETE";
    open.failure = detail;
    open.completedAt = observation.at;
    open.completedSourceIdentity = observation.sourceIdentity;
    return park(campaign, project, open, "AUDIT_INCOMPLETE", observation.at, detail);
  }

  open.waveArtifacts = { ...observation.waveArtifacts };
  open.combinedSha256 = observation.combinedSha256;
  open.completedSourceIdentity = observation.sourceIdentity;
  const reported = observation.findings.map((finding) =>
    zaicodeAuditAutopilotFindingId(finding.waveId, finding.ticket),
  );
  for (const id of reported) {
    if (!open.findingIds.includes(id)) open.findingIds.push(id);
  }
  mergeFindings(project, open.iteration, observation.findings);
  // Closure is only what the caller proved. A finding that merely stopped being
  // reported stays open: an auditor s silence is not a repair.
  for (const id of observation.resolvedFindingIds ?? []) {
    const entry = project.findings.find((candidate) => candidate.id === id);
    if (entry) entry.resolved = true;
  }

  // The gate never emits a "this is fixed" token, so the only repair evidence
  // this pipeline can produce is a full re-audit of the repaired revision that
  // fails to reproduce the defect. Silence alone is not that evidence: every
  // candidate must satisfy `zaicodeAuditAutopilotClosesOnReaudit` against the
  // exact revision THIS iteration audited, and must not have been re-reported.
  const reportedSet = new Set(reported);
  const auditedRevision = observation.remediation ? open.sourceIdentity : observation.sourceIdentity;
  for (const entry of project.findings) {
    if (entry.resolved || reportedSet.has(entry.id)) continue;
    const seenAt = project.iterations.find((candidate) => candidate.iteration === entry.lastIteration);
    if (!zaicodeAuditAutopilotClosesOnReaudit(seenAt, auditedRevision)) continue;
    entry.resolved = true;
    entry.resolution ??= `not reproduced by the full audit of ${auditedRevision}`;
  }

  const unresolved = zaicodeAuditAutopilotOpenFindings(project);

  // An applied remediation must have moved the audited bytes. A finished job
  // that left the tree byte-identical changed nothing a fresh audit could
  // observe, so re-auditing those same bytes would only repeat the run.
  if (observation.remediation) {
    open.remediationJobIds = [...observation.remediation.jobIds];
    open.remediationApplied = observation.remediation.applied;
    if (!observation.remediation.applied) {
      open.outcome = "findings";
      open.outcomeCode = "REMEDIATION_UNVERIFIED";
      open.completedAt = observation.at;
      return park(campaign, project, open, "REMEDIATION_UNVERIFIED", observation.at,
        "the remediation did not finish, so nothing was repaired");
    }
    if (observation.sourceIdentity === open.sourceIdentity) {
      open.outcome = "findings";
      open.outcomeCode = "REMEDIATION_NO_SOURCE_CHANGE";
      open.completedAt = observation.at;
      return park(campaign, project, open, "REMEDIATION_NO_SOURCE_CHANGE", observation.at,
        "the remediation finished but the source identity did not move");
    }
    // A finished repair is an ATTEMPT, not a cure: every finding still open is
    // counted so an endlessly surviving defect is visible in the ledger, and
    // none of them closes here. The next audit decides, by re-reporting them or
    // by the caller proving them gone.
    for (const entry of project.findings) {
      if (!entry.resolved) entry.attempts += 1;
    }
  } else if (unresolved.length > 0) {
    // Findings need repair before anything else can be concluded. The iteration
    // stays open, unchanged, so the caller can return with the verification;
    // writing a decision here would persist one that has not been made.
    return {
      recorded: false,
      state: project.state,
      campaignState: campaign.state,
      code: "FINDINGS_REQUIRE_REMEDIATION",
      reason: `${unresolved.length} validated finding(s) need remediation before this iteration can close`,
      dispatchNext: false,
    };
  }

  if (unresolved.length > 0) return closeAsFindings(campaign, project, open, observation.at, unresolved);

  // Nothing is open. The distinction that matters now: did THIS audit find
  // anything? A clean iteration is one whose own three-wave evidence was empty.
  // Defects that appeared and were repaired in the same iteration are real work
  // but they are not evidence of convergence, so the next audit is mandatory.
  if (observation.findings.length > 0) {
    return closeAsFindings(campaign, project, open, observation.at, unresolved);
  }

  open.outcome = "clean";
  open.outcomeCode = "CLEAN_ITERATION";
  open.completedAt = observation.at;
  project.campaignId = null;
  project.runId = null;
  project.sourceIdentity = null;
  project.executorWait = null;
  project.repeatedFindingStreak = 0;
  project.lastOpenFindingFingerprint = zaicodeAuditAutopilotFindingsFingerprint([]);
  // Converged bytes need no escalation: the ladder answered a failure that is
  // no longer present, and a later eligible regression starts from level 0.
  project.strategyLevel = 0;
  project.strategyDirective = null;
  project.noChangeRecoveries = 0;
  const previous = project.iterations.at(-2);
  project.consecutiveClean =
    previous?.outcome === "clean" && previous.completedSourceIdentity === observation.sourceIdentity
      ? project.consecutiveClean + 1
      : 1;
  campaign.updatedAt = observation.at;
  if (project.consecutiveClean >= campaign.cleanIterationsRequired) {
    project.state = "CLEAN_VERIFIED";
    project.stop = {
      by: "converged",
      code: "CONVERGED",
      reason: `${project.consecutiveClean} consecutive full clean iterations on distinct run identities`,
      at: observation.at,
    };
    open.outcomeCode = "CONVERGED";
    zaicodeAuditAutopilotRollUp(campaign, observation.at);
    return {
      recorded: true,
      state: project.state,
      campaignState: campaign.state,
      code: "CONVERGED",
      reason: project.stop.reason,
      dispatchNext: false,
    };
  }
  zaicodeAuditAutopilotRollUp(campaign, observation.at);
  return {
    recorded: true,
    state: project.state,
    campaignState: campaign.state,
    code: "CLEAN_ITERATION",
    reason: `clean iteration ${project.consecutiveClean} of ${campaign.cleanIterationsRequired} needed to converge`,
    dispatchNext: project.state === "RUNNING",
  };
}

/**
 * SAIHANDOFF-14 §9/§14 (T-686): record a clean DIRECT REVIEW pass as objective
 * verification evidence. A direct review that verified no defects in its
 * scope advances the same consecutive-clean counter a clean A3 iteration
 * advances: the §11 gate asks for two independent clean passes on the same
 * source generation, not for the strategy that produced them. The pass is
 * fenced by the convergenceBaseIndex it was earned under, so a reopened
 * review cycle inherits nothing from the cycle it superseded. Replaying the
 * same pass id changes nothing, which is what makes a restart safe.
 */
export function zaicodeAuditAutopilotRecordDirectReviewCleanPass(
  campaign: ZaicodeAuditAutopilotCampaign,
  input: { workspaceKey: string; runId: string; sourceIdentity: string; cycleKey?: string; scope?: string; at: string },
): ZaicodeAuditAutopilotDecision {
  const project = zaicodeAuditAutopilotProject(campaign, input.workspaceKey);
  if (!project) return refusal(campaign, project, "PROJECT_UNKNOWN", "no such project in this campaign");
  if (project.state !== "RUNNING") {
    return refusal(campaign, project, "CAMPAIGN_NOT_RUNNING", `this project's campaign is ${project.state}`);
  }
  const passes = project.directReviewPasses ?? [];
  if (passes.some((pass) => pass.runId === input.runId)) {
    return refusal(campaign, project, "ALREADY_RECORDED", `direct review pass ${input.runId} is already recorded`);
  }
  if (!input.sourceIdentity || input.sourceIdentity === "unknown" || input.sourceIdentity.startsWith("partial:")) {
    return refusal(campaign, project, "SOURCE_DRIFT", "the direct review did not record a trustworthy source identity");
  }
  const baseIndex = project.convergenceBaseIndex ?? 0;
  // Consecutiveness mirrors the iteration rule: evidence counts only when the
  // previous clean pass examined the SAME source generation, whichever lane
  // (iteration or direct review) produced it.
  const currentIteration = project.iterations.slice(baseIndex).at(-1) ?? null;
  const previousDirect = passes.findLast((pass) => pass.cycleKey === input.cycleKey && pass.baseIndex === baseIndex) ?? null;
  const iterationCleanSource = currentIteration?.outcome === "clean"
    ? (currentIteration.completedSourceIdentity ?? currentIteration.sourceIdentity)
    : null;
  const previousSource =
    previousDirect && (!currentIteration || previousDirect.at >= (currentIteration.completedAt ?? currentIteration.startedAt))
      ? previousDirect.sourceIdentity
      : iterationCleanSource;
  project.directReviewPasses = [
    ...passes,
    { runId: input.runId, sourceIdentity: input.sourceIdentity, baseIndex, cycleKey: input.cycleKey, scope: input.scope, at: input.at },
  ];
  project.consecutiveClean = previousSource === input.sourceIdentity ? project.consecutiveClean + 1 : 1;
  campaign.updatedAt = input.at;
  zaicodeAuditAutopilotRollUp(campaign, input.at);
  return {
    recorded: true,
    state: project.state,
    campaignState: campaign.state,
    code: "DIRECT_REVIEW_CLEAN",
    reason: `clean direct review pass ${project.consecutiveClean} of ${campaign.cleanIterationsRequired} needed to converge`,
    dispatchNext: project.state === "RUNNING",
  };
}

/**
 * Close an iteration whose repairs are verified. The next full audit is
 * mandatory; the campaign only stops here when the open set repeated the
 * previous iteration's set, which means the repairs are not landing.
 */
function closeAsFindings(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  open: ZaicodeAuditAutopilotIteration,
  at: string,
  unresolved: readonly ZaicodeAuditAutopilotFinding[],
): ZaicodeAuditAutopilotDecision {
  open.outcome = "findings";
  // Verifying a repair is not closing the finding: the ledger entry only closes
  // when the evidence says FIXED_VERIFIED. Until then the next audit must
  // account for it, so the code names which of the two really happened.
  open.outcomeCode = unresolved.length === 0 ? "DEFECTS_REPAIRED" : "FINDINGS_REQUIRE_REMEDIATION";
  open.completedAt = at;
  project.campaignId = null;
  project.runId = null;
  project.sourceIdentity = null;
  project.executorWait = null;
  // Defects were found: whatever the streak was, the tree did not stay clean.
  project.consecutiveClean = 0;
  const fingerprint = zaicodeAuditAutopilotFindingsFingerprint(unresolved);
  if (unresolved.length > 0 && project.lastOpenFindingFingerprint === fingerprint) {
    project.repeatedFindingStreak += 1;
  } else {
    project.repeatedFindingStreak = 0;
    // A materially different open set means the previous strategy changed the
    // situation: the ladder restarts from the ordinary corrective handoff. The
    // directive belongs to the attempt that produced it, so it is cleared with
    // the level -- a stale directive would tell the next audit to chase a
    // failure that no longer exists.
    project.strategyLevel = 0;
    project.strategyDirective = null;
  }
  project.lastOpenFindingFingerprint = fingerprint;
  campaign.updatedAt = at;
  if (project.repeatedFindingStreak >= ZAICODE_AUDIT_LOOP_NO_PROGRESS_CYCLES - 1) {
    // T-686 §9: the same open set survived an ordinary corrective handoff.
    // Repeating that handoff identically cannot teach anything -- but neither
    // can stopping here. Escalate to the next materially different verification
    // strategy while the ladder has a rung left; park in NO_PROGRESS only when
    // every admissible strategy has really been spent.
    const escalated = zaicodeAuditStrategyNextStep({
      currentLevel: project.strategyLevel,
      findingFingerprint: fingerprint,
      at,
    });
    if (escalated) {
      project.strategyLevel = escalated.level;
      project.strategyDirective = escalated.directive;
      project.strategyHistory = [
        ...(project.strategyHistory ?? []),
        {
          level: escalated.level,
          at,
          findingFingerprint: fingerprint,
          directive: escalated.directive,
        },
      ].slice(-ZAICODE_AUDIT_STRATEGY_MAX_LEVEL);
      // The next recurrence is counted against this new strategy, not against
      // the one that just failed: otherwise the ladder would skip a rung.
      project.repeatedFindingStreak = 0;
      project.state = "RUNNING";
      project.stop = null;
      zaicodeAuditAutopilotRollUp(campaign, at);
      return {
        recorded: true,
        state: project.state,
        campaignState: campaign.state,
        code: "STRATEGY_ESCALATED",
        reason:
          `the same open findings survived the previous repair; ` +
          `escalating to strategy level ${escalated.level} of ${ZAICODE_AUDIT_STRATEGY_MAX_LEVEL}`,
        dispatchNext: true,
      };
    }
    project.state = "NO_PROGRESS";
    project.stop = {
      by: "no_progress",
      code: "NO_PROGRESS",
      reason:
        `${ZAICODE_AUDIT_LOOP_NO_PROGRESS_CYCLES} consecutive iterations left exactly the same open ` +
        `findings and every admissible escalation strategy (level 1..${ZAICODE_AUDIT_STRATEGY_MAX_LEVEL}) ` +
        "was spent without changing them",
      at,
    };
    zaicodeAuditAutopilotRollUp(campaign, at);
    return {
      recorded: true,
      state: project.state,
      campaignState: campaign.state,
      code: "NO_PROGRESS",
      reason: project.stop.reason,
      dispatchNext: false,
    };
  }
  zaicodeAuditAutopilotRollUp(campaign, at);
  return {
    recorded: true,
    state: project.state,
    campaignState: campaign.state,
    code: open.outcomeCode,
    reason:
      unresolved.length === 0
        ? "remediation is verified; a fresh full audit is required before anything is called clean"
        : `${unresolved.length} finding(s) survived this iteration; the next audit must account for them`,
    dispatchNext: project.state === "RUNNING",
  };
}

/**
 * Whether a clean audit of `sourceIdentity` proves a finding gone.
 *
 * Silence alone is not evidence. It becomes evidence only when three facts
 * join, which is why this is a named predicate rather than three inline
 * conditions: an unrelated edit must never be able to close a finding.
 *
 *   1. the reporting iteration dispatched a repair at all,
 *   2. that repair really moved the bytes,
 *   3. this clean iteration audited exactly the revision the repair produced.
 */
export function zaicodeAuditAutopilotClosesOnReaudit(
  seenAt: ZaicodeAuditAutopilotIteration | undefined,
  auditedSourceIdentity: string,
): boolean {
  if (!seenAt) return false;
  const repairedByExecutor = seenAt.outcomeCode === "REMEDIATION_DELEGATED" && seenAt.remediationApplied;
  if (seenAt.remediationJobIds.length === 0 && !repairedByExecutor) return false;
  if (seenAt.completedSourceIdentity === seenAt.sourceIdentity) return false;
  // A null completed revision cannot equal any real one, so it needs no guard
  // of its own: the comparison below already refuses it.
  return seenAt.completedSourceIdentity === auditedSourceIdentity;
}

/** Fold an iteration's validated findings into the cross-iteration ledger. */
function mergeFindings(
  project: ZaicodeAuditAutopilotProject,
  iteration: number,
  incoming: readonly ZaicodeAuditAutopilotFoundFinding[],
): void {
  zaicodeAuditAutopilotMergeFindings(project, iteration, incoming);
}

function park(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  open: ZaicodeAuditAutopilotIteration,
  code: ZaicodeAuditAutopilotCode,
  at: string,
  reason: string,
): ZaicodeAuditAutopilotDecision {
  open.failure ??= reason;
  project.state = "BLOCKED";
  project.campaignId = null;
  project.runId = null;
  project.sourceIdentity = null;
  project.executorWait = null;
  project.stop = { by: "blocked", code, reason, at };
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return { recorded: true, state: project.state, campaignState: campaign.state, code, reason, dispatchNext: false };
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
 * Derive the campaign state from its projects. Work remains while any project
 * may still run, so one converged project never ends a multi-project campaign.
 */
