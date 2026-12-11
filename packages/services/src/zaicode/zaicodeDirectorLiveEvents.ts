/**
 * T-619: read-only event stream adapter projecting existing Host/Core session
 * events (`ZCodeSessionEvent`), active Quick3 audit jobs, and durable Director
 * lifecycle records into structured `ZaicodeDirectorStreamEvent` entries.
 *
 * Never invents model thoughts, never leaks hidden chain-of-thought or secrets,
 * and never uses regex over free-text evidence as the source of tool events.
 */

import type {
  ZCodeSessionEvent,
  ZaicodeAuditAutopilotCampaign,
  ZaicodeDirectorLifecycleRecord,
  ZaicodeDirectorStreamEvent,
} from "@zcode/shared";
import {
  deriveLiveExecutionSignalsFromEvents,
  projectAuditWavesToDirectorStream,
  projectLifecycleRecordsToDirectorStream as projectLifecycleInternal,
} from "./zaicodeDirectorStreamProjectors.js";

export { projectAuditWavesToDirectorStream };

const MAX_PREVIEW_CHARS = 320;

const SECRET_PATTERNS: readonly RegExp[] = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})/g,
  /((?:api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** Strip secrets and cap length so tool/model previews stay safe and bounded. */
export function redactSensitivePreview(input: string | null | undefined, maxChars = MAX_PREVIEW_CHARS): string | null {
  if (typeof input !== "string") return null;
  let sanitized = input;
  for (const pattern of SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match, prefix?: string) => {
      if (match.startsWith("-----BEGIN")) return "[REDACTED_PRIVATE_KEY]";
      if (typeof prefix === "string" && prefix.length < match.length && !match.startsWith("sk-") && !match.startsWith("ghp_") && !match.startsWith("gho_") && !match.startsWith("AIza")) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  const compact = sanitized.trim();
  if (!compact) return null;
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

export function summarizeToolInput(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "string") return redactSensitivePreview(input, 160);
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    for (const key of ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url"]) {
      if (typeof record[key] === "string" && record[key]!.trim()) return redactSensitivePreview(`${key}: ${record[key]}`, 160);
    }
    try { return redactSensitivePreview(JSON.stringify(input), 160); } catch { return null; }
  }
  return redactSensitivePreview(String(input), 160);
}

function isoFromProtocolInstant(value: unknown, fallback: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
  }
  return fallback;
}

export interface SessionEventProjectionContext {
  workspaceIdentity: string;
  directorCampaignId: string;
  auditCampaignId: string | null;
  jobId: string | null;
  sessionId: string;
  modelIdentity: string | null;
}

/**
 * Project raw `ZCodeSessionEvent` frames from an existing audit/executor session
 * into structured `ZaicodeDirectorStreamEvent` rows. Hidden reasoning deltas are
 * skipped on purpose; only visible output and structured tool/turn lifecycle
 * facts are projected.
 */
export function projectSessionEventsToDirectorStream(
  events: readonly ZCodeSessionEvent[],
  context: SessionEventProjectionContext,
  sequenceBase = 0,
): ZaicodeDirectorStreamEvent[] {
  const projected: ZaicodeDirectorStreamEvent[] = [];
  const toolStartedById = new Map<string, { toolName: string; startedAt: string; commandSummary: string | null }>();
  let seq = sequenceBase;

  for (const event of events) {
    const timestamp = isoFromProtocolInstant(event.timestamp, new Date().toISOString());
    const base = {
      timestamp,
      workspaceIdentity: context.workspaceIdentity,
      directorCampaignId: context.directorCampaignId,
      auditCampaignId: context.auditCampaignId,
      jobId: context.jobId,
      sessionId: context.sessionId,
      modelIdentity: context.modelIdentity,
    };

    if (event.type === "turn.started") {
      seq += 1;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const turnNumber = typeof payload.turnNumber === "number" ? payload.turnNumber : undefined;
      projected.push({
        ...base,
        eventId: `sess:${context.sessionId}:${event.seq}:started`,
        eventSequence: seq,
        sourceStream: "session_event",
        sourceSequence: event.seq,
        actor: "MODEL",
        // SAIHANDOFF-25 §11 Issue A: turn existence alone is TURN_ACTIVE, not confirmed provider inference.
        eventType: "TURN_ACTIVE",
        status: "running",
        summary: `Model turn ${turnNumber ?? "?"} active (${context.modelIdentity ?? "model unresolved"})`,
        artifactRef: null,
      });
      continue;
    }

    if (event.type === "model.streaming") {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      // Never project hidden chain-of-thought (`reasoning` / `thinking`).
      const visibleChunk =
        typeof payload.text === "string"
          ? payload.text
          : typeof payload.delta === "string" && payload.field !== "reasoning"
            ? payload.delta
            : null;
      const preview = redactSensitivePreview(visibleChunk);
      if (preview) {
        seq += 1;
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:stream`,
          eventSequence: seq,
          actor: "MODEL",
          eventType: "MODEL_OUTPUT_AVAILABLE",
          status: "streaming",
          summary: preview,
          outputPreview: preview,
          streaming: true,
          artifactRef: null,
        });
      }
      continue;
    }

    if (event.type === "part.delta") {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      // Strictly exclude hidden reasoning/chain-of-thought deltas.
      if (payload.field === "reasoning") continue;
      const preview = redactSensitivePreview(typeof payload.delta === "string" ? payload.delta : null);
      if (!preview) continue;
      seq += 1;
      projected.push({
        ...base,
        eventId: `sess:${context.sessionId}:${event.seq}:delta`,
        eventSequence: seq,
        actor: "MODEL",
        eventType: "MODEL_OUTPUT_AVAILABLE",
        status: "streaming",
        summary: preview,
        outputPreview: preview,
        streaming: true,
        artifactRef: null,
      });
      continue;
    }

    if (event.type === "turn.completed") {
      seq += 1;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const responsePreview = redactSensitivePreview(
        typeof payload.response === "string" ? payload.response : null,
      );
      const resultType = typeof payload.resultType === "string" ? payload.resultType : "success";
      const durationMs = typeof payload.duration === "number" ? payload.duration : null;
      if (responsePreview) {
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:output`,
          eventSequence: seq,
          actor: "MODEL",
          eventType: "MODEL_OUTPUT_AVAILABLE",
          status: resultType,
          summary: responsePreview,
          outputPreview: responsePreview,
          streaming: false,
          artifactRef: null,
        });
        seq += 1;
      }
      projected.push({
        ...base,
        eventId: `sess:${context.sessionId}:${event.seq}:completed`,
        eventSequence: seq,
        actor: "MODEL",
        eventType: resultType === "success" ? "MODEL_REQUEST_COMPLETED" : "MODEL_REQUEST_FAILED",
        status: resultType,
        summary: `Model turn finished (${resultType}${durationMs !== null ? `, ${Math.round(durationMs)}ms` : ""})`,
        durationMs,
        outputPreview: responsePreview,
        artifactRef: null,
      });
      continue;
    }

    if (event.type === "turn.failed") {
      seq += 1;
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const errObj =
        payload.error && typeof payload.error === "object"
          ? (payload.error as Record<string, unknown>)
          : null;
      const msg =
        redactSensitivePreview(typeof errObj?.message === "string" ? errObj.message : null) ??
        "model request failed";
      projected.push({
        ...base,
        eventId: `sess:${context.sessionId}:${event.seq}:failed`,
        eventSequence: seq,
        actor: "MODEL",
        eventType: "MODEL_REQUEST_FAILED",
        status: "failed",
        summary: msg,
        outputPreview: msg,
        artifactRef: null,
      });
      continue;
    }

    if (event.type === "tool.updated" && event.payload) {
      const payload = event.payload as Record<string, unknown>;
      const kind = typeof payload.kind === "string" ? payload.kind : "";
      if (kind === "batch" || kind === "raw") continue;
      const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : `tc-${event.seq}`;
      const remembered = toolStartedById.get(toolCallId);
      const toolName =
        (typeof payload.toolName === "string" ? payload.toolName : null) ??
        remembered?.toolName ??
        "tool";

      if (kind === "scheduled") {
        const commandSummary = summarizeToolInput(payload.input);
        toolStartedById.set(toolCallId, { toolName, startedAt: timestamp, commandSummary });
        seq += 1;
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:tool-scheduled`,
          eventSequence: seq,
          actor: "TOOL",
          eventType: "TOOL_STARTED",
          status: "scheduled",
          summary: `${toolName}${commandSummary ? ` — ${commandSummary}` : ""}`,
          artifactRef: null,
          toolCallId,
          toolName,
          commandSummary,
          startedAt: timestamp,
          completedAt: null,
          exitStatus: null,
          durationMs: null,
          outputPreview: null,
        });
        continue;
      }

      if (kind === "started") {
        const startedAt = isoFromProtocolInstant(payload.startedAt, timestamp);
        const description = typeof payload.description === "string" ? payload.description : null;
        const commandSummary = remembered?.commandSummary ?? redactSensitivePreview(description, 160);
        toolStartedById.set(toolCallId, { toolName, startedAt, commandSummary });
        seq += 1;
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:tool-started`,
          eventSequence: seq,
          actor: "TOOL",
          eventType: "TOOL_STARTED",
          status: "running",
          summary: `${toolName}${commandSummary ? ` — ${commandSummary}` : ""}`,
          artifactRef: null,
          toolCallId,
          toolName,
          commandSummary,
          startedAt,
          completedAt: null,
          exitStatus: null,
          durationMs: null,
          outputPreview: null,
        });
        continue;
      }

      if (kind === "progress") {
        const outPrevObj =
          payload.outputPreview && typeof payload.outputPreview === "object"
            ? (payload.outputPreview as Record<string, unknown>)
            : null;
        const rawProgress =
          (typeof payload.stdoutTail === "string" ? payload.stdoutTail : null) ??
          (typeof payload.stderrTail === "string" ? payload.stderrTail : null) ??
          (typeof outPrevObj?.text === "string" ? outPrevObj.text : null);
        const preview = redactSensitivePreview(rawProgress);
        if (!preview) continue;
        seq += 1;
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:tool-progress`,
          eventSequence: seq,
          actor: "TOOL",
          eventType: "TOOL_OUTPUT_AVAILABLE",
          status: "running",
          summary: `${toolName}: ${preview}`,
          artifactRef: null,
          toolCallId,
          toolName,
          commandSummary: remembered?.commandSummary ?? null,
          startedAt: remembered?.startedAt ?? null,
          completedAt: null,
          exitStatus: null,
          durationMs: typeof payload.elapsedMs === "number" ? payload.elapsedMs : null,
          outputPreview: preview,
        });
        continue;
      }

      if (kind === "result") {
        const resultObj =
          payload.result && typeof payload.result === "object"
            ? (payload.result as Record<string, unknown>)
            : {};
        const ok = resultObj.success !== false && resultObj.isError !== true;
        const exitCode =
          typeof resultObj.exitCode === "number"
            ? resultObj.exitCode
            : typeof (resultObj.metadata as Record<string, unknown> | undefined)?.exitCode === "number"
              ? ((resultObj.metadata as Record<string, unknown>).exitCode as number)
              : ok
                ? 0
                : 1;
        const rawOutput =
          typeof resultObj.output === "string"
            ? resultObj.output
            : typeof resultObj.content === "string"
              ? resultObj.content
              : typeof resultObj.summary === "string"
                ? resultObj.summary
                : null;
        const preview = redactSensitivePreview(rawOutput);
        const artifactRef =
          typeof resultObj.artifactPath === "string"
            ? resultObj.artifactPath
            : typeof (resultObj.metadata as Record<string, unknown> | undefined)?.artifactPath === "string"
              ? ((resultObj.metadata as Record<string, unknown>).artifactPath as string)
              : null;
        const duration = typeof payload.duration === "number" ? payload.duration : 0;
        seq += 1;
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:tool-result`,
          eventSequence: seq,
          actor: "TOOL",
          eventType: ok ? "TOOL_COMPLETED" : "TOOL_FAILED",
          status: ok ? "completed" : "failed",
          summary: `${toolName} ${ok ? "completed" : "failed"} (exit ${exitCode}, ${Math.round(duration)}ms)`,
          artifactRef,
          toolCallId,
          toolName,
          commandSummary: remembered?.commandSummary ?? null,
          startedAt: remembered?.startedAt ?? null,
          completedAt: timestamp,
          exitStatus: exitCode,
          durationMs: duration,
          outputPreview: preview,
        });
        continue;
      }

      if (kind === "error") {
        const errObj =
          payload.error && typeof payload.error === "object"
            ? (payload.error as Record<string, unknown>)
            : {};
        const errText =
          redactSensitivePreview(typeof errObj.message === "string" ? errObj.message : null) ??
          "tool failed";
        const errCode =
          typeof errObj.code === "string" || typeof errObj.code === "number" ? errObj.code : "error";
        seq += 1;
        projected.push({
          ...base,
          eventId: `sess:${context.sessionId}:${event.seq}:tool-error`,
          eventSequence: seq,
          actor: "TOOL",
          eventType: "TOOL_FAILED",
          status: "failed",
          summary: `${toolName} error: ${errText}`,
          artifactRef: null,
          toolCallId,
          toolName,
          commandSummary: remembered?.commandSummary ?? null,
          startedAt: remembered?.startedAt ?? null,
          completedAt: timestamp,
          exitStatus: errCode,
          durationMs: null,
          outputPreview: errText,
        });
      }
    }
  }

  return projected;
}

/**
 * Derive provider-level inference and active-tool truth from real session events.
 * Used to distinguish `MODEL_REQUEST_RUNNING` / `TOOL_RUNNING` from a generic
 * `AUDIT_JOB_RUNNING` record without fabricating provider activity.
 */
export function deriveLiveExecutionSignals(events: readonly ZCodeSessionEvent[]): {
  providerRequestInFlight: boolean;
  providerSignal: import("@zcode/shared").ZaicodeDirectorProviderSignal;
  activeToolName: string | null;
  activeToolCallId: string | null;
  modelOutputPreview: string | null;
  lastEventAt: number | null;
} {
  return deriveLiveExecutionSignalsFromEvents(events, redactSensitivePreview);
}

/** Map durable Director lifecycle records into the shared stream event model. */
export function projectLifecycleRecordsToDirectorStream(
  campaign: ZaicodeAuditAutopilotCampaign,
  records: readonly ZaicodeDirectorLifecycleRecord[],
  sequenceBase = 0,
): ZaicodeDirectorStreamEvent[] {
  return projectLifecycleInternal(campaign, records, redactSensitivePreview, sequenceBase);
}
