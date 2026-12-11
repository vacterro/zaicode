/**
 * T-619 / SAIHANDOFF-25 §11C & §13:
 * 1. Host-backed Director model chat that NEVER holds the campaign lock across
 *    slow network inference (Stop/step/monitoring remain responsive), deduplicates
 *    duplicate `operationId` requests with zero duplicate billing, preserves billed
 *    calls on post-dispatch failure, and fails closed on explicit invalid workspaceKey.
 * 2. Durable monotonic live stream collection that NEVER renumbers historical
 *    events across window shifts, wave session switches, or Host restarts.
 */

import {
  zaicodeAuditAutopilotPause,
  zaicodeAuditAutopilotResume,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeDirectorChatActionKind,
  type ZaicodeDirectorChatActionReceipt,
  type ZaicodeDirectorChatRequest,
  type ZaicodeDirectorChatResult,
  type ZaicodeDirectorLifecycleRecord,
  type ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import type { ZaicodeAuditAutopilotDeps } from "./zaicodeAuditAutopilotPorts.js";
import type { ZaicodeAuditAutopilotStore } from "./zaicodeAuditAutopilotStore.js";
import { resolveDirectorModel } from "./zaicodeDirectorModelBinding.js";
import { composeDirectorPrompt } from "./zaicodeDirectorPolicy.js";
import {
  directorCommittedCalls,
  releaseDirectorReservation,
  reserveDirectorDispatches,
} from "./zaicodeDirectorBudget.js";
import {
  appendBoundedDirectorEvent,
  reopenProjectForDirectorReview,
} from "./zaicodeDirectorAutopilotHelpers.js";
import {
  ZAICODE_DIRECTOR_ORIGIN,
  ZAICODE_DIRECTOR_PRODUCER_ID,
} from "./zaicodeDirectorSessionMessage.js";
import {
  projectAuditWavesToDirectorStream,
  projectLifecycleRecordsToDirectorStream,
  projectSessionEventsToDirectorStream,
  redactSensitivePreview,
} from "./zaicodeDirectorLiveEvents.js";

const VALID_CHAT_ACTION_KINDS = new Set<ZaicodeDirectorChatActionKind>([
  "DISPATCH_EXECUTOR_INSTRUCTION",
  "REQUEST_PROJECT_AUDIT",
  "SET_PROJECT_GOAL",
  "PAUSE_CAMPAIGN",
  "RESUME_CAMPAIGN",
]);

export interface ParsedDirectorChatAction {
  kind: ZaicodeDirectorChatActionKind;
  workspaceKey: string | null;
  instruction?: string | null;
  directive?: string | null;
  goalSummary?: string | null;
  acceptanceCriteria?: string | null;
  reason?: string | null;
}

/**
 * Extract an optional ```director-actions [...]``` JSON block from a Director
 * model reply and return the clean operator-facing text plus validated action
 * proposals. Malformed blocks are ignored safely (fail-closed).
 */
export function parseDirectorChatActions(rawText: string): {
  cleanText: string;
  actions: ParsedDirectorChatAction[];
} {
  const blockRe = /```director-actions\s*([\s\S]*?)```/i;
  const match = blockRe.exec(rawText);
  if (!match) return { cleanText: rawText.trim(), actions: [] };
  const cleanText = rawText.replace(blockRe, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!.trim());
  } catch {
    return { cleanText: cleanText || rawText.trim(), actions: [] };
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const actions: ParsedDirectorChatAction[] = [];
  for (const item of items.slice(0, 6)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind.trim() : "";
    if (!VALID_CHAT_ACTION_KINDS.has(kind as ZaicodeDirectorChatActionKind)) continue;
    actions.push({
      kind: kind as ZaicodeDirectorChatActionKind,
      workspaceKey:
        typeof rec.workspaceKey === "string" && rec.workspaceKey.trim()
          ? rec.workspaceKey.trim()
          : null,
      instruction:
        typeof rec.instruction === "string" && rec.instruction.trim()
          ? rec.instruction.trim().slice(0, 2000)
          : null,
      directive:
        typeof rec.directive === "string" && rec.directive.trim()
          ? rec.directive.trim().slice(0, 1000)
          : null,
      goalSummary:
        typeof rec.goalSummary === "string" && rec.goalSummary.trim()
          ? rec.goalSummary.trim().slice(0, 500)
          : null,
      acceptanceCriteria:
        typeof rec.acceptanceCriteria === "string" && rec.acceptanceCriteria.trim()
          ? rec.acceptanceCriteria.trim().slice(0, 1500)
          : null,
      reason:
        typeof rec.reason === "string" && rec.reason.trim()
          ? rec.reason.trim().slice(0, 300)
          : null,
    });
  }
  return { cleanText: cleanText || "Director action processed.", actions };
}

function collectRecentDirectorChatTurns(
  store: ZaicodeAuditAutopilotStore,
  campaign: ZaicodeAuditAutopilotCampaign,
): Array<{ role: "user" | "assistant"; content: string }> {
  const events: readonly ZaicodeDirectorLifecycleRecord[] =
    store.readDirectorEvents?.(campaign.autopilotId) ?? campaign.directorEvents ?? [];
  const turns: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const ev of events) {
    if (!ev.key?.startsWith(`director-chat|${campaign.autopilotId}|`)) continue;
    const promptLine = ev.evidence?.find((l) => l.startsWith("directorChatPrompt "));
    const replyLine = ev.evidence?.find((l) => l.startsWith("directorChatReply "));
    if (!promptLine || !replyLine) continue;
    turns.push(
      { role: "user", content: promptLine.slice("directorChatPrompt ".length).trim() },
      { role: "assistant", content: replyLine.slice("directorChatReply ".length).trim() },
    );
  }
  return turns.slice(-12);
}

