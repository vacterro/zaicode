/**
 * T-619 / SAIHANDOFF-25 Wave 4: authoritative read-only correlated
 * Director <-> Host <-> Executor conversation view.
 *
 * Eliminates text heuristics (D3), single-reference collapsing per session (D4),
 * and timestamp-based reply attribution (D5). Every Director feedback round
 * keeps its distinct canonical identities (`handoffArtifactId`, `handoffDigest`,
 * `feedbackId`, `hostCommandId`, `pendingInputId`, `targetSessionId`,
 * `modelInputCommitId`, `executorTurnId`, `executorResponseId`).
 *
 * Uncorrelated assistant messages never falsely attach to a Director round:
 * replies to human messages are excluded, and replies with no proven causal link
 * are labeled honestly as `UNLINKED_RESPONSE`.
 */

import type {
  ZCodeMessageWithParts,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorConversationItem,
  ZaicodeDirectorLifecycleRecord,
} from "@zcode/shared";
import { redactSensitivePreview } from "./zaicodeDirectorLiveEvents.js";

export interface DirectorConversationSessionReader {
  readSessionMessages(params: {
    workspacePath: string;
    sessionId: string;
    limit?: number;
  }): Promise<ZCodeMessageWithParts[]>;
}

export interface DirectorFeedbackRoundRef {
  directorCampaignId: string;
  auditCampaignId: string | null;
  auditRunId: string | null;
  handoffArtifactId: string | null;
  handoffDigest: string | null;
  directorFeedbackId: string;
  deliveryId: string | null;
  hostCommandId: string | null;
  pendingInputId: string | null;
  sessionId: string;
  goalGeneration: string | null;
  sourceIdentity: string | null;
  workId: string | null;
  workspaceKey: string;
  workspacePath: string;
  at: string;
  recordedExecutorTurnId?: string | null;
  recordedExecutorResponseId?: string | null;
}

function fieldValue(evidence: readonly string[], prefix: string): string | null {
  const hit = evidence.find((line) => line.startsWith(prefix));
  if (!hit) return null;
  const val = hit.slice(prefix.length).trim();
  return val.length > 0 ? val : null;
}

function readMessageMeta(message: ZCodeMessageWithParts): Record<string, unknown> {
  const raw = message as unknown as Record<string, unknown>;
  const info = raw.info;
  if (info && typeof info === "object") return info as Record<string, unknown>;
  const legacy = raw.message;
  if (legacy && typeof legacy === "object") return legacy as Record<string, unknown>;
  return {};
}

function extractMessageText(message: ZCodeMessageWithParts): string {
  const chunks: string[] = [];
  for (const part of message.parts ?? []) {
    const rec = part as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      chunks.push(rec.text.trim());
    }
  }
  if (chunks.length > 0) return chunks.join("\n");
  const meta = readMessageMeta(message);
  const fallback = meta.content;
  return typeof fallback === "string" ? fallback.trim() : "";
}

function messageTimestampIso(message: ZCodeMessageWithParts, fallback: string): string {
  const meta = readMessageMeta(message);
  const timeObj = meta.time && typeof meta.time === "object" ? (meta.time as Record<string, unknown>) : null;
  const raw = timeObj?.created ?? timeObj?.completed ?? meta.createdAt ?? meta.timestamp ?? meta.updatedAt;
  if (typeof raw === "number" && Number.isFinite(raw)) return new Date(raw).toISOString();
  if (typeof raw === "string" && raw.trim()) return raw;
  return fallback;
}

