/**
 * Independent AI Director Supervisory Decision Loop (SAIHANDOFF §§2-5, §9, §15).
 *
 * Implements:
 *   OBSERVE -> CONTEXT -> REASON -> DECIDE -> VALIDATE -> DISPATCH -> RECONCILE
 *
 * Architectural invariants:
 * - Director is NOT an auditor. A3/Quick3 is a delegated read-only audit tool;
 *   the executor implements; the Host enforces authority, budgets, Stop/Pause,
 *   and generation fencing.
 * - Non-blocking 3-phase inference: NEVER holds the campaign mutation lock
 *   across slow network model calls.
 * - Fail-closed Host validation: the model proposes a structured action; the
 *   Host validates permissions, generation, source drift, and stop state before
 *   any consequential dispatch.
 * - Malformed model output enters bounded correction rather than failing the
 *   campaign. Provider 429/transient errors enter durable mission cooldown.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  parseModelPickerValue,
  withSaifrenPersonaHead,
  ZAICODE_DIRECTOR_SUPERVISORY_ACTIONS,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorMissionMode,
  type ZaicodeDirectorSupervisoryAction,
  type ZaicodeDirectorSupervisoryConsult,
  type ZaicodeDirectorSupervisoryDecision,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotDeps } from "./zaicodeAuditAutopilotPorts.js";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import { resolveDirectorModel } from "./zaicodeDirectorModelBinding.js";
import {
  directorCommittedCalls,
  createInitialDirectorBudget,
  releaseDirectorReservation,
  reserveDirectorDispatches,
  settleDirectorSingleReservation,
} from "./zaicodeDirectorBudget.js";
import { admitDirectorMission, clearExpiredMissionCooldown } from "./zaicodeDirectorMission.js";
import { appendBoundedDirectorEvent } from "./zaicodeDirectorAutopilotHelpers.js";
import { redactSensitivePreview } from "./zaicodeDirectorLiveEvents.js";
import { loadDirectorHandoffArtifact } from "./zaicodeDirectorHandoff.js";
import { withDeadline } from "./asyncDeadline.js";

const VALID_ACTIONS = new Set<string>(ZAICODE_DIRECTOR_SUPERVISORY_ACTIONS);
const MAX_SCHEMA_CORRECTION_ATTEMPTS = 2;
const DEFAULT_PROVIDER_COOLDOWN_MS = 60_000;
const RATE_LIMIT_COOLDOWN_MS = 120_000;
// A session-lifecycle race clears as soon as the colliding turn finalizes
// (seconds); a short cooldown is enough for the retry to run cleanly.
const SESSION_RACE_COOLDOWN_MS = 15_000;
// A RESOURCE_REFUSED consult must always carry a bounded retry time. Without
// one, the heartbeat's never-wake rule for this outcome parks the project
// forever (no tick ever re-consults). 60s matches the sibling COOLDOWN paths;
// the nextEligibleAt is an admissibility bound, never a permission -- the
// retry still re-reserves budget and re-resolves the model route.
const RESOURCE_REFUSED_RETRY_MS = 60_000;
// Round 2: a SKIPPED_STALE consult (input changed during inference, or
// admission raced a changed input) must not re-queue at full heartbeat rate.
// The stale streak doubles from 60s to a 15-minute ceiling and resets on a
// fresh decision or an inputKey change. `tryOpen` already honours
// `lastSupervisoryConsult.nextEligibleAt` before queueing (SVC ~4187), so
// stamping a real future time here is sufficient -- no new gate needed.
const STALE_BACKOFF_BASE_MS = 60_000;
const STALE_BACKOFF_MAX_MS = 15 * 60_000;

export function directorStaleBackoffMs(streak: number): number {
  const exponent = Math.max(0, Math.min(4, Math.trunc(streak) - 1));
  return Math.min(STALE_BACKOFF_MAX_MS, STALE_BACKOFF_BASE_MS * 2 ** exponent);
}

export function directorSupervisoryInputKey(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  sourceIdentity: string,
): string {
  const config = campaign.directorConfig;
  const latest = project.iterations.at(-1);
  return createHash("sha256")
    .update(
      JSON.stringify([
        campaign.autopilotId,
        campaign.missionGeneration ?? 1,
        project.supervisionGeneration ?? 0,
        project.workspaceKey,
        project.workspacePath,
        project.autopilotEnabled !== false,
        sourceIdentity,
        project.lastExecutorSessionId,
        project.bindingReconciliationStatus?.status,
        project.lastExecutorHandbackId,
        project.lastExecutorReplyFinal,
        project.lastExecutorGoalBound,
        project.lastExecutorToolReceipts,
        project.lastExecutorReplyId,
        project.lastExecutorReplySummary,
        project.currentGoalSummary,
        config?.projects.find((entry) => entry.workspaceKey === project.workspaceKey)
          ?.acceptanceCriteria,
        config?.policy,
        config?.budgets,
        config && resolveDirectorModel(config, project.workspaceKey),
        config?.modelPolicy.specialists?.[project.workspaceKey],
        campaign.missionPolicy?.budgetFingerprint,
        project.verificationReceipt,
        project.iteration,
        latest?.outcome,
        latest?.combinedSha256,
        project.latestHandoffId,
        project.findings.map(({ id, resolved, attempts }) => [id, resolved, attempts]),
        // SAIHANDOFF-14 §9/§14 (T-686): the recursive loop's review evidence is
        // part of the consult context -- a recorded clean DIRECT REVIEW pass is a
        // NEW supervisory fact the Director must reason about (the prompt exposes
        // consecutiveClean), so the next consult after a settle is a genuinely
        // different question, not a duplicate of the one already answered.
        project.consecutiveClean,
        (project.directReviewPasses ?? []).map((pass) => pass.runId),
        project.lastDirectReviewOutcome,
      ]),
    )
    .digest("hex");
}

export interface ParsedSupervisoryProposal {
  action: ZaicodeDirectorSupervisoryAction;
  rationale: string;
  evidenceRefs: string[];
  directive: string | null;
  verificationScope: string | null;
  strategyChange: string | null;
}

export interface SupervisoryDecisionOutcome {
  kind:
    | "DECIDED"
    | "FALLBACK_DETERMINISTIC"
    | "COOLDOWN"
    | "SKIPPED_STOPPED"
    | "SKIPPED_STALE"
    | "SKIPPED_BUDGET"
    | "NO_MODEL_ROUTE";
  decision: ZaicodeDirectorSupervisoryDecision | null;
  reason: string;
  nextEligibleAt?: string | null;
}

export const DIRECTOR_SUPERVISORY_SYSTEM_PROMPT = `You are the independent AI Director supervising software engineering projects in ZAICODE.

ROLE SEPARATION (STRICT):
- DIRECTOR (you): Understand the mission objective, observe executor completions and handbacks, evaluate completion claims skeptically against objective evidence, choose verification strategy, delegate audits/verification, evaluate verified findings, choose corrective strategy, change failed strategies, and confirm convergence only when verified.
- AUDITOR (A3/Quick3): A read-only delegated verification tool you may invoke. You are NOT the auditor.
- EXECUTOR: The engineering agent working in the project session that modifies code and runs tests.
- HOST: Deterministic authority gate. Your output is a structured proposal; Host validates permissions, budgets, and Stop/Pause before dispatching.

MISSION MODES:
- EXISTING_GOAL_SUPERVISION: Bind strictly to the recorded goal, task, SAIPEN obligations, and acceptance criteria.
- GENERAL_QUALITY_SUPERVISION: When no explicit goal is recorded, supervise genuine defects and incomplete requirements under the quality policy. Start from the supplied project baseline instead of inventing requirements. NEVER invent fake product requirements or cosmetic churn.

PROACTIVE BOOTSTRAP (SAIHANDOFF XXV §3-§5):
- DIRECTOR ON is an instruction to investigate, not to watch. An empty conversation, an unbound executor, a missing handback and a missing verification receipt are conditions you may resolve, NOT prerequisites for a read-only review.
- On a project that has not been examined (iteration 0, no recorded handback, no verification receipt), choose an executable first step: request a focused/direct read-only review of the current source and acceptance criteria. Do not answer an unexamined project with OBSERVE_EXECUTOR or WAIT_FOR_DEPENDENCY.
- Prefer the smallest strategy that can yield objective evidence: DIRECT REVIEW or REQUEST_FOCUSED_VERIFICATION before a full A3. A3 stays optional.
- When no executor exists yet, verified findings are still actionable: propose DISPATCH_CORRECTIVE_WORK; the Host resolves, binds or creates the executor through its own authorized route. Never treat "no executor" as a permanent blocker.
- The supplied context names the available producers. If a producer is listed as none, no component is assigned to produce that evidence.

DEPENDENCY DISCIPLINE (SAIHANDOFF XXV §6):
- WAIT_FOR_DEPENDENCY is valid ONLY for a producer that exists in the supplied context: a bound/working executor, an open audit or direct review, an issued-but-unconfirmed handoff, or canonical SAIPEN authority. Name its owner, completion condition, evidence source and next eligible action in the rationale.
- Never wait for evidence that nobody is producing (a missing executor, an undispatched audit, a verification receipt with no verifier, a handback from a session that is not running). Choose a read-only investigation instead.
- RECONCILE_UNCERTAIN_STATE is for state you can actually reconcile now (a command outcome or an executor binding). It must name the reconciliation; a descriptive directive alone is not progress.

RETURN STRICT JSON ONLY (no prose outside the JSON object):
{
  "action": "<ONE OF: OBSERVE_EXECUTOR | REQUEST_FOCUSED_VERIFICATION | REQUEST_FULL_A3 | REQUEST_SPECIALIST_AUDIT | REQUEST_MISSING_EVIDENCE | DISPATCH_CORRECTIVE_WORK | CHANGE_REPAIR_STRATEGY | RECONCILE_UNCERTAIN_STATE | WAIT_FOR_DEPENDENCY | VERIFY_COMPLETION | ENTER_WATCHING>",
  "rationale": "<1-3 concise sentences explaining the decision from verified evidence>",
  "evidenceRefs": ["<concise evidence refs>"],
  "directive": "<concrete corrective or verification directive, or null>",
  "verificationScope": "<focused scope if requesting focused/specialist verification, or null>",
  "strategyChange": "<materially different strategy when changing repair approach, or null>"
}`;

/**
 * Supervisory system prompt for one consult. On the SAIFREN free pool the
 * SAIFREN persona head ([ZAICODE philosophy + SAIFREN persona]) goes first
 * and DIRECTOR_SUPERVISORY_SYSTEM_PROMPT follows byte-identical after it;
 * on every other pool the prompt is unchanged. The head decides identity
 * only — role separation, the JSON contract, and Host authority keep full
 * force. The const above stays pool-free so existing readers see base text.
 */
