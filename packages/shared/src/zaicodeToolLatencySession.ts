import {
  buildToolLatencyLedger,
  summarizeToolLatencySession,
  type ToolLatencySessionSummary,
  type ToolLatencyTurnLedger,
} from "./zaicodeToolLatencyLedger.js";
import {
  summarizeToolAdmission,
  toolAdmissionSpans,
  type ToolAdmissionSpan,
  type ToolAdmissionStageSummary,
  type ToolWaitReason,
} from "./zaicodeToolAdmission.js";
import type { ToolLatencyMark } from "./zaicodeToolLatencyMarks.js";
import type { ZCodeMessageInfo } from "./zcode-protocol-legacy-types.js";
import { redactTelemetryText } from "./telemetryRedaction.js";

/** Structural subset of a stored session message; a `ZCodeMessage` satisfies it. */
export interface ToolLatencySessionMessage {
  info: {
    role: string;
    messageId: string;
    parentMessageId?: string;
    timing?: Extract<ZCodeMessageInfo, { role: "assistant" }>["timing"];
    synthetic?: boolean;
    semantics?: { origin: string; kind?: string };
    metadata?: { [key: string]: unknown };
    time: { created: number; completed?: number };
  };
  parts: readonly {
    type: string;
    callId?: string;
    metadata?: Record<string, unknown>;
    tool?: string;
    anchorMessageId?: string;
    timelineType?: string;
    phase?: string;
    time?: { start?: number; end?: number };
    state?: {
      status?: string;
      startedAt?: number;
      completedAt?: number;
    };
  }[];
}

export interface ToolLatencySessionTurn {
  turnId: string;
  responseCount: number;
  ledger: ToolLatencyTurnLedger;
  toolEvents: readonly ToolLatencySessionToolEvent[];
}

interface ToolLatencySessionToolEvent {
  id: string;
  name: string;
  initializedAt?: number;
  startedAt?: number;
  completedAt?: number;
  status?: string;
  admission: readonly ToolAdmissionSpan[];
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export interface ToolLatencySnapshot {
  id: string;
  name: string;
  status: "pending" | "running";
  elapsedMs: number | null;
  /** Set only for a pending call whose record or siblings name the cause. */
  waitingFor?: ToolWaitReason;
}

/** Snapshot only. Never count the time since a historical, interrupted turn as current work. */
export function latestToolLatencySnapshot(
  messages: readonly ToolLatencySessionMessage[],
  observedAt: number,
): ToolLatencySnapshot[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const { role, messageId, semantics, time, metadata, synthetic } = message.info;
    if (role === "user" && (synthetic || metadata?.steerDelivery === "guide")) continue;
    if (semantics?.kind === "timeline_event" || semantics?.kind === "compact_summary") continue;
    if (role !== "assistant" || finite(time.completed)) return [];
    const snapshots: ToolLatencySnapshot[] = [];
    const running = message.parts.flatMap((part) =>
      part.type === "tool" && part.callId && part.state?.status === "running" ? [part.tool ?? part.callId] : []);
    for (const part of message.parts) {
      const status = part.state?.status;
      if (part.type !== "tool" || !part.callId || (status !== "pending" && status !== "running")) continue;
      const since = status === "running" ? part.state?.startedAt : part.metadata?.toolInitializedAt;
      const waitingFor: ToolWaitReason | undefined = status !== "pending" ? undefined
        : part.metadata?.toolWait === "source_check" ? { kind: "source_check" }
          : running.length > 0 ? { kind: "running_tools", tools: running } : undefined;
      snapshots.push({
        id: `${messageId}/${part.callId}`,
        name: part.tool ?? part.callId,
        status,
        elapsedMs: finite(since) && since >= time.created && finite(observedAt) && observedAt >= since
          ? observedAt - since : null,
        ...(waitingFor ? { waitingFor } : {}),
      });
    }
    return snapshots;
  }
  return [];
}

interface TurnEvidence {
  marks: ToolLatencyMark[];
  responseCount: number;
  latestResponseAt: number;
  latestResponseCompleted: boolean;
  toolEvents: ToolLatencySessionToolEvent[];
}