function readStringField(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

function readProvenance(meta: Record<string, unknown>): {
  origin: string | null;
  source: string | null;
  producerId: string | null;
  humanAuthored: boolean;
} {
  const rawProv =
    (meta.inputProvenance && typeof meta.inputProvenance === "object"
      ? (meta.inputProvenance as Record<string, unknown>)
      : null) ??
    (meta.provenance && typeof meta.provenance === "object"
      ? (meta.provenance as Record<string, unknown>)
      : null) ??
    (meta.semantics && typeof meta.semantics === "object"
      ? (meta.semantics as Record<string, unknown>)
      : null);
  const origin = readStringField(rawProv, ["origin"]);
  const source = readStringField(rawProv, ["source"]);
  const producerId = readStringField(rawProv, ["producerId"]);
  const humanAuthored =
    rawProv?.humanAuthored === true ||
    origin === "real_user" ||
    source === "operator_ingress";
  return { origin, source, producerId, humanAuthored };
}

/**
 * T-620 (§6): the correlation result is a TYPED answer, because "no proven
 * link" and "two identifiers disagree" are different facts and neither of them
 * may be papered over with a chronological guess.
 */
type RoundMatch =
  | { kind: "round"; round: DirectorFeedbackRoundRef }
  | { kind: "conflict"; ids: string[] }
  | { kind: "unidentified"; producerId: string | null }
  | { kind: "none" };

function matchUserMessageToRound(
  meta: Record<string, unknown>,
  rounds: readonly DirectorFeedbackRoundRef[],
): RoundMatch {
  const provenance = readProvenance(meta);
  // A genuine human-authored message is NEVER matched as automated Director feedback.
  if (provenance.humanAuthored) return { kind: "none" };

  const metadataObj =
    meta.metadata && typeof meta.metadata === "object" ? (meta.metadata as Record<string, unknown>) : null;
  // `sourceCommandId` is the canonical Host identity on a committed message row
  // (zcode-protocol-v4 rows.ts); reading only the aliases classified every real
  // Director input as UNCONFIRMED and dropped the executor reply that answered it.
  const msgCommandId =
    readStringField(meta, [
      "sourceCommandId",
      "commandId",
      "clientCommandId",
      "authoritativeCommandId",
      "inputId",
      "pendingInputId",
    ]) ??
    readStringField(metadataObj, ["sourceCommandId", "commandId", "clientCommandId", "inputId", "pendingInputId"]);
  const msgDeliveryId =
    readStringField(meta, ["deliveryId", "directorFeedbackId", "feedbackId"]) ??
    readStringField(metadataObj, ["deliveryId", "directorFeedbackId", "feedbackId"]);
  const msgHandoffId =
    readStringField(meta, ["handoffArtifactId", "handoffId"]) ??
    readStringField(metadataObj, ["handoffArtifactId", "handoffId"]);

  // 1. Exact authoritative commandId / pendingInputId / deliveryId / handoffId match.
  // EVERY identifier in the message must resolve to the SAME round. A message
  // whose command id names one handoff and whose handoff id names another is a
  // conflict, and picking the first hit would manufacture a causal link that
  // does not exist.
  if (msgCommandId || msgDeliveryId || msgHandoffId) {
    const candidates = new Set<DirectorFeedbackRoundRef>();
    for (const round of rounds) {
      if (msgCommandId && (round.hostCommandId === msgCommandId || round.pendingInputId === msgCommandId)) {
        candidates.add(round);
      }
      if (msgDeliveryId && (round.deliveryId === msgDeliveryId || round.directorFeedbackId === msgDeliveryId)) {
        candidates.add(round);
      }
      if (msgHandoffId && round.handoffArtifactId === msgHandoffId) {
        candidates.add(round);
      }
    }
    if (candidates.size === 1) return { kind: "round", round: [...candidates][0]! };
    if (candidates.size > 1) {
      return {
        kind: "conflict",
        ids: [...candidates].map((round) => round.directorFeedbackId),
      };
    }
    // Identities were present but matched no round: do not guess one.
    return { kind: "unidentified", producerId: provenance.producerId };
  }

  // 2. Director provenance proves the CATEGORY of sender, never WHICH round.
  // The old chronological pairing ("next unmatched round") could bind a new
  // message to an old SAIHANDOFF after a truncated transcript window, a skipped
  // record or a restart, and then label the result AUTHORITATIVE. Report the
  // honest uncertainty instead.
  if (provenance.producerId === "ai-director" && provenance.origin === "agent_runtime") {
    return { kind: "unidentified", producerId: provenance.producerId };
  }

  // Never fall back to free-text heuristics like `text.includes("AI Director · Independent Audit")`.
  return { kind: "none" };
}

/**
 * Correlate canonical session messages against ALL distinct Director feedback
 * rounds for one session. Pure & deterministic so both Live Console and
 * re-audit context assembly share the exact same correlation law.
 */
export function correlateSessionMessagesForRounds(
  messages: readonly ZCodeMessageWithParts[],
  rounds: readonly DirectorFeedbackRoundRef[],
): ZaicodeDirectorConversationItem[] {
  if (rounds.length === 0) return [];
  const orderedRounds = [...rounds].sort((a, b) => a.at.localeCompare(b.at) || a.directorFeedbackId.localeCompare(b.directorFeedbackId));
  const items: ZaicodeDirectorConversationItem[] = [];
  const roundByUserMsgId = new Map<string, DirectorFeedbackRoundRef>();
  const roundByTurnId = new Map<string, DirectorFeedbackRoundRef>();
  const nonDirectorUserMsgIds = new Set<string>();
  const nonDirectorTurnIds = new Set<string>();

  for (const round of orderedRounds) {
    if (round.recordedExecutorTurnId) roundByTurnId.set(round.recordedExecutorTurnId, round);
  }

  const parsed = messages.map((entry) => {
    const meta = readMessageMeta(entry);
    const role = typeof meta.role === "string" ? meta.role : "";
    const msgId = readStringField(meta, ["messageId", "id"]) ?? "";
    const turnId = readStringField(meta, ["turnId"]);
    const parentId = readStringField(meta, ["parentId", "replyToMessageId", "inReplyTo"]);
    const modelField = meta.model;
    const modelStr =
      typeof modelField === "string"
        ? modelField
        : modelField && typeof modelField === "object"
          ? `${String((modelField as Record<string, unknown>).providerId ?? "")}/${String((modelField as Record<string, unknown>).modelId ?? "")}`.replace(/^\/|\/$/g, "") || null
          : null;
    const text = redactSensitivePreview(extractMessageText(entry), 2400) ?? "";
    const at = messageTimestampIso(entry, orderedRounds[0]!.at);
    return { entry, meta, role, msgId, turnId, parentId, modelStr, text, at };
  });

  // Pass 1: classify every user message as either a specific Director round's
  // committed input or a non-Director (human/other) turn.
  for (const msg of parsed) {
    if (msg.role !== "user" || !msg.text) continue;
    const match = matchUserMessageToRound(msg.meta, orderedRounds);
    if (match.kind !== "round") {
      // No proven identity: the message is NOT this or any other round's
      // committed input, and a reply to it must not inherit a round either.
      if (msg.msgId) nonDirectorUserMsgIds.add(msg.msgId);
      if (msg.turnId) nonDirectorTurnIds.add(msg.turnId);
      if (match.kind === "conflict" || match.kind === "unidentified") {
        items.push({
          id: `sess-uncertain:${orderedRounds[0]!.sessionId}:${msg.msgId || msg.at}`,
          at: msg.at,
          actor: "HOST",
          kind: match.kind === "conflict" ? "CORRELATION_CONFLICT" : "CORRELATION_UNCONFIRMED",
          directorCampaignId: orderedRounds[0]!.directorCampaignId,
          auditCampaignId: null,
          auditRunId: null,
          handoffArtifactId: null,
          handoffDigest: null,
          directorFeedbackId: null,
          hostCommandId: null,
          pendingInputId: null,
          targetSessionId: orderedRounds[0]!.sessionId,
          modelInputCommitId: null,
          executorTurnId: msg.turnId ?? null,
          executorResponseId: null,
          goalGeneration: null,
          sourceIdentity: null,
          workId: null,
          workspaceKey: orderedRounds[0]!.workspaceKey,
          workspacePath: orderedRounds[0]!.workspacePath,
          modelIdentity: null,
          deliveryState: "UNCONFIRMED",
          correlationStatus: "UNCONFIRMED",
          sessionAvailable: true,
          summary:
            match.kind === "conflict"
              ? `Message identifiers disagree (${match.ids.join(", ")}); no round is claimed`
              : "Director-authored message without a provable round identity; no round is claimed",
          body: msg.text,
        });
      }
      continue;
    }
    const matched = match.round;
    if (msg.msgId) roundByUserMsgId.set(msg.msgId, matched);
    if (msg.turnId) roundByTurnId.set(msg.turnId, matched);
    items.push({
      id: `sess-in:${matched.sessionId}:${matched.directorFeedbackId}:${msg.msgId || msg.at}`,
      at: msg.at,
      actor: "HOST",
      kind: "MODEL_INPUT_COMMITTED",
      directorCampaignId: matched.directorCampaignId,
      auditCampaignId: matched.auditCampaignId,
      auditRunId: matched.auditRunId,
      handoffArtifactId: matched.handoffArtifactId,
      handoffDigest: matched.handoffDigest,
      directorFeedbackId: matched.directorFeedbackId,
      hostCommandId: matched.hostCommandId,
      pendingInputId: matched.pendingInputId,
      targetSessionId: matched.sessionId,
      modelInputCommitId: msg.msgId || null,
      executorTurnId: msg.turnId ?? msg.parentId ?? null,
      executorResponseId: null,
      goalGeneration: matched.goalGeneration,
      sourceIdentity: matched.sourceIdentity,
      workId: matched.workId,
      workspaceKey: matched.workspaceKey,
      workspacePath: matched.workspacePath,
      modelIdentity: null,
      deliveryState: "MODEL_INPUT_COMMITTED",
      correlationStatus: "AUTHORITATIVE",
      sessionAvailable: true,
      summary: `Feedback ${matched.handoffArtifactId ?? matched.directorFeedbackId} committed to canonical session input`,
      body: msg.text,
    });
  }

  // Pass 2: correlate assistant replies ONLY by proven causal links (parentId,
  // turnId, or explicit recorded responseId). Exclude replies to human turns;
  // label unprovable assistant messages honestly as UNLINKED_RESPONSE.
  const sessionAnchor = orderedRounds[0]!;
  for (const msg of parsed) {
    if (msg.role !== "assistant" || !msg.text) continue;
    if (
      (msg.parentId && nonDirectorUserMsgIds.has(msg.parentId)) ||
      (msg.turnId && nonDirectorTurnIds.has(msg.turnId))
    ) {
      // Unrelated reply to a human/non-Director user message: never mislabel.
      continue;
    }

    const linkedRound =
      (msg.parentId ? roundByUserMsgId.get(msg.parentId) ?? roundByTurnId.get(msg.parentId) : undefined) ??
      (msg.turnId ? roundByTurnId.get(msg.turnId) : undefined) ??
      (msg.msgId
        ? orderedRounds.find((r) => r.recordedExecutorResponseId === msg.msgId)
        : undefined) ??
      null;

    if (linkedRound) {
      items.push({
        id: `sess-out:${linkedRound.sessionId}:${linkedRound.directorFeedbackId}:${msg.msgId || msg.at}`,
        at: msg.at,
        actor: "EXECUTOR",
        kind: "EXECUTOR_REPLIED",
        directorCampaignId: linkedRound.directorCampaignId,
        auditCampaignId: linkedRound.auditCampaignId,
        auditRunId: linkedRound.auditRunId,
        handoffArtifactId: linkedRound.handoffArtifactId,
        handoffDigest: linkedRound.handoffDigest,
        directorFeedbackId: linkedRound.directorFeedbackId,
        hostCommandId: linkedRound.hostCommandId,
        pendingInputId: linkedRound.pendingInputId,
        targetSessionId: linkedRound.sessionId,
        modelInputCommitId: msg.parentId ?? null,
        executorTurnId: msg.turnId ?? msg.parentId ?? null,
        executorResponseId: msg.msgId || null,
        goalGeneration: linkedRound.goalGeneration,
        sourceIdentity: linkedRound.sourceIdentity,
        workId: linkedRound.workId,
        workspaceKey: linkedRound.workspaceKey,
        workspacePath: linkedRound.workspacePath,
        modelIdentity: msg.modelStr,
        deliveryState: "EXECUTOR_REPLIED",
        correlationStatus: "AUTHORITATIVE",
        sessionAvailable: true,
        summary: redactSensitivePreview(msg.text, 160) ?? "Executor reply",
        body: msg.text,
      });
    } else {
      // Correlation cannot be proven causally: emit an honest UNLINKED_RESPONSE
      // without attaching it to an earlier Director feedback identity.
      items.push({
        id: `sess-unlinked:${sessionAnchor.sessionId}:${msg.msgId || msg.at}`,
        at: msg.at,
        actor: "EXECUTOR",
        kind: "UNLINKED_RESPONSE",
        directorCampaignId: sessionAnchor.directorCampaignId,
        auditCampaignId: null,
        auditRunId: null,
        handoffArtifactId: null,
        handoffDigest: null,
        directorFeedbackId: null,
        hostCommandId: null,
        pendingInputId: null,
        targetSessionId: sessionAnchor.sessionId,
        modelInputCommitId: null,
        executorTurnId: msg.turnId ?? msg.parentId ?? null,
        executorResponseId: msg.msgId || null,
        goalGeneration: null,
        sourceIdentity: null,
        workId: null,
        workspaceKey: sessionAnchor.workspaceKey,
        workspacePath: sessionAnchor.workspacePath,
        modelIdentity: msg.modelStr,
        deliveryState: "UNLINKED_RESPONSE",
        correlationStatus: "UNLINKED_RESPONSE",
        sessionAvailable: true,
        summary: `[UNLINKED] ${redactSensitivePreview(msg.text, 140) ?? "Executor message"}`,
        body: msg.text,
      });
    }
  }

  return items;
}

/** Build correlated conversation rows for one or more Director campaigns. */
export async function buildDirectorConversations(
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  readEvents: (autopilotId: string) => readonly ZaicodeDirectorLifecycleRecord[],
  sessionReader?: DirectorConversationSessionReader | null,
  options: { workspaceKey?: string | null; limit?: number } = {},
): Promise<ZaicodeDirectorConversationItem[]> {
  const maxItems = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 100)));
  const items: ZaicodeDirectorConversationItem[] = [];
  const roundsBySession = new Map<string, DirectorFeedbackRoundRef[]>();

  for (const campaign of campaigns) {
    const events = readEvents(campaign.autopilotId);
    const projectByKey = new Map(campaign.projects.map((p) => [p.workspaceKey, p]));

    for (const record of events) {
      if (options.workspaceKey && record.workspaceKey !== options.workspaceKey) continue;
      const project = projectByKey.get(record.workspaceKey);
      const workspacePath = project?.workspacePath ?? "";
      const evidence = record.evidence ?? [];
      const deliveryState = fieldValue(evidence, "deliveryState ");
      const hostCommandId = fieldValue(evidence, "commandId ");
      const pendingInputId = fieldValue(evidence, "pendingInputId ") ?? hostCommandId;
      const targetSessionId = fieldValue(evidence, "session ");
      const auditCampaignId = fieldValue(evidence, "auditCampaign ");
      const auditRunId = fieldValue(evidence, "auditRun ") ?? project?.runId ?? null;
      const handoffArtifactId = fieldValue(evidence, "handoffId ");
      const handoffDigest = fieldValue(evidence, "handoffDigest ") ?? fieldValue(evidence, "fingerprint ");
      const deliveryId = fieldValue(evidence, "deliveryId ");
      const workId = record.ticketId ?? fieldValue(evidence, "work ") ?? null;
      const sourceIdentity = record.sourceHead || null;
      const goalGeneration = record.goalGeneration ?? fieldValue(evidence, "goalGeneration ") ?? null;

      // Director model chat interactions persisted in durable history
      const chatPrompt = fieldValue(evidence, "directorChatPrompt ");
      const chatReply = fieldValue(evidence, "directorChatReply ");
      const chatError = fieldValue(evidence, "directorChatError ");
      if (chatPrompt) {
        items.push({
          id: `${record.id}:prompt`,
          at: record.at,
          actor: "OPERATOR",
          kind: "DIRECTOR_CHAT_QUESTION",
          directorCampaignId: campaign.autopilotId,
          auditCampaignId,
          auditRunId,
          handoffArtifactId: null,
          handoffDigest: null,
          directorFeedbackId: null,
          hostCommandId: fieldValue(evidence, "operationId "),
          pendingInputId: null,
          targetSessionId: null,
          modelInputCommitId: null,
          executorTurnId: null,
          executorResponseId: null,
          goalGeneration,
          sourceIdentity,
          workId,
          workspaceKey: record.workspaceKey,
          workspacePath,
          modelIdentity: record.modelIdentity ?? campaign.directorConfig?.modelId ?? null,
          deliveryState: null,
          correlationStatus: "AUTHORITATIVE",
          sessionAvailable: true,
          summary: redactSensitivePreview(chatPrompt, 160) ?? chatPrompt,
          body: redactSensitivePreview(chatPrompt, 1200) ?? chatPrompt,
        });
        items.push({
          id: `${record.id}:reply`,
          at: record.at,
          actor: "DIRECTOR",
          kind: chatError ? "DIRECTOR_CHAT_FAILED" : "DIRECTOR_CHAT_REPLY",
          directorCampaignId: campaign.autopilotId,
          auditCampaignId,
          auditRunId,
          handoffArtifactId: null,
          handoffDigest: null,
          directorFeedbackId: null,
          hostCommandId: fieldValue(evidence, "operationId "),
          pendingInputId: null,
          targetSessionId: null,
          modelInputCommitId: null,
          executorTurnId: null,
          executorResponseId: null,
          goalGeneration,
          sourceIdentity,
          workId,
          workspaceKey: record.workspaceKey,
          workspacePath,
          modelIdentity: record.modelIdentity ?? campaign.directorConfig?.modelId ?? null,
          deliveryState: chatError ? "FAILED" : "COMPLETED",
          correlationStatus: "AUTHORITATIVE",
          sessionAvailable: true,
          summary: redactSensitivePreview(chatReply ?? chatError ?? "No reply", 160) ?? "No reply",
          body: redactSensitivePreview(chatReply ?? chatError ?? "No reply", 2400) ?? "No reply",
        });
        continue;
      }

      // Correlated Director feedback & Host delivery records (keep EVERY distinct round!)
      if (deliveryState || targetSessionId) {
        const deliveryLine = fieldValue(evidence, "delivery ") ?? `delivery ${deliveryState ?? "recorded"}`;
        const admitted = deliveryState === "ADMITTED" || deliveryState === "DUPLICATE" || deliveryState === "QUEUED";
        items.push({
          id: `${record.id}:director`,
          at: record.at,
          actor: "DIRECTOR",
          kind: admitted ? "FEEDBACK_QUEUED" : "FEEDBACK_PREPARED",
          directorCampaignId: campaign.autopilotId,
          auditCampaignId,
          auditRunId,
          handoffArtifactId,
          handoffDigest,
          directorFeedbackId: record.id,
          hostCommandId,
          pendingInputId,
          targetSessionId,
          modelInputCommitId: null,
          executorTurnId: null,
          executorResponseId: null,
          goalGeneration,
          sourceIdentity,
          workId,
          workspaceKey: record.workspaceKey,
          workspacePath,
          modelIdentity: record.modelIdentity ?? campaign.directorConfig?.modelId ?? null,
          deliveryState,
          correlationStatus: "AUTHORITATIVE",
          sessionAvailable: Boolean(targetSessionId),
          summary: `Director SAIHANDOFF (${handoffArtifactId ?? record.id}) for ${record.project}`,
          body: evidence.join("\n"),
        });
        items.push({
          id: `${record.id}:host`,
          at: record.at,
          actor: "HOST",
          kind: admitted ? "FEEDBACK_DELIVERED" : "FEEDBACK_REJECTED",
          directorCampaignId: campaign.autopilotId,
          auditCampaignId,
          auditRunId,
          handoffArtifactId,
          handoffDigest,
          directorFeedbackId: record.id,
          hostCommandId,
          pendingInputId,
          targetSessionId,
          modelInputCommitId: null,
          executorTurnId: null,
          executorResponseId: null,
          goalGeneration,
          sourceIdentity,
          workId,
          workspaceKey: record.workspaceKey,
          workspacePath,
          modelIdentity: record.modelIdentity ?? null,
          deliveryState,
          correlationStatus: "AUTHORITATIVE",
          sessionAvailable: Boolean(targetSessionId),
          summary: `Host ${deliveryState ?? "status"}: ${deliveryLine}`,
          body: `commandId=${hostCommandId ?? "none"} · session=${targetSessionId ?? "none"} · ${deliveryLine}`,
        });
        if (targetSessionId && workspacePath) {
          const refKey = `${workspacePath}::${targetSessionId}`;
          const list = roundsBySession.get(refKey) ?? [];
          list.push({
            directorCampaignId: campaign.autopilotId,
            auditCampaignId,
            auditRunId,
            handoffArtifactId,
            handoffDigest,
            directorFeedbackId: record.id,
            deliveryId,
            hostCommandId,
            pendingInputId,
            sessionId: targetSessionId,
            goalGeneration,
            sourceIdentity,
            workId,
            workspaceKey: record.workspaceKey,
            workspacePath,
            at: record.at,
            recordedExecutorTurnId: fieldValue(evidence, "executorTurnId "),
            recordedExecutorResponseId: fieldValue(evidence, "executorResponseId "),
          });
          roundsBySession.set(refKey, list);
        }
        continue;
      }

      // Re-audit / verification / findings milestones from Director
      const isConversationMilestone =
        evidence.some((line) => line.startsWith("reaudit ") || line.startsWith("findings ") || line.startsWith("conclusion ")) ||
        record.conclusionStatus !== undefined;
      if (isConversationMilestone) {
        items.push({
          id: record.id,
          at: record.at,
          actor: "DIRECTOR",
          kind: record.conclusionStatus ? "AUDIT_VERIFICATION" : record.kind,
          directorCampaignId: campaign.autopilotId,
          auditCampaignId,
          auditRunId,
          handoffArtifactId,
          handoffDigest,
          directorFeedbackId: null,
          hostCommandId: null,
          pendingInputId: null,
          targetSessionId: null,
          modelInputCommitId: null,
          executorTurnId: null,
          executorResponseId: null,
          goalGeneration,
          sourceIdentity,
          workId,
          workspaceKey: record.workspaceKey,
          workspacePath,
          modelIdentity: record.modelIdentity ?? campaign.directorConfig?.modelId ?? null,
          deliveryState: record.conclusionStatus ?? null,
          correlationStatus: "AUTHORITATIVE",
          sessionAvailable: true,
          summary: evidence[0] ?? `${record.kind} (${record.state})`,
          body: evidence.join("\n") || `${record.kind} (${record.state})`,
        });
      }
    }
  }

  // Enrich with REAL canonical executor messages correlated per distinct feedback round.
  for (const rounds of roundsBySession.values()) {
    const anchor = rounds[0]!;
    if (!sessionReader) {
      items.push({
        id: `session-unavailable:${anchor.sessionId}`,
        at: anchor.at,
        actor: "HOST",
        kind: "SESSION_UNAVAILABLE",
        directorCampaignId: anchor.directorCampaignId,
        auditCampaignId: anchor.auditCampaignId,
        auditRunId: anchor.auditRunId,
        handoffArtifactId: anchor.handoffArtifactId,
        handoffDigest: anchor.handoffDigest,
        directorFeedbackId: anchor.directorFeedbackId,
        hostCommandId: anchor.hostCommandId,
        pendingInputId: anchor.pendingInputId,
        targetSessionId: anchor.sessionId,
        modelInputCommitId: null,
        executorTurnId: null,
        executorResponseId: null,
        goalGeneration: anchor.goalGeneration,
        sourceIdentity: anchor.sourceIdentity,
        workId: anchor.workId,
        workspaceKey: anchor.workspaceKey,
        workspacePath: anchor.workspacePath,
        modelIdentity: null,
        deliveryState: "SESSION_UNAVAILABLE",
        correlationStatus: "AUTHORITATIVE",
        sessionAvailable: false,
        summary: `Session ${anchor.sessionId} reader unavailable in current Host`,
        body: `Canonical session ${anchor.sessionId} could not be queried read-only.`,
      });
      continue;
    }

    try {
      const messages = await sessionReader.readSessionMessages({
        workspacePath: anchor.workspacePath,
        sessionId: anchor.sessionId,
        limit: 120,
      });
      items.push(...correlateSessionMessagesForRounds(messages, rounds));
    } catch (error) {
      items.push({
        id: `session-missing:${anchor.sessionId}`,
        at: anchor.at,
        actor: "HOST",
        kind: "SESSION_UNAVAILABLE",
        directorCampaignId: anchor.directorCampaignId,
        auditCampaignId: anchor.auditCampaignId,
        auditRunId: anchor.auditRunId,
        handoffArtifactId: anchor.handoffArtifactId,
        handoffDigest: anchor.handoffDigest,
        directorFeedbackId: anchor.directorFeedbackId,
        hostCommandId: anchor.hostCommandId,
        pendingInputId: anchor.pendingInputId,
        targetSessionId: anchor.sessionId,
        modelInputCommitId: null,
        executorTurnId: null,
        executorResponseId: null,
        goalGeneration: anchor.goalGeneration,
        sourceIdentity: anchor.sourceIdentity,
        workId: anchor.workId,
        workspaceKey: anchor.workspaceKey,
        workspacePath: anchor.workspacePath,
        modelIdentity: null,
        deliveryState: "SESSION_UNAVAILABLE",
        correlationStatus: "AUTHORITATIVE",
        sessionAvailable: false,
        summary: `Session ${anchor.sessionId} unavailable`,
        body: error instanceof Error ? error.message : String(error),
      });
    }
  }

  items.sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id));
  return items.slice(-maxItems);
}