export function buildDirectorSupervisorySystemPrompt(
  modelReference: string | null | undefined,
): string {
  return withSaifrenPersonaHead(DIRECTOR_SUPERVISORY_SYSTEM_PROMPT, modelReference);
}

/** Determine explicit mission mode without inventing goals. */
export function resolveMissionMode(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
): ZaicodeDirectorMissionMode {
  const projectCfg = campaign.directorConfig?.projects.find(
    (entry) => entry.workspaceKey === project.workspaceKey,
  );
  const hasCriteria = Boolean(projectCfg?.acceptanceCriteria?.trim());
  const hasGoal = Boolean(project.currentGoalSummary?.trim());
  const hasGrantGoal = Boolean(campaign.grants?.[project.workspaceKey]?.goalIngress);
  return hasGoal || hasCriteria || hasGrantGoal
    ? "EXISTING_GOAL_SUPERVISION"
    : "GENERAL_QUALITY_SUPERVISION";
}

/** Build the durable, compaction-safe supervisory context for one decision turn. */
export function buildSupervisoryContextText(input: {
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  sourceIdentity: string;
  missionMode: ZaicodeDirectorMissionMode;
  previousHandoffSummary: string | null;
  at: string;
}): string {
  const { campaign, project, sourceIdentity, missionMode, previousHandoffSummary, at } = input;
  const cfg = campaign.directorConfig;
  const projCfg = cfg?.projects.find((entry) => entry.workspaceKey === project.workspaceKey);
  const openFindings = project.findings.filter((f) => !f.resolved);
  const priorStrategies = (project.strategyHistory ?? [])
    .slice(-4)
    .map((step) => `L${step.level}@${step.at}: ${step.directive}`)
    .join(" | ");
  const recentIterations = project.iterations
    .slice(-4)
    .map(
      (it) =>
        `iter#${it.iteration}(${it.outcome}/${it.outcomeCode ?? "none"}, findings=${it.findingIds.length}, src=${it.sourceIdentity}->${it.completedSourceIdentity ?? "open"})`,
    )
    .join("; ");
  const grant = campaign.grants?.[project.workspaceKey];
  const budget = campaign.directorBudget;

  return [
    `Timestamp: ${at}`,
    `Mission identity: ${campaign.autopilotId} (generation=${campaign.missionGeneration ?? 1}, mode=${campaign.mode})`,
    `Mission mode: ${missionMode}`,
    `Project: ${project.projectName} (${project.workspaceKey})`,
    `Workspace path: ${project.workspacePath}`,
    `Project state: ${project.state} | iteration=${project.iteration} | consecutiveClean=${project.consecutiveClean}/${campaign.cleanIterationsRequired}`,
    `Examination baseline: ${
      project.iteration > 0 || project.lastExecutorHandbackId || project.verificationReceipt
        ? `examined (iterations=${project.iteration}, handbacks=${project.lastExecutorHandbackId ? "yes" : "none"}, verification=${project.verificationReceipt ? "recorded" : "none"})`
        : "NOT ESTABLISHED (unexamined project: choose a read-only investigation, do not wait)"
    }`,
    `Available producers: audit=${
      project.campaignId ? `open (${project.campaignId}, iteration ${project.iteration})` : "none"
    }; executor=${
      project.lastExecutorSessionId
        ? `${project.lastExecutorSessionId} (${project.bindingReconciliationStatus?.status ?? "bound"})`
        : "none (Host can resolve/create one on an authorized corrective dispatch)"
    }; handoff=${project.latestHandoffId ?? "none"}; verification=${
      project.verificationReceipt
        ? `receipt on ${project.verificationReceipt.sourceIdentity}`
        : "none"
    }; directReview=${project.directorDirectReview ? "in flight" : "none"}; executorWait=${
      project.executorWait?.layerRel ?? "none"
    }`,
    `Original task/goal: ${project.currentGoalSummary?.slice(0, 4_000) ?? "(none recorded — do not invent requirements)"}`,
    `Acceptance criteria: ${projCfg?.acceptanceCriteria?.trim() || "(none specified)"}`,
    `Executor session: ${project.lastExecutorSessionId ?? "none"} (${project.bindingReconciliationStatus?.status ?? "unbound"})`,
    `Latest executor handback: ${project.lastExecutorReplyId ?? "none"} :: ${project.lastExecutorReplySummary?.slice(0, 8_000) ?? "none"}`,
    `Executor tool receipts: ${project.lastExecutorToolReceipts?.slice(-16).join("; ") || "none"}`,
    `Current source identity: ${sourceIdentity} (previously audited: ${project.sourceIdentity ?? project.iterations.at(-1)?.sourceIdentity ?? "none"})`,
    `Verification receipt: ${
      project.verificationReceipt
        ? `src=${project.verificationReceipt.sourceIdentity}, tests=${String(project.verificationReceipt.testsPassed)}, build=${String(project.verificationReceipt.buildMatches)}`
        : "none"
    }`,
    `Unresolved findings (${openFindings.length}): ${
      openFindings.map((f) => `${f.id} [attempts=${f.attempts}] ${f.ticket}`).join("; ") || "none"
    }`,
    `Recent iterations: ${recentIterations || "none"}`,
    `Latest direct review: ${project.lastDirectReviewOutcome?.detail ?? "none"}`,
    `Prior strategy failures/escalations: level=${project.strategyLevel ?? 0}, active=${project.strategyDirective ?? "none"}, history=${priorStrategies || "none"}`,
    `No-change recoveries: ${project.noChangeRecoveries ?? 0}`,
    `Previous handoff: ${previousHandoffSummary ?? "none"}`,
    `Pending operations: auditCampaign=${project.campaignId ?? "none"}, executorWait=${project.executorWait?.layerRel ?? "none"}, feedbackRetry=${project.pendingFeedbackRetry?.handoffId ?? "none"}`,
    `Effective authority: ${grant ? `${grant.authoritySource} (${grant.scope}, goal=${grant.goalIngress})` : "unverified/none"}`,
    `Resource limits: callsUsed=${budget ? directorCommittedCalls(budget) : 0}/${budget?.unlimitedModelCalls ? "unlimited" : (budget?.modelCallLimit ?? "default")}, costCeiling=${cfg?.budgets.costCeiling ?? "none"}`,
    `Available actions: ${ZAICODE_DIRECTOR_SUPERVISORY_ACTIONS.join(", ")}`,
    `Authorized review specialist: ${cfg?.modelPolicy.specialists?.[project.workspaceKey]?.expertise ?? "none"}`,
  ].join("\n");
}

