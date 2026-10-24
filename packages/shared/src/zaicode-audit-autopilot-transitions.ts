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
  if (campaign.mode === "BOUNDED" && campaign.maxIterations !== null && project.iteration >= campaign.maxIterations) {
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
  // this pipeline can produce is a deeper look that fails to reproduce the
  // defect. Silence alone is not that evidence.
  //
  // This only runs when the iteration dispatched no repair of its own: an
  // iteration that DID repair is evidence for the next audit, never for
  // itself. And by this point the iteration filed no findings, so no entry can
  // have been re-reported here -- every entry is from an earlier iteration.
  if (!observation.remediation) {
    for (const entry of project.findings) {
      if (entry.resolved) continue;
      const seenAt = project.iterations.find((candidate) => candidate.iteration === entry.lastIteration);
      if (!zaicodeAuditAutopilotClosesOnReaudit(seenAt, observation.sourceIdentity)) continue;
      entry.resolved = true;
      entry.resolution ??= `not reproduced by the full audit of ${observation.sourceIdentity}`;
    }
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
  project.repeatedFindingStreak = 0;
  project.lastOpenFindingFingerprint = zaicodeAuditAutopilotFindingsFingerprint([]);
  project.consecutiveClean += 1;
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
  // Defects were found: whatever the streak was, the tree did not stay clean.
  project.consecutiveClean = 0;
  const fingerprint = zaicodeAuditAutopilotFindingsFingerprint(unresolved);
  if (unresolved.length > 0 && project.lastOpenFindingFingerprint === fingerprint) {
    project.repeatedFindingStreak += 1;
  } else {
    project.repeatedFindingStreak = 0;
  }
  project.lastOpenFindingFingerprint = fingerprint;
  campaign.updatedAt = at;
  if (project.repeatedFindingStreak >= ZAICODE_AUDIT_LOOP_NO_PROGRESS_CYCLES - 1) {
    // Two consecutive iterations ending on the same open set: another
    // identical audit cannot teach anything and must not be dispatched.
    project.state = "NO_PROGRESS";
    project.stop = {
      by: "no_progress",
      code: "NO_PROGRESS",
      reason: `${ZAICODE_AUDIT_LOOP_NO_PROGRESS_CYCLES} consecutive iterations left exactly the same open findings`,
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
  if (seenAt.remediationJobIds.length === 0) return false;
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
  const byId = new Map(project.findings.map((entry) => [entry.id, entry]));
  for (const finding of incoming) {
    const id = zaicodeAuditAutopilotFindingId(finding.waveId, finding.ticket);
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
    // The same defect seen again is the newer sighting; it is still unresolved
    // unless a verification explicitly closed it. The title is refreshed
    // because the latest phrasing is the one a reader is looking at, while the
    // identity stays keyed on the ticket number.
    existing.ticket = finding.ticket;
    existing.lastIteration = iteration;
  }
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
  project.stop = { by: "blocked", code, reason, at };
  campaign.updatedAt = at;
  zaicodeAuditAutopilotRollUp(campaign, at);
  return { recorded: true, state: project.state, campaignState: campaign.state, code, reason, dispatchNext: false };
}

/**
 * Close an iteration whose complete audit was published to SAIPEN.
 *
 * The audit itself succeeded: all three waves validated and the combined
 * handoff is in the project's inbox, so the iteration's OWN result is
 * `findings` -- not `failed`. Parked on the operator, because the repair is now
 * SAIPEN's Work and this campaign must wait for that Work to move rather than
 * dispatch a parallel implementer. The finding ledger keeps every finding open:
 * only a re-audit (or SAIPEN's own closure evidence) can prove one gone, and a
 * delegated repair is not proof of anything.
 */
export function zaicodeAuditAutopilotRecordDelegation(
  campaign: ZaicodeAuditAutopilotCampaign,
  observation: ZaicodeAuditAutopilotObservation,
  detail: string,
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
  for (const finding of observation.findings) {
    const id = zaicodeAuditAutopilotFindingId(finding.waveId, finding.ticket);
    if (!open.findingIds.includes(id)) open.findingIds.push(id);
  }
  mergeFindings(project, open.iteration, observation.findings);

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
  project.state = "BLOCKED";
  project.stop = { by: "blocked", code: "REMEDIATION_DELEGATED", reason: detail, at: observation.at };
  campaign.updatedAt = observation.at;
  zaicodeAuditAutopilotRollUp(campaign, observation.at);
  return {
    recorded: true,
    state: project.state,
    campaignState: campaign.state,
    code: "REMEDIATION_DELEGATED",
    reason: detail,
    dispatchNext: false,
  };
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
