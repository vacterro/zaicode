import type {
  ZCodeSessionEvent,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeAuditCampaign,
  ZaicodeDirectorLifecycleRecord,
  ZaicodeDirectorProviderSignal,
  ZaicodeDirectorStreamEvent,
} from "@zcode/shared";

/**
 * Derive honest provider-level inference and active-tool truth from real
 * session events (SAIHANDOFF-25 §11 Issue A).
 *
 * A turn merely existing (`turn.started`) does NOT prove active provider
 * inference: it reports `TURN_ACTIVE` with `providerRequestInFlight: false`.
 * Only explicit provider streaming/request frames confirm active inference.
 */
export function deriveLiveExecutionSignalsFromEvents(
  events: readonly ZCodeSessionEvent[],
  redact: (input: string | null | undefined, maxChars?: number) => string | null,
): {
  providerRequestInFlight: boolean;
  providerSignal: ZaicodeDirectorProviderSignal;
  activeToolName: string | null;
  activeToolCallId: string | null;
  modelOutputPreview: string | null;
  lastEventAt: number | null;
} {
  let turnActive = false;
  let waitingProvider = false;
  let providerConfirmed = false;
  let outputRecent = false;
  let activeToolName: string | null = null;
  let activeToolCallId: string | null = null;
  let modelOutputPreview: string | null = null;
  let lastEventAt: number | null = null;
  const openTools = new Map<string, string>();

  for (const event of events) {
    const ts = typeof event.timestamp === "number" ? event.timestamp : Date.parse(String(event.timestamp));
    if (Number.isFinite(ts)) lastEventAt = Math.max(lastEventAt ?? 0, ts);
    const typeStr = String(event.type);

    if (typeStr === "turn.started") {
      // Turn started proves the turn is open, NOT that provider inference is active.
      turnActive = true;
      providerConfirmed = false;
      outputRecent = false;
      waitingProvider = false;
    } else if (typeStr === "provider.waiting" || typeStr === "model.waiting") {
      turnActive = true;
      waitingProvider = true;
      providerConfirmed = false;
    } else if (typeStr === "provider.request.started" || typeStr === "model.request.started") {
      turnActive = true;
      waitingProvider = false;
      providerConfirmed = true;
    } else if (typeStr === "model.streaming") {
      turnActive = true;
      waitingProvider = false;
      providerConfirmed = true;
      outputRecent = true;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const chunk =
        typeof payload.text === "string"
          ? payload.text
          : typeof payload.delta === "string" && payload.field !== "reasoning"
            ? payload.delta
            : null;
      const preview = redact(chunk);
      if (preview) modelOutputPreview = preview;
    } else if (typeStr === "part.delta") {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      if (payload.field !== "reasoning") {
        turnActive = true;
        waitingProvider = false;
        outputRecent = true;
        const preview = redact(typeof payload.delta === "string" ? payload.delta : null);
        if (preview) modelOutputPreview = preview;
      }
    } else if (typeStr === "turn.completed" || typeStr === "turn.failed") {
      turnActive = false;
      waitingProvider = false;
      providerConfirmed = false;
      outputRecent = false;
      openTools.clear();
      if (typeStr === "turn.completed") {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        const preview = redact(typeof payload.response === "string" ? payload.response : null);
        if (preview) modelOutputPreview = preview;
      }
    } else if (typeStr === "tool.updated" && event.payload) {
      const payload = event.payload as Record<string, unknown>;
      const kind = typeof payload.kind === "string" ? payload.kind : "";
      const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : `tc-${event.seq}`;
      const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
      if (kind === "scheduled" || kind === "started") {
        openTools.set(toolCallId, toolName ?? openTools.get(toolCallId) ?? "tool");
        providerConfirmed = false;
      } else if (kind === "result" || kind === "error") {
        openTools.delete(toolCallId);
      }
    }
  }

  const latestTool = [...openTools.entries()].at(-1) ?? null;
  if (latestTool) {
    activeToolCallId = latestTool[0];
    activeToolName = latestTool[1];
  }
  const providerSignal: ZaicodeDirectorProviderSignal = activeToolCallId
    ? "TOOL_RUNNING"
    : providerConfirmed || outputRecent
      ? "MODEL_OUTPUT_RECENT"
      : waitingProvider
        ? "WAITING_PROVIDER"
        : turnActive
          ? "TURN_ACTIVE"
          : "IDLE";
  return {
    providerRequestInFlight: !activeToolCallId && providerConfirmed,
    providerSignal,
    activeToolName,
    activeToolCallId,
    modelOutputPreview,
    lastEventAt,
  };
}