/** Extract and validate strict JSON from Director model output. */
export function parseSupervisoryDecisionPayload(
  rawText: string,
): { ok: true; proposal: ParsedSupervisoryProposal } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: "empty model response" };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = (fenced?.[1] ?? trimmed).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return { ok: false, error: "response does not contain a JSON object" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch (error) {
    return {
      ok: false,
      error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "decision payload must be a JSON object" };
  }
  const rec = parsed as Record<string, unknown>;
  const action = typeof rec.action === "string" ? rec.action.trim() : "";
  if (!VALID_ACTIONS.has(action)) {
    return {
      ok: false,
      error: `unsupported action "${action || "(empty)"}"; expected one of ${ZAICODE_DIRECTOR_SUPERVISORY_ACTIONS.join(", ")}`,
    };
  }
  const rationale = typeof rec.rationale === "string" ? rec.rationale.trim() : "";
  if (!rationale) {
    return { ok: false, error: "rationale must be a non-empty string" };
  }
  const evidenceRefs = Array.isArray(rec.evidenceRefs)
    ? rec.evidenceRefs
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 12)
    : [];
  const directive =
    typeof rec.directive === "string" && rec.directive.trim() ? rec.directive.trim() : null;
  const verificationScope =
    typeof rec.verificationScope === "string" && rec.verificationScope.trim()
      ? rec.verificationScope.trim()
      : null;
  const strategyChange =
    typeof rec.strategyChange === "string" && rec.strategyChange.trim()
      ? rec.strategyChange.trim()
      : null;

  return {
    ok: true,
    proposal: {
      action: action as ZaicodeDirectorSupervisoryAction,
      rationale: rationale.slice(0, 600),
      evidenceRefs,
      directive: directive ? directive.slice(0, 1200) : null,
      verificationScope: verificationScope ? verificationScope.slice(0, 500) : null,
      strategyChange: strategyChange ? strategyChange.slice(0, 500) : null,
    },
  };
}