const inFlightChatOps = new Map<string, Promise<ZaicodeDirectorChatResult>>();

function findPersistedChatResult(
  store: ZaicodeAuditAutopilotStore,
  campaign: ZaicodeAuditAutopilotCampaign,
  operationId: string,
): ZaicodeDirectorChatResult | null {
  const key = `director-chat|${campaign.autopilotId}|${operationId}`;
  const events: readonly ZaicodeDirectorLifecycleRecord[] =
    store.readDirectorEvents?.(campaign.autopilotId) ?? campaign.directorEvents ?? [];
  const existing = events.find((record) => record.key === key);
  if (!existing) return null;
  const ev = existing.evidence ?? [];
  const reply = ev.find((l) => l.startsWith("directorChatReply "))?.slice("directorChatReply ".length).trim() ?? null;
  const err = ev.find((l) => l.startsWith("directorChatError "))?.slice("directorChatError ".length).trim() ?? null;
  const budgetRemaining =
    campaign.directorBudget && campaign.directorBudget.unlimitedModelCalls !== true
      ? Math.max(0, campaign.directorBudget.modelCallLimit - directorCommittedCalls(campaign.directorBudget))
      : null;
  return {
    ok: !err,
    operationId,
    autopilotId: campaign.autopilotId,
    workspaceKey: existing.workspaceKey || null,
    modelIdentity: existing.modelIdentity ?? campaign.directorConfig?.modelId ?? null,
    text: err ? null : (reply ?? ""),
    error: err,
    at: existing.at,
    budgetRemaining,
    persistedEventId: existing.id,
  };
}

function isExplicitlyUnbilledError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { notBilled?: unknown; code?: unknown };
  if (rec.notBilled === true) return true;
  if (
    typeof rec.code === "string" &&
    (rec.code === "ECONNREFUSED" || rec.code === "ENOTFOUND" || rec.code === "MODEL_UNAVAILABLE" || rec.code === "PRE_DISPATCH")
  ) {
    return true;
  }
  return false;
}

/**
 * Execute one real operator question against the selected Director model using
 * a 3-phase non-blocking lock strategy so Stop/step/monitoring are never blocked
 * during network inference.
 */