function recordResponse(evidence: TurnEvidence, response: ToolLatencySessionMessage): void {
  const { marks } = evidence;
  const { messageId, time, timing } = response.info;
  marks.push({ kind: "transcript_boundary", at: time.created });
  for (const { invokedAt, firstContentAt, endedAt } of timing?.provider ?? []) {
    if (!finite(invokedAt) || !finite(endedAt) || endedAt < invokedAt) continue;
    if (finite(firstContentAt) && firstContentAt >= invokedAt && firstContentAt <= endedAt) {
      marks.push(
        { kind: "observed_interval", stage: "dispatch_to_first_output", at: invokedAt, end: firstContentAt },
        { kind: "observed_interval", stage: "provider_streaming", at: firstContentAt, end: endedAt },
      );
    } else {
      marks.push({ kind: "observed_interval", stage: "provider_request", at: invokedAt, end: endedAt });
    }
    marks.push({ kind: "transcript_boundary", at: endedAt });
  }
  const deliveries = new Map(timing?.tools?.map((entry) => [entry.callId, entry]));
  for (const part of response.parts) {
    if (part.type !== "tool" || part.callId === undefined) continue;
    // 同一供应商调用 ID 可以在不同响应的重试中复用。
    const toolId = `${messageId}/${part.callId}`;
    const { startedAt, completedAt } = part.state ?? {};
    const delivery = deliveries.get(part.callId);
    evidence.toolEvents.push({
      id: toolId, name: part.tool ?? part.callId, initializedAt: delivery?.initializedAt ??
        (finite(part.metadata?.toolInitializedAt) ? part.metadata.toolInitializedAt : undefined),
      startedAt, completedAt, status: part.state?.status,
      admission: toolAdmissionSpans(part.metadata),
    });
    if (finite(delivery?.initializedAt) && finite(startedAt) && delivery.initializedAt <= startedAt) {
      marks.push({ kind: "tool_queued", at: delivery.initializedAt, toolId });
    }
    if (finite(startedAt)) marks.push({ kind: "tool_started", at: startedAt, toolId });
    if (finite(startedAt) && finite(completedAt) && completedAt >= startedAt) {
      marks.push({ kind: "tool_ended", at: completedAt, toolId });
      if (delivery && completedAt <= delivery.serializedAt && delivery.serializedAt <= delivery.persistedAt &&
          delivery.persistedAt <= delivery.availableToHistoryAt) {
        const encodeMs = evidence.toolEvents.at(-1)?.admission.find(({ stage }) => stage === "encode_result")?.ms;
        if (encodeMs !== undefined && delivery.serializedAt - encodeMs >= completedAt) {
          marks.push({ kind: "tool_result_collected", at: delivery.serializedAt - encodeMs, toolId });
        }
        marks.push(
          { kind: "tool_result_serialized", at: delivery.serializedAt, toolId },
          { kind: "tool_result_persisted", at: delivery.persistedAt, toolId },
          { kind: "tool_result_delivered", at: delivery.availableToHistoryAt, toolId },
        );
      }
    }
  }
  const completedAt = time.completed;
  const completed = finite(completedAt) && completedAt >= time.created;
  if (completed) marks.push({ kind: "transcript_boundary", at: completedAt });
  if (time.created >= evidence.latestResponseAt) {
    evidence.latestResponseAt = time.created;
    evidence.latestResponseCompleted = completed;
  }
  evidence.responseCount++;
}

/**
 * Associate each response with a turn in one pass through transcript order.
 * Only previously seen parent IDs can provide an ingress timestamp.
 */