/**
 * Host-side validation of a Director proposal.
 * The model NEVER grants authority, NEVER bypasses open findings into watching,
 * and NEVER overrides Stop/Pause.
 */
export function validateSupervisoryDecisionForHost(input: {
  proposal: ParsedSupervisoryProposal;
  campaign: ZaicodeAuditAutopilotCampaign;
  project: ZaicodeAuditAutopilotProject;
  authorityGranted: boolean;
}): { valid: boolean; reason: string | null } {
  const { proposal, campaign, project, authorityGranted } = input;
  if (campaign.state === "STOPPED" || campaign.state === "PAUSED") {
    return { valid: false, reason: `campaign is ${campaign.state}` };
  }
  if (campaign.missionPolicy?.revokedAt) {
    return { valid: false, reason: "mission authority is revoked" };
  }
  const openFindings = project.findings.filter((f) => !f.resolved);
  if (
    (proposal.action === "ENTER_WATCHING" || proposal.action === "VERIFY_COMPLETION") &&
    openFindings.length > 0
  ) {
    return {
      valid: false,
      reason: `cannot ${proposal.action} while ${openFindings.length} open finding(s) remain unresolved`,
    };
  }
  if (
    (proposal.action === "DISPATCH_CORRECTIVE_WORK" ||
      proposal.action === "CHANGE_REPAIR_STRATEGY") &&
    !authorityGranted
  ) {
    return {
      valid: false,
      reason: `${proposal.action} refused: no verified Host/SAIPEN authority for ${project.projectName}`,
    };
  }
  return { valid: true, reason: null };
}