export async function runDirectorModelChatNonBlocking(
  deps: ZaicodeAuditAutopilotDeps,
  store: ZaicodeAuditAutopilotStore,
  request: ZaicodeDirectorChatRequest,
  now: () => string,
  commit: (campaign: ZaicodeAuditAutopilotCampaign, ts: string) => void,
): Promise<ZaicodeDirectorChatResult> {
  const prompt = request.prompt.trim();
  const operationId = request.operationId.trim() || `director-chat:${Date.now()}`;
  const dedupKey = `${request.autopilotId}::${operationId}`;
  const inFlight = inFlightChatOps.get(dedupKey);
  if (inFlight) return inFlight;

  const task = (async (): Promise<ZaicodeDirectorChatResult> => {
    const startedAt = now();
    type PreparedPhase =
      | { done: true; result: ZaicodeDirectorChatResult }
      | {
          done: false;
          workspaceKey: string;
          workspacePath: string;
          projectName: string;
          modelId: string;
          sourceHead: string;
          policyFingerprint: string;
          systemPrompt: string;
          historyMessages: Array<{ role: "user" | "assistant"; content: string }>;
          reservationKey: string;
          allowActions: boolean;
        };

    // Phase 1: short lock to validate, deduplicate, compose evidence, and reserve budget.
    const prepared: PreparedPhase = await store.withCampaign(request.autopilotId, () => {
      const campaign = store.load(request.autopilotId);
      if (!campaign) {
        return {
          done: true,
          result: {
            ok: false,
            operationId,
            autopilotId: request.autopilotId,
            workspaceKey: request.workspaceKey ?? null,
            modelIdentity: null,
            text: null,
            error: `Director campaign ${request.autopilotId} was not found.`,
            at: startedAt,
            budgetRemaining: null,
            persistedEventId: null,
          },
        };
      }

      // Duplicate operationId returns exact persisted result with zero extra calls.
      const prior = findPersistedChatResult(store, campaign, operationId);
      if (prior) return { done: true, result: prior };

      const requestedWs = request.workspaceKey?.trim() ?? "";
      if (requestedWs) {
        const matched = campaign.projects.find((p) => p.workspaceKey === requestedWs);
        if (!matched) {
          return {
            done: true,
            result: {
              ok: false,
              operationId,
              autopilotId: campaign.autopilotId,
              workspaceKey: requestedWs,
              modelIdentity: null,
              text: null,
              error: `Workspace "${requestedWs}" is not part of Director campaign ${campaign.autopilotId}.`,
              at: startedAt,
              budgetRemaining: null,
              persistedEventId: null,
            },
          };
        }
      }

      const targetProject = requestedWs
        ? campaign.projects.find((p) => p.workspaceKey === requestedWs)!
        : campaign.projects[0] ?? null;

      if (!prompt) {
        return {
          done: true,
          result: {
            ok: false,
            operationId,
            autopilotId: campaign.autopilotId,
            workspaceKey: targetProject?.workspaceKey ?? null,
            modelIdentity: null,
            text: null,
            error: "Question to Director model must not be empty.",
            at: startedAt,
            budgetRemaining: null,
            persistedEventId: null,
          },
        };
      }
      if (!campaign.directorConfig) {
        return {
          done: true,
          result: {
            ok: false,
            operationId,
            autopilotId: campaign.autopilotId,
            workspaceKey: targetProject?.workspaceKey ?? null,
            modelIdentity: null,
            text: null,
            error: "Selected campaign has no Director configuration.",
            at: startedAt,
            budgetRemaining: null,
            persistedEventId: null,
          },
        };
      }
      if (!targetProject) {
        return {
          done: true,
          result: {
            ok: false,
            operationId,
            autopilotId: campaign.autopilotId,
            workspaceKey: null,
            modelIdentity: null,
            text: null,
            error: "Director campaign has no target workspace.",
            at: startedAt,
            budgetRemaining: null,
            persistedEventId: null,
          },
        };
      }
      if (!deps.generateDirectorText) {
        return {
          done: true,
          result: {
            ok: false,
            operationId,
            autopilotId: campaign.autopilotId,
            workspaceKey: targetProject.workspaceKey,
            modelIdentity: campaign.directorConfig.modelId,
            text: null,
            error: "Host does not expose an authorized Director model route.",
            at: startedAt,
            budgetRemaining: null,
            persistedEventId: null,
          },
        };
      }

      const resolved = resolveDirectorModel(campaign.directorConfig, targetProject.workspaceKey);
      if (!resolved.modelId || resolved.failClosed) {
        return {
          done: true,
          result: {
            ok: false,
            operationId,
            autopilotId: campaign.autopilotId,
            workspaceKey: targetProject.workspaceKey,
            modelIdentity: resolved.modelId,
            text: null,
            error: `Selected Director model is unavailable or not selectable (${resolved.modelId ?? "none"}).`,
            at: startedAt,
            budgetRemaining: null,
            persistedEventId: null,
          },
        };
      }

      const reservationKey = `director-chat:${operationId}`;
      if (campaign.directorBudget) {
        const reserved = reserveDirectorDispatches(campaign.directorBudget, {
          reservationKey,
          auditCampaignId: `chat:${operationId}`,
          workspaceKey: targetProject.workspaceKey,
          calls: 1,
          isNewIteration: false,
          costCeiling: campaign.directorConfig.budgets.costCeiling,
          unlimitedModelCalls: campaign.directorConfig.budgets.unlimitedModelCalls === true,
          at: startedAt,
        });
        if (!reserved.reserved) {
          return {
            done: true,
            result: {
              ok: false,
              operationId,
              autopilotId: campaign.autopilotId,
              workspaceKey: targetProject.workspaceKey,
              modelIdentity: resolved.modelId,
              text: null,
              error: `Director model budget refused request (${reserved.reason}).`,
              at: startedAt,
              budgetRemaining: 0,
              persistedEventId: null,
            },
          };
        }
        campaign.updatedAt = startedAt;
        commit(campaign, startedAt);
      }

      const sourceHead =
        targetProject.sourceIdentity ??
        targetProject.iterations.at(-1)?.completedSourceIdentity ??
        targetProject.iterations.at(-1)?.sourceIdentity ??
        "unknown";
      const openFindings = targetProject.findings.filter((f) => !f.resolved);
      const projectConfig = campaign.directorConfig.projects.find(
        (entry) => entry.workspaceKey === targetProject.workspaceKey,
      );
      const allProjectsSummary = campaign.projects.map((proj) => {
        const open = proj.findings.filter((f) => !f.resolved);
        const sup = proj.lastSupervisoryDecision;
        return [
          `- ${proj.projectName} [workspaceKey=${proj.workspaceKey}]`,
          `  state=${proj.state}, iteration=${proj.iteration}, auditCampaign=${proj.campaignId ?? "none"}`,
          `  executorSession=${proj.lastExecutorSessionId ?? "none"} (${proj.bindingReconciliationStatus?.status ?? "unbound"})`,
          `  goal=${proj.currentGoalSummary ?? "none"}`,
          `  openFindings(${open.length})=${open.map((f) => f.ticket).slice(0, 6).join("; ") || "none"}`,
          `  lastSupervisoryDecision=${sup ? `${sup.action} (${sup.rationale})` : "none"}`,
          `  lastExecutorReply=${proj.lastExecutorReplySummary ?? "none"}`,
          `  stopReason=${proj.stop?.reason ?? proj.directorStopReason ?? "none"}`,
        ].join("\n");
      });
      const composed = composeDirectorPrompt({
        // SAIFREN pool gate: the resolved Director model decides the persona head.
        modelReference: resolved.modelId,
        policy: campaign.directorConfig.policy,
        acceptanceCriteria: (projectConfig?.acceptanceCriteria ?? "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
        currentVerifiedState: [
          `Campaign: ${campaign.autopilotId} (${campaign.state}, mode=${campaign.mode}, generation=${campaign.missionGeneration ?? 1})`,
          `Mission policy: ${campaign.missionPolicy ? `authority=${campaign.missionPolicy.authorityId}, revoked=${Boolean(campaign.missionPolicy.revokedAt)}, cooldownUntil=${campaign.missionPolicy.nextEligibleAt ?? "none"}` : "default"}`,
          `Focused project: ${targetProject.projectName} (${targetProject.state}, iteration=${targetProject.iteration})`,
          `Active audit campaign: ${targetProject.campaignId ?? "none"}`,
          `Latest SAIHANDOFF: ${targetProject.latestHandoffId ?? "none"}`,
          `Executor session: ${targetProject.lastExecutorSessionId ?? "none"}`,
          `Executor wait: ${targetProject.executorWait?.layerRel ?? "none"}`,
          `Open findings (${openFindings.length}): ${openFindings.map((f) => f.ticket).join("; ") || "none"}`,
          `Stop reason: ${targetProject.stop?.reason ?? targetProject.directorStopReason ?? campaign.directorStopReason ?? "none"}`,
          `All watched projects (${campaign.projects.length}):\n${allProjectsSummary.join("\n")}`,
        ].join("\n"),
        evidencePackages: [
          `Source identity: ${sourceHead}`,
          `Last executor reply: ${targetProject.lastExecutorReplySummary ?? "none"}`,
          `Recent durable events: ${(campaign.directorEvents ?? []).slice(-8).map((e) => `${e.at} ${e.project} ${e.kind} ${e.state}`).join(" | ") || "none"}`,
        ],
        composedAt: startedAt,
      });

      const allowActions = request.allowActions === true;
      const chatInstructions = allowActions
        ? `You are the operator's live AI Director inside the AI Director Console.
Answer in the operator's language concisely and truthfully from verified state and evidence.
When the operator asks for status or a report ("как дела", "отчёт", "status"), summarize every watched project's real state, active executor, open findings, blockers, and next steps.
When the operator explicitly instructs you to give an instruction to a project/executor, run a review/audit, set a project goal/criteria, or pause/resume supervision, you may append ONE fenced JSON block at the end of your reply:
\`\`\`director-actions
[
  { "kind": "DISPATCH_EXECUTOR_INSTRUCTION", "workspaceKey": "<exact workspaceKey>", "instruction": "<clear actionable engineering instruction>", "reason": "<short operator directive summary>" },
  { "kind": "REQUEST_PROJECT_AUDIT", "workspaceKey": "<exact workspaceKey>", "directive": "<focused verification scope or goal>" },
  { "kind": "SET_PROJECT_GOAL", "workspaceKey": "<exact workspaceKey>", "goalSummary": "<goal>", "acceptanceCriteria": "<optional criteria>" },
  { "kind": "PAUSE_CAMPAIGN" },
  { "kind": "RESUME_CAMPAIGN" }
]
\`\`\`
Only include actions the operator actually requested. Every action is validated by the Host against real permissions and workspace membership.`
        : `You are answering the operator inside the AI Director Live Console. Answer strictly from verified state and evidence. Advisory chat responses NEVER mutate campaign policy, source code, or execution state; if the operator asks to change audit policy or run a scoped action, direct them to the authorized control surface.`;

      return {
        done: false,
        workspaceKey: targetProject.workspaceKey,
        workspacePath: targetProject.workspacePath,
        projectName: targetProject.projectName,
        modelId: resolved.modelId,
        sourceHead,
        policyFingerprint: composed.binding.fingerprint,
        systemPrompt: `${composed.text}\n\n${chatInstructions}`,
        historyMessages: collectRecentDirectorChatTurns(store, campaign),
        reservationKey,
        allowActions,
      };
    });

    if (prepared.done) return prepared.result;

    // Phase 2: execute real model call OUTSIDE campaign lock so Stop/step/monitoring never stall.
    let callOk = false;
    let effectiveModel = prepared.modelId;
    let answerText = "";
    let errorMessage: string | null = null;
    let unbilledFailure = false;
    try {
      const reply = await deps.generateDirectorText!({
        workspacePath: prepared.workspacePath,
        modelId: prepared.modelId,
        messages: [
          { role: "system", content: prepared.systemPrompt },
          ...prepared.historyMessages,
          { role: "user", content: prompt },
        ],
        maxOutputTokens: 2048,
      });
      effectiveModel = reply.modelIdentity || prepared.modelId;
      answerText = reply.text.trim();
      callOk = true;
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
      unbilledFailure = isExplicitlyUnbilledError(error);
    }

    const parsedActions =
      callOk && prepared.allowActions
        ? parseDirectorChatActions(answerText)
        : { cleanText: answerText, actions: [] as ParsedDirectorChatAction[] };
    const finalAnswerText = parsedActions.cleanText;

    const finishedAt = now();
    const eventId = `director-chat:${operationId}`;
    const executedActions: ZaicodeDirectorChatActionReceipt[] = [];

    // Phase 3: short lock to settle reservation, execute Host-validated operator directives, and persist.
    return store.withCampaign(request.autopilotId, async () => {
      const campaign = store.load(request.autopilotId);
      let remaining: number | null = null;
      if (campaign) {
        const budget = campaign.directorBudget;
        if (budget?.reservations) {
          const entry = budget.reservations.find((r) => r.reservationKey === prepared.reservationKey);
          if (entry && entry.status !== "settled") {
            if (!callOk && unbilledFailure) {
              releaseDirectorReservation(budget, prepared.reservationKey, finishedAt);
            } else {
              // Success OR post-dispatch failure: preserve billed call so budget never undercounts.
              entry.completedCalls = 1;
              entry.reservedCalls = 0;
              entry.status = "settled";
              entry.settledAt = finishedAt;
              budget.modelDispatchesCompleted = (budget.modelDispatchesCompleted ?? 0) + 1;
              budget.modelDispatchesReserved = Math.max(0, (budget.modelDispatchesReserved ?? 0) - 1);
              budget.modelCallsUsed = directorCommittedCalls(budget);
            }
          }
          if (campaign.directorBudget?.unlimitedModelCalls !== true) {
            remaining = Math.max(0, budget.modelCallLimit - directorCommittedCalls(budget));
          }
        }

        // Execute Host-validated operator directives when explicitly requested via chat.
        if (callOk && prepared.allowActions && parsedActions.actions.length > 0) {
          for (let idx = 0; idx < parsedActions.actions.length; idx += 1) {
            const action = parsedActions.actions[idx]!;
            if (campaign.state === "STOPPED" || campaign.missionPolicy?.revokedAt) {
              executedActions.push({
                kind: action.kind,
                workspaceKey: action.workspaceKey,
                accepted: false,
                reason: "campaign is STOPPED or revoked",
              });
              continue;
            }
            if (action.kind === "PAUSE_CAMPAIGN") {
              const paused = zaicodeAuditAutopilotPause(campaign, finishedAt);
              executedActions.push({
                kind: action.kind,
                workspaceKey: null,
                accepted: paused,
                reason: paused ? "campaign paused by operator via Director chat" : `campaign is ${campaign.state}`,
              });
              continue;
            }
            if (action.kind === "RESUME_CAMPAIGN") {
              const resumed = zaicodeAuditAutopilotResume(campaign, finishedAt);
              executedActions.push({
                kind: action.kind,
                workspaceKey: null,
                accepted: resumed,
                reason: resumed ? "campaign resumed by operator via Director chat" : `campaign is ${campaign.state}`,
              });
              continue;
            }
            const targetKey = action.workspaceKey ?? prepared.workspaceKey;
            const proj = campaign.projects.find(
              (p) =>
                p.workspaceKey === targetKey ||
                p.projectName.toLowerCase() === targetKey.toLowerCase(),
            );
            if (!proj) {
              executedActions.push({
                kind: action.kind,
                workspaceKey: action.workspaceKey,
                accepted: false,
                reason: `workspace "${targetKey}" is not part of this Director campaign`,
              });
              continue;
            }
            if (action.kind === "SET_PROJECT_GOAL") {
              if (action.goalSummary) proj.currentGoalSummary = action.goalSummary;
              if (action.acceptanceCriteria && campaign.directorConfig) {
                const cfgProj = campaign.directorConfig.projects.find((p) => p.workspaceKey === proj.workspaceKey);
                if (cfgProj) cfgProj.acceptanceCriteria = action.acceptanceCriteria;
              }
              campaign.missionGeneration = (campaign.missionGeneration ?? 1) + 1;
              executedActions.push({
                kind: action.kind,
                workspaceKey: proj.workspaceKey,
                accepted: true,
                reason: `updated mission objective for ${proj.projectName}`,
              });
              continue;
            }
            if (action.kind === "REQUEST_PROJECT_AUDIT") {
              if (action.directive) proj.strategyDirective = `[OPERATOR_DIRECTED_AUDIT] ${action.directive}`;
              if (proj.state === "CLEAN_VERIFIED" || proj.state === "QUIESCENT") {
                reopenProjectForDirectorReview(campaign, proj, finishedAt);
              }
              proj.lastSupervisoryDecision = null;
              executedActions.push({
                kind: action.kind,
                workspaceKey: proj.workspaceKey,
                accepted: true,
                reason: `scheduled Director review for ${proj.projectName}`,
              });
              continue;
            }
            if (action.kind === "DISPATCH_EXECUTOR_INSTRUCTION") {
              if (!action.instruction) {
                executedActions.push({
                  kind: action.kind,
                  workspaceKey: proj.workspaceKey,
                  accepted: false,
                  reason: "instruction text was empty",
                });
                continue;
              }
              if (!deps.postDirectorSessionMessage) {
                executedActions.push({
                  kind: action.kind,
                  workspaceKey: proj.workspaceKey,
                  accepted: false,
                  reason: "Host has no Director executor session message channel",
                });
                continue;
              }
              let sessionId = proj.lastExecutorSessionId ?? null;
              if (!sessionId && deps.resolveDirectorSession) {
                const resolved = await deps.resolveDirectorSession({
                  workspaceKey: proj.workspaceKey,
                  workspacePath: proj.workspacePath,
                  relatedWorkId: null,
                  sourceIdentity: proj.sourceIdentity ?? null,
                  authorityGranted: true,
                  auditCampaignId: proj.campaignId,
                });
                if (resolved.status === "RESOLVED") {
                  sessionId = resolved.sessionId;
                  proj.lastExecutorSessionId = sessionId;
                }
              }
              if (!sessionId) {
                executedActions.push({
                  kind: action.kind,
                  workspaceKey: proj.workspaceKey,
                  accepted: false,
                  reason: `no active executor session bound for ${proj.projectName}`,
                });
                continue;
              }
              const deliveryId = `director-chat-cmd:${operationId}:${idx}`;
              try {
                const posted = await deps.postDirectorSessionMessage({
                  workspaceKey: proj.workspaceKey,
                  workspacePath: proj.workspacePath,
                  sessionId,
                  inputId: deliveryId,
                  deliveryId,
                  text: `[AI DIRECTOR OPERATOR DIRECTIVE]\n${action.instruction}`,
                  provenance: {
                    origin: ZAICODE_DIRECTOR_ORIGIN,
                    source: "background_automation",
                    producerId: ZAICODE_DIRECTOR_PRODUCER_ID,
                  },
                });
                const okDispatch =
                  posted.queued &&
                  (posted.admissionState === undefined ||
                    posted.admissionState === "ADMITTED" ||
                    posted.admissionState === "DUPLICATE");
                executedActions.push({
                  kind: action.kind,
                  workspaceKey: proj.workspaceKey,
                  accepted: okDispatch,
                  reason: okDispatch
                    ? `queued instruction to executor session ${sessionId}`
                    : (posted.reason ?? "Host refused executor dispatch"),
                  targetSessionId: sessionId,
                  commandId: posted.authoritativeCommandId ?? posted.pendingInputId ?? deliveryId,
                });
              } catch (err) {
                executedActions.push({
                  kind: action.kind,
                  workspaceKey: proj.workspaceKey,
                  accepted: false,
                  reason: err instanceof Error ? err.message : String(err),
                  targetSessionId: sessionId,
                });
              }
            }
          }
        }

        appendBoundedDirectorEvent(store, campaign, {
          id: eventId,
          at: finishedAt,
          kind: "OPERATOR_REQUESTED_REVIEW",
          key: `director-chat|${campaign.autopilotId}|${operationId}`,
          project: prepared.projectName,
          workspaceKey: prepared.workspaceKey,
          state: callOk ? "READY_FOR_REVIEW" : "BLOCKED",
          stage: null,
          sourceHead: prepared.sourceHead,
          modelIdentity: effectiveModel,
          policyFingerprint: prepared.policyFingerprint,
          sourceOrigin: "operator",
          evidence: callOk
            ? [
                "directorChat completed",
                `advisoryOnly ${executedActions.length === 0 ? "true" : "false"}`,
                `operationId ${operationId}`,
                `directorChatPrompt ${redactSensitivePreview(prompt, 400) ?? prompt}`,
                `directorChatReply ${redactSensitivePreview(finalAnswerText, 1200) ?? "(empty reply)"}`,
                ...executedActions.map(
                  (a) => `directorChatAction ${a.kind} ws=${a.workspaceKey ?? "*"} accepted=${a.accepted} ${a.reason}`,
                ),
              ]
            : [
                "directorChat failed",
                "advisoryOnly true",
                `billed ${unbilledFailure ? "false" : "true"}`,
                `operationId ${operationId}`,
                `directorChatPrompt ${redactSensitivePreview(prompt, 400) ?? prompt}`,
                `directorChatError ${redactSensitivePreview(errorMessage ?? "unknown", 400) ?? "unknown"}`,
              ],
        });
        campaign.updatedAt = finishedAt;
        commit(campaign, finishedAt);
      }
      return {
        ok: callOk,
        operationId,
        autopilotId: request.autopilotId,
        workspaceKey: prepared.workspaceKey,
        modelIdentity: effectiveModel,
        text: callOk ? finalAnswerText : null,
        error: callOk ? null : errorMessage,
        at: finishedAt,
        budgetRemaining: remaining,
        persistedEventId: eventId,
        ...(executedActions.length > 0 ? { executedActions } : {}),
      };
    });
  })();

  inFlightChatOps.set(dedupKey, task);
  try {
    return await task;
  } finally {
    if (inFlightChatOps.get(dedupKey) === task) inFlightChatOps.delete(dedupKey);
  }
}

/** Backwards-compatible wrapper for callers already passing a loaded campaign. */
export async function executeDirectorModelChat(
  deps: ZaicodeAuditAutopilotDeps,
  store: ZaicodeAuditAutopilotStore,
  _campaign: ZaicodeAuditAutopilotCampaign,
  request: ZaicodeDirectorChatRequest,
  at: string,
  commit: (campaign: ZaicodeAuditAutopilotCampaign, ts: string) => void,
): Promise<ZaicodeDirectorChatResult> {
  return runDirectorModelChatNonBlocking(deps, store, request, () => at, commit);
}

/**
 * Collect real model, tool, Quick3 wave, and lifecycle events read-only from
 * Host/Core using a durable monotonic replay sequence per `eventId`.
 * Never renumbers historical events when new events arrive, old events leave
 * bounded windows, audit waves change sessions, or Host restarts.
 */
export async function collectDirectorLiveEvents(
  deps: ZaicodeAuditAutopilotDeps,
  store: ZaicodeAuditAutopilotStore,
  params: {
    autopilotId?: string | null;
    workspaceKey?: string | null;
    afterSequence?: number;
    limit?: number;
  } = {},
): Promise<ZaicodeDirectorStreamEvent[]> {
  const limit = Math.max(1, Math.min(300, Math.trunc(params.limit ?? 120)));
  const allCampaigns = store.list();
  const campaigns = params.autopilotId
    ? allCampaigns.filter((c) => c.autopilotId === params.autopilotId)
    : allCampaigns.filter((c) => !c.archivedAt);
  const audits = deps.listAuditCampaigns ? await deps.listAuditCampaigns().catch(() => []) : [];
  const auditById = new Map(audits.map((a) => [a.campaignId, a]));

  const deduped = new Map<string, ZaicodeDirectorStreamEvent>();
  const addEvents = (list: readonly ZaicodeDirectorStreamEvent[]) => {
    for (const ev of list) {
      if (!deduped.has(ev.eventId)) deduped.set(ev.eventId, ev);
    }
  };

  for (const campaign of campaigns) {
    const lifecycle = store.readDirectorEvents?.(campaign.autopilotId) ?? campaign.directorEvents ?? [];
    const filteredLifecycle = params.workspaceKey
      ? lifecycle.filter((r) => r.workspaceKey === params.workspaceKey)
      : lifecycle;
    // SRC-457 §11: a cursor page must be able to reach events older than the
    // recent window, or a backlog that grew while the console was closed is
    // lost for good. The initial read stays a bounded recent projection;
    // anything after a cursor is produced in full and paged below.
    const following = (params.afterSequence ?? 0) > 0;
    addEvents(
      projectLifecycleRecordsToDirectorStream(
        campaign,
        following ? filteredLifecycle : filteredLifecycle.slice(-limit),
        0,
      ),
    );

    for (const project of campaign.projects) {
      if (params.workspaceKey && project.workspaceKey !== params.workspaceKey) continue;
      const auditIds = new Set<string>();
      if (project.campaignId) auditIds.add(project.campaignId);
      for (const iter of project.iterations.slice(-3)) {
        if (iter.campaignId) auditIds.add(iter.campaignId);
      }

      const seenSessions = new Set<string>();
      for (const auditId of auditIds) {
        const audit = auditById.get(auditId);
        if (!audit) continue;
        addEvents(projectAuditWavesToDirectorStream(campaign.autopilotId, audit, 0));

        const sessionId = audit.live?.sessionId ?? null;
        if (sessionId && !seenSessions.has(sessionId) && deps.readSessionEvents) {
          seenSessions.add(sessionId);
          try {
            const rawSessionEvents = await deps.readSessionEvents({
              workspacePath: project.workspacePath,
              sessionId,
              limit: 80,
            });
            addEvents(
              projectSessionEventsToDirectorStream(
                rawSessionEvents,
                {
                  workspaceIdentity: project.workspaceKey,
                  directorCampaignId: campaign.autopilotId,
                  auditCampaignId: audit.campaignId,
                  jobId: audit.live?.jobId ?? null,
                  sessionId,
                  modelIdentity:
                    audit.live?.model ??
                    audit.effectiveModelIdentity ??
                    audit.modelIdentity ??
                    campaign.directorConfig?.modelId ??
                    null,
                },
                0,
              ),
            );
          } catch {
            // Session runtime unavailable or closed: never fabricate events.
          }
        }
      }
    }
  }

  const collected = [...deduped.values()];
  const durableSeqs = store.assignStreamSequences
    ? store.assignStreamSequences(collected.map((ev) => ({ eventId: ev.eventId, timestamp: ev.timestamp })))
    : null;

  // A fallback identity must never alias a durable one: seed it above the
  // highest durable sequence in this batch instead of restarting at 0.
  let fallbackSeq = 0;
  if (durableSeqs) {
    for (const seq of durableSeqs.values()) if (seq > fallbackSeq) fallbackSeq = seq;
  }
  const stabilized = collected
    .sort(
      (left, right) =>
        left.timestamp.localeCompare(right.timestamp) || left.eventId.localeCompare(right.eventId),
    )
    .map((event) => {
      const seq = durableSeqs?.get(event.eventId) ?? ++fallbackSeq;
      return {
        ...event,
        eventSequence: seq,
        cursor: `seq:${seq}`,
      };
    })
    .sort((left, right) => left.eventSequence - right.eventSequence);

  const after = params.afterSequence ?? 0;
  const filtered = after > 0 ? stabilized.filter((event) => event.eventSequence > after) : stabilized;
  // A cursor page is forward-only: the OLDEST unread events come first, so a
  // backlog larger than `limit` drains in order instead of dropping its head on
  // every poll. The initial read (cursor 0) remains the recent-window
  // projection that LIVE shows; full replay lives in listDirectorHistory.
  return after > 0 ? filtered.slice(0, limit) : filtered.slice(-limit);
}
