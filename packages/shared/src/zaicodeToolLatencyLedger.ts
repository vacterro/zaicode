import {
  stageAfter,
  TOOL_LATENCY_STAGES,
  type ToolLatencyInterval,
  type ToolLatencyMark,
  type ToolLatencyStage,
  type ToolLatencyStageTotal,
  type ToolLatencyTurnLedger,
  type ToolLatencyViolation,
} from "./zaicodeToolLatencyMarks.js";

export type {
  ToolLatencyInterval,
  ToolLatencyMark,
  ToolLatencyStage,
  ToolLatencyStageTotal,
  ToolLatencyTurnLedger,
  ToolLatencyViolation,
  ToolLatencyViolationCode,
} from "./zaicodeToolLatencyMarks.js";
export { TOOL_LATENCY_STAGES, stageAfter } from "./zaicodeToolLatencyMarks.js";

const finite = (value: number) => Number.isFinite(value);

interface ToolTrace {
  queueAt?: number;
  startAt?: number;
  endedAt?: number;
  collectedAt?: number;
  serializedAt?: number;
  persistedAt?: number;
  deliveredAt?: number;
  backgroundAt?: number;
  backgroundReturnAt?: number;
  mutation: boolean;
}

/** Where a turn's time actually went, largest first. */
export function toolLatencyStageTotals(
  intervals: readonly ToolLatencyInterval[],
  elapsedMs: number,
): readonly ToolLatencyStageTotal[] {
  const totals = new Map<ToolLatencyStage, number>();
  for (const interval of intervals) {
    totals.set(interval.stage, (totals.get(interval.stage) ?? 0) + (interval.end - interval.start));
  }
  return [...totals.entries()]
    .map(([stage, ms]) => ({ stage, ms, share: elapsedMs > 0 ? ms / elapsedMs : 0 }))
    .filter((total) => total.ms > 0)
    .sort((left, right) => right.ms - left.ms || left.stage.localeCompare(right.stage));
}

/**
 * Build one turn's interval ledger.
 *
 * Marks must be in observation order; a mark that moves time backwards is
 * recorded as `NON_MONOTONIC` and sorted by timestamp rather than dropped, so
 * one clock glitch cannot erase the rest of the turn.
 */
export interface ToolLatencyLedgerOptions {
  /**
   * Whether the source records serialization/delivery timestamps. A durable
   * session transcript does not, and reporting every tool as undelivered would
   * be a wall of noise hiding that one structural fact.
   */
  resultDeliveryObservable?: boolean;
  /** Persisted evidence can require explicit start and end for each stage. */
  inferGapStages?: boolean;
}