export function toolLatencyTurnsFromSession(
  messages: readonly ToolLatencySessionMessage[],
): readonly ToolLatencySessionTurn[] {
  type Input = { turnId: string; createdAt: number };
  const inputs = new Map<string, Input>();
  const turns = new Map<string, TurnEvidence>();
  const responseOwners = new Map<string, string>();
  const pendingCompaction = new Map<string, ToolLatencyMark[]>();
  let latestInput: Input | undefined;
  for (const message of messages) {
    const { role, messageId, time, parentMessageId, metadata, synthetic, semantics } = message.info;
    if (role === "user") {
      if (metadata?.steerDelivery === "guide" || synthetic ||
          (semantics && semantics.origin !== "real_user" && semantics.kind !== "user_prompt")) {
        if (latestInput) inputs.set(messageId, latestInput);
      } else {
        latestInput = { turnId: messageId, createdAt: time.created };
        inputs.set(messageId, latestInput);
      }
      continue;
    }
    if (role !== "assistant" || !finite(time.created)) continue;
    if (semantics?.kind === "timeline_event" || semantics?.kind === "compact_summary") {
      for (const part of message.parts) {
        const anchor = part.anchorMessageId ?? parentMessageId;
        const owner = anchor ? inputs.get(anchor)?.turnId ?? responseOwners.get(anchor) : undefined;
        const { start, end } = part.time ?? {};
        if (part.timelineType !== "context_compaction" || part.phase === "standalone_turn" ||
            !owner || !finite(start) || !finite(end) || end < start) continue;
        const evidence = turns.get(owner);
        const marks = evidence?.marks ?? pendingCompaction.get(owner) ?? [];
        marks.push(
          { kind: "observed_interval", stage: "context_compaction", at: start, end },
          { kind: "transcript_boundary", at: end },
        );
        if (!evidence) pendingCompaction.set(owner, marks);
      }
      continue;
    }
    const parent = parentMessageId === undefined ? latestInput : inputs.get(parentMessageId);
    const owner = parent && (!finite(parent.createdAt) || parent.createdAt <= time.created) ? parent : undefined;
    const turnId = owner?.turnId ?? messageId;
    responseOwners.set(messageId, turnId);
    let evidence = turns.get(turnId);
    if (!evidence) {
      evidence = {
        marks: pendingCompaction.get(turnId) ?? [],
        responseCount: 0, latestResponseAt: -Infinity, latestResponseCompleted: false, toolEvents: [],
      };
      pendingCompaction.delete(turnId);
      if (finite(owner?.createdAt)) evidence.marks.push({ kind: "transcript_boundary", at: owner.createdAt });
      turns.set(turnId, evidence);
    }
    recordResponse(evidence, message);
  }
  return [...turns].map(([turnId, { marks, responseCount, latestResponseCompleted, toolEvents }]) => {
    // 工具并行时，持久化顺序与实际时序可能不同。
    marks.sort((left, right) => left.at - right.at);
    let maxAt: number | undefined;
    for (const mark of marks) {
      const candidate =
        mark.kind === "observed_interval" && finite(mark.end) ? Math.max(mark.at, mark.end) : mark.at;
      if (maxAt === undefined || candidate > maxAt) maxAt = candidate;
    }
    if (maxAt !== undefined && latestResponseCompleted) marks.push({ kind: "turn_end", at: maxAt });
    return {
      turnId,
      responseCount,
      toolEvents,
      ledger: buildToolLatencyLedger(marks, { resultDeliveryObservable: false, inferGapStages: false }),
    };
  });
}

export interface ToolLatencySessionBreakdown {
  summary: ToolLatencySessionSummary;
  /** Recorded waits around tool execution, largest total first. */
  admission: readonly ToolAdmissionStageSummary[];
  turns: readonly ToolLatencySessionTurn[];
}

/** Whole-session breakdown an operator or an evidence reader can cite. */
export function toolLatencySessionBreakdown(
  messages: readonly ToolLatencySessionMessage[],
): ToolLatencySessionBreakdown {
  const turns = toolLatencyTurnsFromSession(messages);
  return {
    summary: summarizeToolLatencySession(turns.map((turn) => turn.ledger)),
    admission: summarizeToolAdmission(turns.flatMap((turn) => turn.toolEvents.map((event) => event.admission))),
    turns,
  };
}

export interface RankedToolLatencyEvent {
  id: string;
  name: string;
  turnId: string;
  status?: string;
  startedAt?: number;
  completedAt?: number;
  /** Measured execution span; null while the call has no terminal stamp. */
  durationMs: number | null;
}

/**
 * Slowest recorded tool operations, largest first (SRC-551 §11). Only measured
 * spans are ranked; an open call carries null instead of an invented duration,
 * and ties keep transcript order.
 */
export function rankToolLatencyEvents(
  turns: readonly ToolLatencySessionTurn[],
  limit = 5,
): RankedToolLatencyEvent[] {
  const events: RankedToolLatencyEvent[] = [];
  for (const turn of turns) {
    for (const event of turn.toolEvents) {
      const measured = finite(event.startedAt) && finite(event.completedAt) && event.completedAt >= event.startedAt;
      events.push({
        id: event.id,
        name: event.name,
        turnId: turn.turnId,
        status: event.status,
        startedAt: event.startedAt,
        completedAt: event.completedAt,
        durationMs: measured ? event.completedAt! - event.startedAt! : null,
      });
    }
  }
  return events
    .map((event, index) => ({ event, index }))
    .sort((left, right) =>
      (right.event.durationMs ?? -1) - (left.event.durationMs ?? -1) || left.index - right.index)
    .slice(0, Math.max(0, limit))
    .map(({ event }) => event);
}