/**
 * Map durable Director lifecycle records into the shared stream event model.
 * Preserves semantic distinctions (SAIHANDOFF-25 §11 Issue B): never promotes
 * `JOB_TERMINAL` or `LAYER_CLOSED` into a fabricated `EXECUTOR_REPLIED` message.
 */
export function projectLifecycleRecordsToDirectorStream(
  campaign: ZaicodeAuditAutopilotCampaign,
  records: readonly ZaicodeDirectorLifecycleRecord[],
  redact: (input: string | null | undefined, maxChars?: number) => string | null,
  sequenceBase = 0,
): ZaicodeDirectorStreamEvent[] {
  let seq = sequenceBase;
  const results: ZaicodeDirectorStreamEvent[] = [];
  for (const record of records) {
    seq += 1;
    const evidence = record.evidence ?? [];
    const joined = evidence.join(" | ");
    let eventType: ZaicodeDirectorStreamEvent["eventType"] = "AUDIT_COMPLETED";
    let actor: ZaicodeDirectorStreamEvent["actor"] = "DIRECTOR";
    if (evidence.some((line) => line.startsWith("supervisoryDecision "))) {
      eventType = "SUPERVISORY_DECISION_RECORDED";
      actor = "DIRECTOR";
    } else if (evidence.some((line) => line.startsWith("supervisoryCooldown "))) {
      eventType = "MODEL_REQUEST_FAILED";
      actor = "HOST";
    } else if (evidence.some((line) => line.startsWith("directorChat "))) {
      eventType = evidence.some((line) => line.startsWith("directorChatError "))
        ? "MODEL_REQUEST_FAILED"
        : "MODEL_OUTPUT_AVAILABLE";
      actor = "MODEL";
    } else if (evidence.some((line) => line.startsWith("handoffPersisted "))) {
      eventType = "HANDOFF_PERSISTED";
      actor = "DIRECTOR";
    } else if (evidence.some((line) => line.startsWith("feedbackRetry "))) {
      eventType = "FEEDBACK_RETRY_SCHEDULED";
      actor = "DIRECTOR";
    } else if (
      evidence.some(
        (line) =>
          line.startsWith("deliveryState ADMITTED") ||
          line.startsWith("deliveryState DUPLICATE") ||
          line.startsWith("deliveryState QUEUED"),
      )
    ) {
      eventType = "FEEDBACK_QUEUED";
      actor = "HOST";
    } else if (
      evidence.some(
        (line) =>
          line.startsWith("deliveryState REJECTED") ||
          line.startsWith("deliveryState NOOP") ||
          line.startsWith("deliveryState REFUSED_") ||
          line.startsWith("deliveryState NO_SESSION") ||
          line.startsWith("deliveryState AMBIGUOUS_SESSION") ||
          line.startsWith("deliveryState AUTHORITY_BLOCKED") ||
          line.startsWith("deliveryState SOURCE_DRIFT"),
      )
    ) {
      eventType = "FEEDBACK_REJECTED";
      actor = "HOST";
    } else if (evidence.some((line) => line.startsWith("modelInput "))) {
      eventType = "FEEDBACK_DELIVERED";
      actor = "HOST";
    } else if (evidence.some((line) => line.startsWith("layerClosed "))) {
      eventType = "LAYER_CLOSED";
      actor = "HOST";
    } else if (evidence.some((line) => line.startsWith("executorMessage "))) {
      eventType = "EXECUTOR_MESSAGE";
      actor = "EXECUTOR";
    } else if (
      evidence.some((line) => line.startsWith("executorReply ") && !line.startsWith("executorReply closed on "))
    ) {
      eventType = "EXECUTOR_REPLIED";
      actor = "EXECUTOR";
    } else if (evidence.some((line) => line.startsWith("reaudit "))) {
      eventType = "REAUDIT_STARTED";
      actor = "DIRECTOR";
    } else if (evidence.some((line) => line.startsWith("waveStarted "))) {
      eventType = "AUDIT_WAVE_STARTED";
      actor = "DIRECTOR";
    } else if (evidence.some((line) => line.startsWith("waveCompleted "))) {
      eventType = "AUDIT_WAVE_COMPLETED";
      actor = "DIRECTOR";
    } else if (evidence.some((line) => line.startsWith("findings "))) {
      eventType = "FINDING_RECORDED";
      actor = "DIRECTOR";
    } else if (record.conclusionStatus === "CLEAN_VERIFIED") {
      eventType = "VERIFIED_REMEDIATION";
      actor = "DIRECTOR";
    } else if (record.kind === "JOB_TERMINAL") {
      eventType = "JOB_TERMINAL";
      actor = "HOST";
    } else if (record.kind === "EXECUTOR_HAND_BACK") {
      eventType = "EXECUTOR_HAND_BACK";
      actor = "EXECUTOR";
    } else if (record.kind === "REMEDIATION_COMPLETED") {
      eventType = "VERIFIED_REMEDIATION";
      actor = "DIRECTOR";
    }
    const auditCampaignId =
      evidence.find((line) => line.startsWith("auditCampaign "))?.slice("auditCampaign ".length).trim() ?? null;
    const jobId =
      evidence.find((line) => line.startsWith("job "))?.slice("job ".length).split(/\s+/)[0] ?? null;
    const artifactRef =
      evidence.find((line) => line.startsWith("handoffPath "))?.slice("handoffPath ".length).trim() ??
      evidence.find((line) => line.startsWith("report "))?.slice("report ".length).trim() ??
      evidence.find((line) => line.startsWith("layer "))?.slice("layer ".length).trim() ??
      null;
    results.push({
      eventId: record.id,
      eventSequence: seq,
      sourceStream: "lifecycle",
      sourceSequence: seq,
      timestamp: record.at,
      workspaceIdentity: record.workspaceKey,
      directorCampaignId: campaign.autopilotId,
      auditCampaignId,
      jobId,
      modelIdentity: record.modelIdentity ?? campaign.directorConfig?.modelId ?? null,
      actor,
      eventType,
      status: record.state,
      summary: redact(joined || `${record.kind} (${record.state})`) ?? `${record.kind} (${record.state})`,
      artifactRef,
    });
  }
  return results;
}