export function buildToolLatencyLedger(
  marks: readonly ToolLatencyMark[],
  options: ToolLatencyLedgerOptions = {},
): ToolLatencyTurnLedger {
  const deliveryObservable = options.resultDeliveryObservable ?? true;
  const violations: ToolLatencyViolation[] = [];
  const usable = marks.filter((mark) => finite(mark.at));
  for (let index = 1; index < usable.length; index += 1) {
    const previous = usable[index - 1];
    const current = usable[index];
    if (previous && current && current.at < previous.at) {
      violations.push({
        code: "NON_MONOTONIC",
        at: current.at,
        detail: `${current.kind} at ${current.at} follows ${previous.kind} at ${previous.at}`,
      });
    }
  }
  const ordered = [...usable].sort((left, right) => left.at - right.at);
  const start = ordered[0]?.at ?? 0;
  const turnEnd = ordered.find((mark) => mark.kind === "turn_end");
  const maxObservedEnd = ordered.reduce(
    (latest, mark) =>
      Math.max(latest, mark.at, mark.kind === "observed_interval" && finite(mark.end) ? mark.end : mark.at),
    start,
  );
  const end = turnEnd?.at ?? maxObservedEnd;
  const traces = new Map<string, ToolTrace>();
  const spans: ToolLatencyInterval[] = [];
  let cancelRequestedAt: number | undefined;

  for (const mark of ordered) {
    const trace = "toolId" in mark ? traces.get(mark.toolId) : undefined;
    switch (mark.kind) {
      case "tool_queued": {
        const existing = traces.get(mark.toolId);
        if (existing?.queueAt !== undefined) {
          violations.push({
            code: "DUPLICATE_DISPATCH",
            at: mark.at,
            toolId: mark.toolId,
            detail: "queued twice for the same tool call",
          });
          break;
        }
        traces.set(mark.toolId, { ...existing, mutation: existing?.mutation ?? false, queueAt: mark.at });
        break;
      }
      case "tool_started": {
        const existing = traces.get(mark.toolId);
        if (existing?.startAt !== undefined) {
          violations.push({
            code: "DUPLICATE_DISPATCH",
            at: mark.at,
            toolId: mark.toolId,
            detail: "started again before the previous attempt reported a terminal state",
          });
          break;
        }
        const next: ToolTrace = { ...existing, mutation: mark.mutation === true, startAt: mark.at };
        traces.set(mark.toolId, next);
        if (next.queueAt !== undefined && next.queueAt <= mark.at) {
          spans.push({
            stage: "output_to_tool_admission",
            start: next.queueAt,
            end: mark.at,
            toolId: mark.toolId,
          });
        }
        break;
      }
      case "tool_ended": {
        if (trace?.startAt === undefined) {
          violations.push({
            code: "TOOL_ENDED_BEFORE_START",
            at: mark.at,
            toolId: mark.toolId,
            detail: "terminal mark without an observed start",
          });
          break;
        }
        if (trace.endedAt !== undefined) break;
        const next: ToolTrace = { ...trace, endedAt: mark.at };
        traces.set(mark.toolId, next);
        spans.push({ stage: "tool_execution", start: trace.startAt, end: mark.at, toolId: mark.toolId });
        break;
      }
      case "tool_result_collected": {
        if (trace?.endedAt === undefined || trace.collectedAt !== undefined) break;
        traces.set(mark.toolId, { ...trace, collectedAt: mark.at });
        spans.push({ stage: "tool_batch_wait", start: trace.endedAt, end: mark.at, toolId: mark.toolId });
        break;
      }
      case "tool_result_serialized": {
        if (trace?.endedAt === undefined) {
          violations.push({
            code: "RESULT_BEFORE_TERMINAL",
            at: mark.at,
            toolId: mark.toolId,
            detail: "result serialized before the tool reported a terminal state",
          });
          break;
        }
        if (trace.serializedAt !== undefined) break;
        traces.set(mark.toolId, { ...trace, serializedAt: mark.at });
        spans.push({
          stage: "tool_result_serialization",
          start: trace.collectedAt ?? trace.endedAt,
          end: mark.at,
          toolId: mark.toolId,
        });
        break;
      }
      case "tool_result_delivered": {
        if (trace?.serializedAt === undefined) {
          violations.push({
            code: "DELIVERY_BEFORE_SERIALIZATION",
            at: mark.at,
            toolId: mark.toolId,
            detail: "result delivered before it was serialized",
          });
          break;
        }
        if (trace.deliveredAt !== undefined) break;
        traces.set(mark.toolId, { ...trace, deliveredAt: mark.at });
        spans.push({
          stage: "result_delivery_wait",
          start: trace.persistedAt ?? trace.serializedAt,
          end: mark.at,
          toolId: mark.toolId,
        });
        break;
      }
      case "tool_result_persisted": {
        if (trace?.serializedAt === undefined || trace.persistedAt !== undefined) break;
        traces.set(mark.toolId, { ...trace, persistedAt: mark.at });
        spans.push({ stage: "tool_result_persistence", start: trace.serializedAt, end: mark.at, toolId: mark.toolId });
        break;
      }
      case "observed_interval":
        if (finite(mark.end)) spans.push({ stage: mark.stage, start: mark.at, end: mark.end });
        break;
      case "cancel_requested":
        cancelRequestedAt = mark.at;
        break;
      case "cancel_acknowledged":
        if (cancelRequestedAt === undefined) {
          violations.push({
            code: "CANCEL_ACK_WITHOUT_REQUEST",
            at: mark.at,
            detail: "cancellation acknowledged with no recorded request",
          });
        } else if (mark.at >= cancelRequestedAt) {
          spans.push({ stage: "cancellation_pending", start: cancelRequestedAt, end: mark.at });
          cancelRequestedAt = undefined;
        }
        break;
      case "background_entered": {
        const existing = traces.get(mark.toolId);
        if (existing?.backgroundAt !== undefined) break;
        traces.set(mark.toolId, { ...existing, mutation: existing?.mutation ?? false, backgroundAt: mark.at });
        break;
      }
      case "background_returned": {
        if (trace?.backgroundAt === undefined || mark.at < trace.backgroundAt) break;
        spans.push({
          stage: "background_execution",
          start: trace.backgroundAt,
          end: mark.at,
          toolId: mark.toolId,
        });
        traces.set(mark.toolId, { ...trace, backgroundReturnAt: mark.at });
        break;
      }
      default:
        break;
    }
  }

  if (cancelRequestedAt !== undefined) {
    spans.push({ stage: "cancellation_pending", start: cancelRequestedAt, end });
  }
  let undeliveredWithoutObservation = 0;
  for (const [toolId, trace] of traces) {
    if (trace.startAt !== undefined && trace.endedAt === undefined) {
      spans.push({ stage: "tool_execution", start: trace.startAt, end, toolId });
      if (!turnEnd) continue;
      violations.push({
        code: "TURN_ENDED_WITH_OPEN_TOOL",
        at: end,
        toolId,
        detail: "turn ended while the tool never reported a terminal state",
      });
    } else if (turnEnd && trace.endedAt !== undefined && trace.deliveredAt === undefined && trace.backgroundReturnAt === undefined) {
      if (!deliveryObservable) {
        undeliveredWithoutObservation += 1;
        continue;
      }
      violations.push({
        code: "TOOL_RESULT_UNDELIVERED",
        at: trace.endedAt,
        toolId,
        detail: "tool finished but its result was never observed as delivered",
      });
    }
  }
  if (undeliveredWithoutObservation > 0) {
    violations.push({
      code: "DELIVERY_NOT_RECORDED",
      at: end,
      detail: `${undeliveredWithoutObservation} tool result(s) have no recorded delivery timestamp in this source`, 
    });
  }

  const clamped = spans
    .map((span) => ({ ...span, start: Math.max(start, span.start), end: Math.min(end, span.end) }))
    .filter((span) => span.end > span.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);

  let intervals: ToolLatencyInterval[] = [];
  let cursor = start;
  let markIndex = 0;
  // A gap is split at every mark boundary and named by the mark that OPENED
  // it, never by the mark that closes it: otherwise the wait before a tool
  // start inherits that tool's own stage and the dead time is misattributed.
  const pushGap = (from: number, to: number) => {
    let at = from;
    while (at < to) {
      while (markIndex < ordered.length && ordered[markIndex]!.at <= at) markIndex++;
      const boundary = Math.min(to, ordered[markIndex]?.at ?? to);
      intervals.push({ stage: stageAfter(ordered[markIndex - 1]), start: at, end: boundary });
      at = boundary;
    }
  };

  if (options.inferGapStages === false) {
    intervals = sessionWallIntervals([...clamped, { stage: "unattributed", start, end }]);
  } else {
    // SRC-556: union overlapping spans by stage priority first so a wider
    // surrounding span (e.g. provider_request) never drops a nested tool span.
    const unified = sessionWallIntervals(clamped);
    for (const span of unified) {
      if (span.start > cursor) pushGap(cursor, span.start);
      intervals.push(span);
      cursor = Math.max(cursor, span.end);
    }
    pushGap(cursor, end);
  }

  const elapsed = Math.max(0, end - start);
  const unattributedMs = intervals
    .filter((interval) => interval.stage === "unattributed")
    .reduce((total, interval) => total + (interval.end - interval.start), 0);
  const toolExecutionMs = intervals
    .filter((interval) => interval.stage === "tool_execution")
    .reduce((total, interval) => total + (interval.end - interval.start), 0);
  return {
    start,
    end,
    closed: turnEnd !== undefined,
    intervals,
    unattributedMs,
    attributedMs: elapsed - unattributedMs,
    toolExecutionMs,
    toolExecutions: clamped.filter((span) =>
      span.stage === "tool_execution" && span.toolId !== undefined &&
      traces.get(span.toolId)?.endedAt !== undefined),
    coverage: elapsed === 0 ? 0 : (elapsed - unattributedMs) / elapsed,
    stageTotals: toolLatencyStageTotals(intervals, elapsed),
    tools: [...traces.keys()],
    violations,
  };
}