/** Classify transient provider errors (429 / quota / 5xx / offline) into bounded cooldowns. */
export function classifyDirectorProviderFailure(error: unknown): {
  transientCooldownMs: number | null;
  unbilled: boolean;
  message: string;
  providerWide?: boolean;
} {
  const message = error instanceof Error ? error.message : String(error);
  const rec =
    error && typeof error === "object"
      ? (error as {
          code?: unknown;
          status?: unknown;
          notBilled?: unknown;
          retryAfterMs?: unknown;
          reasonCode?: unknown;
        })
      : {};
  const status = typeof rec.status === "number" ? rec.status : null;
  const code = typeof rec.code === "string" ? rec.code : "";
  const reasonCode = typeof rec.reasonCode === "string" ? rec.reasonCode : "";
  const explicitRetryAfter =
    typeof rec.retryAfterMs === "number" &&
    Number.isFinite(rec.retryAfterMs) &&
    rec.retryAfterMs > 0
      ? rec.retryAfterMs
      : null;
  const unbilled = rec.notBilled === true || code === "PRE_DISPATCH";

  if (status === 429 || /\b429\b|rate.?limit|quota|too many requests/i.test(message)) {
    return {
      transientCooldownMs: explicitRetryAfter ?? RATE_LIMIT_COOLDOWN_MS,
      unbilled,
      message,
      providerWide: status === 429,
    };
  }
  // A session-lifecycle race (e.g. the consult's one-shot generation colliding
  // with a just-finished executor turn whose executing flag has not cleared, or
  // a draft/session cleanup refused mid-execution) is transient by nature: the
  // window passes within seconds and the same consult then succeeds. Falling
  // back permanently here is exactly the "stops over trifles" failure mode.
  if (
    reasonCode === "fault.command.sessionBusy" ||
    code === "fault.command.sessionBusy" ||
    /cannot delete session|session busy|actively executing|session runtime changed|delete deferred|deleteDeferred/i.test(
      message,
    )
  ) {
    return {
      transientCooldownMs: explicitRetryAfter ?? SESSION_RACE_COOLDOWN_MS,
      unbilled,
      message,
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    (status !== null && status >= 500 && status <= 599) ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    (error instanceof Error && error.name === "TimeoutError") ||
    /unavailable|temporarily|503|502|504|timed?\s*out|timeout|overloaded|provider not configured|api key (?:is )?(?:missing|required)/i.test(
      message,
    )
  ) {
    return {
      transientCooldownMs: explicitRetryAfter ?? DEFAULT_PROVIDER_COOLDOWN_MS,
      unbilled,
      message,
      providerWide:
        (error instanceof Error && error.name === "TimeoutError") ||
        status === 401 ||
        status === 403,
    };
  }
  return { transientCooldownMs: null, unbilled, message };
}

/**
 * Execute ONE independent Director supervisory decision using the non-blocking
 * 3-phase lock strategy (never holds the campaign lock across network inference).
 */
export async function runDirectorSupervisoryDecisionNonBlocking(input: {
  deps: ZaicodeAuditAutopilotDeps;
  store: ZaicodeAuditAutopilotStore;
  autopilotId: string;
  workspaceKey: string;
  sourceIdentity: string;
  inputKey: string;
  signal: AbortSignal;
  now: () => string;
  commit: (campaign: ZaicodeAuditAutopilotCampaign, at: string) => void;
}): Promise<SupervisoryDecisionOutcome> {
  const { deps, store, autopilotId, workspaceKey, sourceIdentity, inputKey, signal, now, commit } =
    input;
  const generate = deps.generateDirectorText;
  if (!generate) {
    return {
      kind: "NO_MODEL_ROUTE",
      decision: null,
      reason: "Host has no Director model route; using deterministic Host transition",
    };
  }

  const startedAt = now();
  const decisionId = `sup-dec:${randomUUID()}`;
  let reservationKey = `director-supervise:${decisionId}:1`;

  const noteConsult = (
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
    outcome: ZaicodeDirectorSupervisoryConsult["outcome"],
    reason: string,
    nextEligibleAt: string | null = null,
    providerId?: string,
  ): void => {
    project.lastSupervisoryConsult = {
      inputKey,
      decisionId,
      sourceIdentity,
      generation: campaign.missionGeneration ?? 1,
      outcome,
      at,
      reason,
      nextEligibleAt,
      ...(providerId ? { providerId } : {}),
    };
    if (outcome === "COOLDOWN" || outcome === "RESOURCE_REFUSED")
      project.directorStopReason = "WAITING_RESOURCE";
    else if (project.directorStopReason === "WAITING_RESOURCE") project.directorStopReason = null;
    campaign.updatedAt = at;
  };

  /**
   * Round 2: stamp a stale SKIPPED consult with exponential backoff instead
   * of `finishedAt` (immediately eligible -- the livelock). The streak lives
   * on the consult record itself: it continues only while the SAME inputKey
   * keeps going stale, and resets on a fresh decision (DECIDED/FALLBACK) or
   * an inputKey change. Returns the stamped eligibility time.
   */
  const noteStaleConsult = (
    campaign: ZaicodeAuditAutopilotCampaign,
    project: ZaicodeAuditAutopilotProject,
    at: string,
    reason: string,
  ): string => {
    const prior = project.lastSupervisoryConsult;
    const sameInput = prior?.inputKey === inputKey;
    const streak = sameInput ? (prior?.staleStreak ?? 0) + 1 : 1;
    const nextEligibleAt = new Date(Date.parse(at) + directorStaleBackoffMs(streak)).toISOString();
    noteConsult(campaign, project, at, "SKIPPED", reason, nextEligibleAt);
    const stamped = project.lastSupervisoryConsult;
    if (stamped) stamped.staleStreak = streak;
    return nextEligibleAt;
  };

  const reserveAttempt = (
    campaign: ZaicodeAuditAutopilotCampaign,
    at: string,
    key: string,
  ): { reason: string; nextEligibleAt: string | null } | null => {
    const config = campaign.directorConfig!;
    const budget = (campaign.directorBudget ??= createInitialDirectorBudget(
      campaign.mode,
      campaign.maxIterations,
      config,
    ));
    if (campaign.missionPolicy) {
      campaign.missionPolicy = clearExpiredMissionCooldown(campaign.missionPolicy, at);
      directorCommittedCalls(budget);
      const admission = admitDirectorMission({
        policy: campaign.missionPolicy,
        budget,
        nowIso: at,
        requiredCalls: 1,
      });
      if (!admission.allowed) {
        return { reason: admission.reason, nextEligibleAt: admission.nextEligibleAt };
      }
    }
    const reserved = reserveDirectorDispatches(budget, {
      reservationKey: key,
      auditCampaignId: `supervise:${decisionId}`,
      workspaceKey,
      calls: 1,
      isNewIteration: false,
      costCeiling: config.budgets.costCeiling,
      unlimitedModelCalls: budget.unlimitedModelCalls === true,
      at,
    });
    if (reserved.reserved) return null;
    const reservationMightClear =
      reserved.reason === "MODEL_CALL_LIMIT" && (budget.modelDispatchesReserved ?? 0) > 0;
    return {
      reason: reserved.reason,
      // A hard budget refusal (limit/cost ceiling with nothing in flight)
      // clears only when budget or config changes; the bounded retry lets
      // the tick re-consult (and re-refuse truthfully) instead of parking
      // the project forever behind a null eligibility time.
      nextEligibleAt: reservationMightClear
        ? new Date(Date.parse(at) + SESSION_RACE_COOLDOWN_MS).toISOString()
        : new Date(Date.parse(at) + RESOURCE_REFUSED_RETRY_MS).toISOString(),
    };
  };

  type Prepared =
    | { done: true; outcome: SupervisoryDecisionOutcome }
    | {
        done: false;
        workspacePath: string;
        modelId: string;
        providerId: string;
        generation: number;
        missionMode: ZaicodeDirectorMissionMode;
        contextText: string;
        targetSessionId: string | null;
      };

  // Phase 1: short lock — check Stop/Pause/mission policy, reserve budget, persist pending decision.
  const prepared: Prepared = await store.withCampaign(autopilotId, () => {
    const campaign = store.load(autopilotId);
    if (!campaign?.directorConfig?.enabled || signal.aborted) {
      return {
        done: true,
        outcome: {
          kind: "SKIPPED_STOPPED",
          decision: null,
          reason: "campaign is not an active Director campaign",
        },
      };
    }
    if (
      campaign.state === "STOPPED" ||
      campaign.state === "PAUSED" ||
      campaign.missionPolicy?.revokedAt
    ) {
      return {
        done: true,
        outcome: {
          kind: "SKIPPED_STOPPED",
          decision: null,
          reason: `campaign is ${campaign.state}`,
        },
      };
    }
    const project = campaign.projects.find((p) => p.workspaceKey === workspaceKey);
    if (
      !project ||
      project.autopilotEnabled === false ||
      project.stop ||
      project.state !== "RUNNING" ||
      project.campaignId !== null
    ) {
      return {
        done: true,
        outcome: {
          kind: "SKIPPED_STOPPED",
          decision: null,
          reason: "project is stopped or paused",
        },
      };
    }
    if (
      directorSupervisoryInputKey(campaign, project, sourceIdentity) !== inputKey ||
      project.pendingSupervisoryDecision
    ) {
      // Phase-1 stale: a project record exists here, so stamp the same
      // backoff as Phase 3 (round 2). The stamp is keyed to THIS consult's
      // inputKey; tryOpen honours nextEligibleAt only for a consult whose
      // inputKey still matches, so a genuinely changed input (new
      // sourceIdentity) is never delayed by a predecessor's backoff, while
      // the pending-owner race on the same input backs off exponentially.
      const reason = "consultation input or owner changed before admission";
      const fromPending = Boolean(project.pendingSupervisoryDecision);
      let nextEligibleAt: string | null = null;
      if (fromPending) {
        noteStaleConsult(campaign, project, startedAt, reason);
        nextEligibleAt = project.lastSupervisoryConsult?.nextEligibleAt ?? null;
        commit(campaign, startedAt);
      } else {
        // Input already changed: the stale consult's inputKey no longer
        // describes the project, so a stamp here would be keyed to dead
        // facts and tryOpen would ignore it anyway. Record the streak for
        // provenance (captured BEFORE noteConsult overwrites the record)
        // with no eligibility claim.
        const priorStreak =
          project.lastSupervisoryConsult?.inputKey === inputKey
            ? (project.lastSupervisoryConsult.staleStreak ?? 0)
            : 0;
        noteConsult(campaign, project, startedAt, "SKIPPED", reason, null);
        const stamped = project.lastSupervisoryConsult;
        if (stamped) stamped.staleStreak = priorStreak + 1;
        nextEligibleAt = stamped?.nextEligibleAt ?? null;
        commit(campaign, startedAt);
      }
      return {
        done: true,
        outcome: {
          kind: "SKIPPED_STALE",
          decision: null,
          reason,
          nextEligibleAt,
        },
      };
    }

    const resolved = resolveDirectorModel(campaign.directorConfig, project.workspaceKey);
    if (!resolved.modelId || resolved.failClosed) {
      const reason = `Director model unavailable (${resolved.modelId ?? "none"})`;
      // A missing route is recoverable when the provider config changes.
      // Without an explicit eligibility time the heartbeat treats this as a
      // permanent park and never retries, so the campaign waits forever.
      noteConsult(
        campaign,
        project,
        startedAt,
        "RESOURCE_REFUSED",
        reason,
        new Date(Date.parse(startedAt) + DEFAULT_PROVIDER_COOLDOWN_MS).toISOString(),
      );
      commit(campaign, startedAt);
      return {
        done: true,
        outcome: { kind: "NO_MODEL_ROUTE", decision: null, reason },
      };
    }

    const providerId = parseModelPickerValue(resolved.modelId).providerId;
    let providerAvailableAt: string | null = null;
    for (const active of store.list()) {
      for (const sibling of active.projects) {
        const consult = sibling.lastSupervisoryConsult;
        if (consult?.providerId !== providerId || !consult.nextEligibleAt) continue;
        if (Date.parse(consult.nextEligibleAt) > Date.parse(providerAvailableAt ?? startedAt)) {
          providerAvailableAt = consult.nextEligibleAt;
        }
      }
    }
    if (providerAvailableAt) {
      const reason = `Director provider ${providerId} is cooling down`;
      noteConsult(campaign, project, startedAt, "COOLDOWN", reason, providerAvailableAt);
      commit(campaign, startedAt);
      return {
        done: true,
        outcome: { kind: "COOLDOWN", decision: null, reason, nextEligibleAt: providerAvailableAt },
      };
    }

    const refused = reserveAttempt(campaign, startedAt, reservationKey);
    if (refused) {
      const reason = `Director model call refused (${refused.reason})`;
      noteConsult(campaign, project, startedAt, "RESOURCE_REFUSED", reason, refused.nextEligibleAt);
      commit(campaign, startedAt);
      return { done: true, outcome: { kind: "SKIPPED_BUDGET", decision: null, reason } };
    }

    const generation = campaign.missionGeneration ?? 1;
    const missionMode = resolveMissionMode(campaign, project);
    project.missionMode = missionMode;
    project.pendingSupervisoryDecision = {
      decisionId,
      startedAt,
      generation,
      sourceIdentity,
      inputKey,
      reservationKey,
      modelId: resolved.modelId,
    };
    const prevHandoff = project.latestHandoffId
      ? loadDirectorHandoffArtifact(store.root(), campaign.autopilotId, project.latestHandoffId)
      : null;
    const contextText = buildSupervisoryContextText({
      campaign,
      project,
      sourceIdentity,
      missionMode,
      previousHandoffSummary: prevHandoff
        ? `${prevHandoff.handoffId} (${prevHandoff.deliveryState}, findings=${prevHandoff.findings.length}, reaudit=${prevHandoff.reauditOutcome ?? "pending"})`
        : null,
      at: startedAt,
    });
    campaign.updatedAt = startedAt;
    commit(campaign, startedAt);

    return {
      done: false,
      workspacePath: project.workspacePath,
      modelId: resolved.modelId,
      providerId,
      generation,
      missionMode,
      contextText,
      targetSessionId: project.lastExecutorSessionId ?? null,
    };
  });

  if (prepared.done) return prepared.outcome;

  // Phase 2: non-blocking model inference OUTSIDE campaign lock (bounded schema correction).
  let effectiveModel = prepared.modelId;
  let parsedProposal: ParsedSupervisoryProposal | null = null;
  let parseFailureReason: string | null = null;
  let providerFailure: ReturnType<typeof classifyDirectorProviderFailure> | null = null;
  let correctionRefusal: { reason: string; nextEligibleAt: string | null } | null = null;
  let attemptOutcome: "NOT_DISPATCHED" | "COMPLETED" | "UNCERTAIN" = "NOT_DISPATCHED";
  let attempts = 0;

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    // SAIFREN pool gate: the Phase-1 resolved model decides the persona head.
    { role: "system", content: buildDirectorSupervisorySystemPrompt(prepared.modelId) },
    {
      role: "user",
      content: sourceIdentity.startsWith("partial:")
        ? `${prepared.contextText}\nThe source identity is partial. Diagnose what evidence is missing and specify how to obtain it. No execution or conclusion is authorized under this identity.`
        : prepared.contextText,
    },
  ];

  for (let attempt = 1; attempt <= MAX_SCHEMA_CORRECTION_ATTEMPTS; attempt += 1) {
    try {
      signal.throwIfAborted();
      attempts += 1;
      attemptOutcome = "UNCERTAIN";
      const reply = await generate({
        operationId: reservationKey,
        workspacePath: prepared.workspacePath,
        modelId: prepared.modelId,
        messages,
        maxOutputTokens: 1024,
      });
      attemptOutcome = "COMPLETED";
      effectiveModel = reply.modelIdentity || prepared.modelId;
      const parsed = parseSupervisoryDecisionPayload(reply.text);
      if (parsed.ok) {
        parsedProposal = parsed.proposal;
        parseFailureReason = null;
        break;
      }
      parseFailureReason = parsed.error;
      if (attempt < MAX_SCHEMA_CORRECTION_ATTEMPTS) {
        const correctionKey = `director-supervise:${decisionId}:${attempt + 1}`;
        correctionRefusal = await store.withCampaign(autopilotId, () => {
          const campaign = store.load(autopilotId);
          const project = campaign?.projects.find((entry) => entry.workspaceKey === workspaceKey);
          if (
            !campaign?.directorConfig?.enabled ||
            !project ||
            signal.aborted ||
            campaign.state === "STOPPED" ||
            campaign.state === "PAUSED" ||
            campaign.missionPolicy?.revokedAt ||
            project.state !== "RUNNING" ||
            project.pendingSupervisoryDecision?.decisionId !== decisionId ||
            directorSupervisoryInputKey(campaign, project, sourceIdentity) !== inputKey
          ) {
            return {
              reason: "consultation input or owner changed before schema correction",
              nextEligibleAt: null,
            };
          }
          const at = now();
          settleDirectorSingleReservation(campaign.directorBudget!, reservationKey, 1, at);
          const refused = reserveAttempt(campaign, at, correctionKey);
          if (!refused) project.pendingSupervisoryDecision.reservationKey = correctionKey;
          commit(campaign, at);
          return refused;
        });
        if (correctionRefusal) break;
        reservationKey = correctionKey;
        attemptOutcome = "NOT_DISPATCHED";
        messages.push(
          { role: "assistant", content: reply.text.slice(0, 800) },
          {
            role: "user",
            content: `Your previous response was invalid (${parsed.error}). Return ONLY a valid JSON object matching the required supervisory schema.`,
          },
        );
      }
    } catch (error) {
      providerFailure = classifyDirectorProviderFailure(error);
      if (providerFailure.unbilled) attemptOutcome = "NOT_DISPATCHED";
      break;
    }
  }

  const revalidationDeadline = new AbortController();
  const liveSource =
    parsedProposal && !signal.aborted
      ? await withDeadline(
          // 推理期间源码可发生未上报的修改。最终决策必须绑定重新读取的字节。
          Promise.resolve().then(() =>
            deps.audit.sourceIdentityOf(
              prepared.workspacePath,
              AbortSignal.any([signal, revalidationDeadline.signal]),
              { fresh: true },
            ),
          ),
          deps.observationTimeoutMs ?? 30_000,
          "supervisory source revalidation",
          (error) => revalidationDeadline.abort(error),
        ).catch(() => null)
      : null;
  const finishedAt = now();

  // Phase 3: short lock — recheck Stop/Pause, generation, source drift, validate & commit once.
  return store.withCampaign(autopilotId, () => {
    const campaign = store.load(autopilotId);
    if (!campaign) {
      return {
        kind: "SKIPPED_STOPPED",
        decision: null,
        reason: "campaign disappeared during inference",
      };
    }
    const project = campaign.projects.find((p) => p.workspaceKey === workspaceKey);
    const ownsDecision =
      project?.pendingSupervisoryDecision?.decisionId === decisionId &&
      project.pendingSupervisoryDecision.reservationKey === reservationKey;
    const budget = campaign.directorBudget;
    const settled =
      budget &&
      (attemptOutcome === "NOT_DISPATCHED"
        ? releaseDirectorReservation(budget, reservationKey, finishedAt)
        : settleDirectorSingleReservation(
            budget,
            reservationKey,
            attemptOutcome === "COMPLETED" ? 1 : 0,
            finishedAt,
            attemptOutcome === "UNCERTAIN",
          ));
    if (!ownsDecision || !project) {
      if (settled) commit(campaign, finishedAt);
      return {
        kind: "SKIPPED_STALE",
        decision: null,
        reason: "consultation no longer owns the pending decision",
      };
    }
    project.pendingSupervisoryDecision = null;

    // Never reopen a stopped, paused, or revoked mission after late inference.
    if (
      signal.aborted ||
      campaign.state === "STOPPED" ||
      campaign.state === "PAUSED" ||
      campaign.missionPolicy?.revokedAt ||
      !campaign.directorConfig?.enabled ||
      project.autopilotEnabled === false ||
      project.state !== "RUNNING" ||
      project.campaignId !== null
    ) {
      // A stopped/cancelled mission is not a stale livelock: the operator's
      // Stop/Pause owns the next tick, so eligibility stays finishedAt and
      // no backoff is stamped (round 2 scopes the backoff to SKIPPED_STALE).
      noteConsult(
        campaign,
        project,
        finishedAt,
        "SKIPPED",
        "consultation cancelled or no longer eligible",
        finishedAt,
      );
      commit(campaign, finishedAt);
      return {
        kind: "SKIPPED_STOPPED",
        decision: null,
        reason: "late supervisory reply discarded because mission was stopped, paused, or revoked",
      };
    }

    if (
      directorSupervisoryInputKey(campaign, project, sourceIdentity) !== inputKey ||
      (liveSource && liveSource !== "unknown" && liveSource !== sourceIdentity)
    ) {
      const reason = "consultation input changed during inference";
      // Keyed to the input that went stale: tryOpen gates on
      // consult.inputKey === current inputKey, so the same-input livelock
      // backs off while a real source change consults immediately.
      const nextEligibleAt = noteStaleConsult(campaign, project, finishedAt, reason);
      commit(campaign, finishedAt);
      return {
        kind: "SKIPPED_STALE",
        decision: null,
        reason,
        nextEligibleAt,
      };
    }
    if (parsedProposal && (!liveSource || liveSource === "unknown")) {
      const reason = "source identity could not be verified after inference";
      const nextEligibleAt = new Date(
        Date.parse(finishedAt) + DEFAULT_PROVIDER_COOLDOWN_MS,
      ).toISOString();
      noteConsult(campaign, project, finishedAt, "COOLDOWN", reason, nextEligibleAt);
      commit(campaign, finishedAt);
      return { kind: "COOLDOWN", decision: null, reason, nextEligibleAt };
    }
    if (correctionRefusal) {
      const reason = `Director schema correction refused: ${correctionRefusal.reason}`;
      noteConsult(
        campaign,
        project,
        finishedAt,
        "RESOURCE_REFUSED",
        reason,
        correctionRefusal.nextEligibleAt,
      );
      commit(campaign, finishedAt);
      return { kind: "SKIPPED_BUDGET", decision: null, reason };
    }

    // A provider cooldown belongs to the actual route, leaving unrelated
    // providers and mechanical executor observation eligible.
    if (providerFailure) {
      const failureReason =
        redactSensitivePreview(providerFailure.message, 300) ?? "provider operation failed";
      if (providerFailure.transientCooldownMs) {
        const nextEligibleAt = new Date(
          Date.parse(finishedAt) + providerFailure.transientCooldownMs,
        ).toISOString();
        appendBoundedDirectorEvent(store, campaign, {
          id: `sup-cooldown:${decisionId}`,
          at: finishedAt,
          kind: "OPERATOR_REQUESTED_REVIEW",
          key: `sup-cooldown|${campaign.autopilotId}|${workspaceKey}|${decisionId}`,
          project: project.projectName,
          workspaceKey: project.workspaceKey,
          state: "WAITING_RESOURCE",
          stage: null,
          sourceHead: sourceIdentity,
          modelIdentity: effectiveModel,
          policyFingerprint: null,
          sourceOrigin: "remediation",
          evidence: [`supervisoryCooldown ${nextEligibleAt}`, `providerError ${failureReason}`],
        });
        noteConsult(
          campaign,
          project,
          finishedAt,
          "COOLDOWN",
          failureReason,
          nextEligibleAt,
          providerFailure.providerWide ? prepared.providerId : undefined,
        );
        commit(campaign, finishedAt);
        return {
          kind: "COOLDOWN",
          decision: null,
          reason: `Director consultation should retry after ${nextEligibleAt}: ${failureReason}`,
          nextEligibleAt,
        };
      }
      appendBoundedDirectorEvent(store, campaign, {
        id: `sup-fallback:${decisionId}`,
        at: finishedAt,
        kind: "OPERATOR_REQUESTED_REVIEW",
        key: `sup-fallback|${campaign.autopilotId}|${workspaceKey}|${decisionId}`,
        project: project.projectName,
        workspaceKey: project.workspaceKey,
        state: "READY_FOR_REVIEW",
        stage: null,
        sourceHead: sourceIdentity,
        modelIdentity: effectiveModel,
        policyFingerprint: null,
        sourceOrigin: "remediation",
        evidence: [
          `supervisoryModelCallFailed ${failureReason}`,
          "fallback deterministicHostSupervision",
        ],
      });
      noteConsult(campaign, project, finishedAt, "FALLBACK", failureReason);
      commit(campaign, finishedAt);
      return {
        kind: "FALLBACK_DETERMINISTIC",
        decision: null,
        reason: `Director supervisory model call failed (${failureReason})`,
      };
    }

    if (!parsedProposal) {
      appendBoundedDirectorEvent(store, campaign, {
        id: `sup-invalid:${decisionId}`,
        at: finishedAt,
        kind: "OPERATOR_REQUESTED_REVIEW",
        key: `sup-invalid|${campaign.autopilotId}|${workspaceKey}|${decisionId}`,
        project: project.projectName,
        workspaceKey: project.workspaceKey,
        state: "READY_FOR_REVIEW",
        stage: null,
        sourceHead: sourceIdentity,
        modelIdentity: effectiveModel,
        policyFingerprint: null,
        sourceOrigin: "remediation",
        evidence: [
          `supervisoryInvalid after ${attempts} attempts: ${parseFailureReason ?? "malformed decision"}`,
          "fallback deterministicHostSupervision",
        ],
      });
      noteConsult(
        campaign,
        project,
        finishedAt,
        "FALLBACK",
        parseFailureReason ?? "malformed decision",
      );
      commit(campaign, finishedAt);
      return {
        kind: "FALLBACK_DETERMINISTIC",
        decision: null,
        reason: `invalid Director decision after bounded correction (${parseFailureReason ?? "malformed"}); continuing with deterministic Host fallback`,
      };
    }

    const authorityGranted =
      Boolean(campaign.grants?.[project.workspaceKey]) &&
      campaign.state !== "WAITING_AUTHORIZATION";
    const validation = validateSupervisoryDecisionForHost({
      proposal: parsedProposal,
      campaign,
      project,
      authorityGranted,
    });

    const decision: ZaicodeDirectorSupervisoryDecision = {
      decisionId,
      at: finishedAt,
      workspaceKey: project.workspaceKey,
      missionMode: prepared.missionMode,
      generation: prepared.generation,
      sourceIdentity,
      inputKey,
      modelIdentity: effectiveModel,
      action: parsedProposal.action,
      rationale: parsedProposal.rationale,
      evidenceRefs: parsedProposal.evidenceRefs,
      directive: parsedProposal.directive,
      verificationScope: parsedProposal.verificationScope,
      strategyChange: parsedProposal.strategyChange,
      targetSessionId: prepared.targetSessionId,
      hostValidated: validation.valid,
      hostRejectionReason: validation.reason,
      dispatchedActionId: null,
    };

    project.lastSupervisoryDecision = decision;
    appendBoundedDirectorEvent(store, campaign, {
      id: `sup-dec:${decisionId}`,
      at: finishedAt,
      kind: "OPERATOR_REQUESTED_REVIEW",
      key: `sup-dec|${campaign.autopilotId}|${workspaceKey}|${decisionId}`,
      project: project.projectName,
      workspaceKey: project.workspaceKey,
      state: validation.valid ? "READY_FOR_REVIEW" : "BLOCKED",
      stage: null,
      sourceHead: sourceIdentity,
      modelIdentity: effectiveModel,
      policyFingerprint: null,
      sourceOrigin: "remediation",
      evidence: [
        `supervisoryDecision ${decision.action} (${validation.valid ? "HOST_VALIDATED" : `HOST_REFUSED: ${validation.reason}`})`,
        `decisionId ${decisionId}`,
        `missionMode ${decision.missionMode}`,
        `rationale ${redactSensitivePreview(decision.rationale, 400) ?? decision.rationale}`,
        ...(decision.directive
          ? [`directive ${redactSensitivePreview(decision.directive, 400) ?? decision.directive}`]
          : []),
        ...(decision.strategyChange
          ? [
              `strategyChange ${redactSensitivePreview(decision.strategyChange, 300) ?? decision.strategyChange}`,
            ]
          : []),
        ...decision.evidenceRefs.map((ref) => `ref ${ref}`),
      ],
    });
    noteConsult(
      campaign,
      project,
      finishedAt,
      validation.valid ? "DECIDED" : "FALLBACK",
      validation.reason ?? decision.action,
    );
    commit(campaign, finishedAt);

    return {
      kind: "DECIDED",
      decision,
      reason: validation.valid
        ? `Director decided ${decision.action}: ${decision.rationale}`
        : `Host refused Director decision ${decision.action}: ${validation.reason}`,
    };
  });
}