const humanMs = (ms: number): string =>
  ms >= 60_000 ? `${(ms / 60_000).toFixed(2)} min` : ms >= 1_000 ? `${(ms / 1_000).toFixed(2)} s` : `${Math.round(ms)} ms`;

/**
 * Compact text breakdown: one block per turn plus the session totals.
 *
 * A stage sharing less than `minShare` of the turn is omitted from the turn
 * block but still counted in `unattributed`/`attributed`, so the block never
 * implies the turn was fully explained.
 */
export function formatToolLatencyBreakdown(
  breakdown: ToolLatencySessionBreakdown,
  options: { minShare?: number; maxTurns?: number; includeToolEvents?: boolean } = {},
): string {
  const minShare = options.minShare ?? 0.005;
  const maxTurns = options.maxTurns ?? 8;
  const { summary, admission, turns } = breakdown;
  const lines = [
    `# Turn latency breakdown — ${summary.turns} turn(s), wall ${humanMs(summary.elapsedMs)}`,
    `tool wall time ${humanMs(summary.toolExecutionMs)}, cumulative tool duration ${humanMs(summary.cumulativeToolExecutionMs)}, ` +
      `unattributed ${humanMs(summary.unattributedMs)}, ` +
      `coverage ${(summary.coverage * 100).toFixed(2)}%`,
    `inter-tool gap p50 ${humanMs(summary.interToolMs.p50)} p95 ${humanMs(summary.interToolMs.p95)} ` +
      `max ${humanMs(summary.interToolMs.max)} (n=${summary.interToolMs.count})`,
    `session stages: ` +
      summary.stageTotals
        .slice(0, 6)
        .map((total) => `${total.stage} ${(total.share * 100).toFixed(1)}%`)
        .join(", "),
    ...(admission.length > 0 ? [
      "tool waits (summed over calls): " + admission
        .map(({ stage, totalMs, count, p95, max }) =>
          `${stage} ${humanMs(totalMs)} p95 ${humanMs(p95)} max ${humanMs(max)} (n=${count})`)
        .join(", "),
    ] : []),
  ];
  for (const turn of turns.slice(0, maxTurns)) {
    const elapsed = turn.ledger.end - turn.ledger.start;
    const stages = turn.ledger.stageTotals
      .filter((total) => total.share >= minShare)
      .map((total) => `${total.stage} ${humanMs(total.ms)}`)
      .join(", ");
    lines.push(
      `- ${diagnosticLabel(turn.turnId)}: ${humanMs(elapsed)}, coverage ${(turn.ledger.coverage * 100).toFixed(2)}%${stages ? ` — ${stages}` : ""}`,
    );
    const codes = [...new Set(turn.ledger.violations.map((violation) => violation.code))];
    if (codes.length > 0) lines.push(`  lifecycle: ${codes.join(", ")}`);
  }
  if (turns.length > maxTurns) lines.push(`- (${turns.length - maxTurns} more turn(s) omitted)`);
  if (options.includeToolEvents) {
    const utc = (at?: number) => finite(at) && Number.isFinite(new Date(at).getTime())
      ? new Date(at).toISOString()
      : "unrecorded";
    lines.push("# Tool event timing");
    for (const turn of turns) {
      for (const event of turn.toolEvents) {
        const { initializedAt, startedAt, completedAt } = event;
        const duration = finite(startedAt) && finite(completedAt) && completedAt >= startedAt
          ? humanMs(completedAt - startedAt) : "unrecorded";
        const waits = event.admission.filter(({ ms }) => ms >= 1).map(({ stage, ms }) => `${stage} ${humanMs(ms)}`).join(", ");
        lines.push(`- ${diagnosticLabel(event.name)} (${diagnosticLabel(event.id)}) ${diagnosticLabel(event.status ?? "unknown")} · initialized ${utc(initializedAt)} · started ${utc(startedAt)} · execution ${duration} · ended ${utc(completedAt)}${waits ? ` · ${waits}` : ""}`);
      }
    }
  }
  return lines.join("\n");
}

function diagnosticLabel(text: string): string {
  return redactTelemetryText(text).replace(/[\r\n`]/g, " ");
}