export interface ToolLatencyQuantiles {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

export interface ToolLatencySessionSummary {
  turns: number;
  /** Union of observed turn wall intervals, excluding idle time between turns. */
  elapsedMs: number;
  toolExecutionMs: number;
  /** Sum of completed tool durations, including overlapping operations. */
  cumulativeToolExecutionMs: number;
  unattributedMs: number;
  coverage: number;
  /** Dead time between one tool's terminal state and the next tool's start. */
  interToolMs: ToolLatencyQuantiles;
  toolExecution: ToolLatencyQuantiles;
  /** Per-session breakdown, largest stage first. */
  stageTotals: readonly ToolLatencyStageTotal[];
  violations: readonly ToolLatencyViolation[];
}

/** Nearest-rank quantiles; an empty sample reports zeros, never NaN. */
export function latencyQuantiles(samples: readonly number[]): ToolLatencyQuantiles {
  const clean = samples.filter((value) => finite(value) && value >= 0).sort((left, right) => left - right);
  if (clean.length === 0) return { count: 0, p50: 0, p95: 0, max: 0 };
  const rank = (ratio: number) =>
    clean[Math.min(clean.length - 1, Math.max(0, Math.ceil(ratio * clean.length) - 1))] as number;
  return { count: clean.length, p50: rank(0.5), p95: rank(0.95), max: clean[clean.length - 1] as number };
}

// 实际工具执行优先于与其重叠的阶段。未知区间不遮盖已测量区间。
const sessionStageOrder: readonly ToolLatencyStage[] = [
  "tool_execution",
  ...TOOL_LATENCY_STAGES.filter((stage) => stage !== "tool_execution"),
];

function sessionWallIntervals(intervals: readonly ToolLatencyInterval[]): ToolLatencyInterval[] {
  const valid = intervals.filter(({ start, end }) => finite(start) && finite(end) && end > start);
  if (valid.length === 0) return [];
  const boundaries = valid.flatMap(({ stage, start, end }) => [
    { at: start, stage, delta: 1 },
    { at: end, stage, delta: -1 },
  ]).sort((left, right) => left.at - right.at);
  const active = new Map<ToolLatencyStage, number>();
  const wall: ToolLatencyInterval[] = [];
  let previousAt = boundaries[0]?.at ?? 0;
  for (const { at, stage, delta } of boundaries) {
    if (at > previousAt) {
      const current = sessionStageOrder.find((candidate) => (active.get(candidate) ?? 0) > 0);
      if (current) {
        const tail = wall.at(-1);
        if (tail && tail.stage === current && tail.end === previousAt) {
          tail.end = at;
        } else {
          wall.push({ stage: current, start: previousAt, end: at });
        }
      }
      previousAt = at;
    }
    active.set(stage, (active.get(stage) ?? 0) + delta);
  }
  return wall;
}

/** Aggregate whole-session latency: the number an operator reads first. */
export function summarizeToolLatencySession(
  ledgers: readonly ToolLatencyTurnLedger[],
): ToolLatencySessionSummary {
  const interTool: number[] = [];
  const execution: number[] = [];
  for (const ledger of ledgers) {
    const spans = ledger.toolExecutions;
    for (const span of spans) execution.push(span.end - span.start);
    let activeUntil: number | undefined;
    for (const span of spans) {
      if (activeUntil !== undefined && span.start >= activeUntil) interTool.push(span.start - activeUntil);
      activeUntil = Math.max(activeUntil ?? span.end, span.end);
    }
  }
  const wall = sessionWallIntervals(ledgers.flatMap((ledger) => ledger.intervals));
  const elapsedMs = wall.reduce((total, span) => total + span.end - span.start, 0);
  const stageTotals = toolLatencyStageTotals(wall, elapsedMs);
  const toolExecutionMs = stageTotals.find((total) => total.stage === "tool_execution")?.ms ?? 0;
  const unattributedMs = stageTotals.find((total) => total.stage === "unattributed")?.ms ?? 0;
  return {
    turns: ledgers.length,
    elapsedMs,
    toolExecutionMs,
    cumulativeToolExecutionMs: execution.reduce((total, duration) => total + duration, 0),
    unattributedMs,
    coverage: elapsedMs === 0 ? 0 : (elapsedMs - unattributedMs) / elapsedMs,
    interToolMs: latencyQuantiles(interTool),
    toolExecution: latencyQuantiles(execution),
    stageTotals,
    violations: ledgers.flatMap((ledger) => ledger.violations),
  };
}