/** Project Quick3 wave states into structured wave start/completion stream events. */
export function projectAuditWavesToDirectorStream(
  directorCampaignId: string,
  audit: ZaicodeAuditCampaign,
  sequenceBase = 0,
): ZaicodeDirectorStreamEvent[] {
  let seq = sequenceBase;
  const out: ZaicodeDirectorStreamEvent[] = [];
  for (const wave of audit.waves) {
    if (wave.startedAt) {
      seq += 1;
      out.push({
        eventId: `audit:${audit.campaignId}:${wave.waveId}:start:${wave.attempt ?? 1}`,
        eventSequence: seq,
        sourceStream: "audit_wave",
        sourceSequence: seq,
        timestamp: wave.startedAt,
        workspaceIdentity: audit.workspaceKey,
        directorCampaignId,
        auditCampaignId: audit.campaignId,
        jobId: wave.jobId,
        modelIdentity: audit.effectiveModelIdentity ?? audit.modelIdentity ?? null,
        actor: "DIRECTOR",
        eventType: "AUDIT_WAVE_STARTED",
        status: wave.status,
        summary: `Quick3 wave ${wave.waveId} (attempt ${wave.attempt ?? 1}) ${wave.status}`,
        artifactRef: wave.reportFile,
      });
    }
    if (wave.completedAt) {
      seq += 1;
      out.push({
        eventId: `audit:${audit.campaignId}:${wave.waveId}:done:${wave.attempt ?? 1}`,
        eventSequence: seq,
        sourceStream: "audit_wave",
        sourceSequence: seq,
        timestamp: wave.completedAt,
        workspaceIdentity: audit.workspaceKey,
        directorCampaignId,
        auditCampaignId: audit.campaignId,
        jobId: wave.jobId,
        modelIdentity: audit.effectiveModelIdentity ?? audit.modelIdentity ?? null,
        actor: "DIRECTOR",
        eventType: "AUDIT_WAVE_COMPLETED",
        status: wave.status,
        summary: `Quick3 wave ${wave.waveId} finished (${wave.status}, ${wave.findings ?? 0} finding(s))`,
        artifactRef: wave.reportFile,
      });
    }
  }
  return out;
}
