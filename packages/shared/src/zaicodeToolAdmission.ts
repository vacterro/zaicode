import { latencyQuantiles } from "./zaicodeToolLatencyLedger.js";

/**
 * Where one tool call waited, from the offsets its runtime recorded.
 *
 * The runtime stores monotonic milestones next to the call (`toolTiming` in
 * the part metadata). A stage exists only when both of its milestones were
 * recorded; a call cancelled before dispatch keeps the stages it reached and
 * invents none.
 */
export const TOOL_ADMISSION_STAGES = [
  "pending_record",
  "schedule",
  "earlier_batch",
  "source_check",
  "start_record",
  "worker_slot",
  "permission",
  "encode_result",
] as const;
export type ToolAdmissionStage = (typeof TOOL_ADMISSION_STAGES)[number];

export interface ToolAdmissionSpan {
  stage: ToolAdmissionStage;
  ms: number;
}

export interface ToolAdmissionStageSummary {
  stage: ToolAdmissionStage;
  /** Sum over calls. Parallel calls overlap, so this is not wall time. */
  totalMs: number;
  count: number;
  p95: number;
  max: number;
}

/** Why a call that has not started yet is still waiting. */
export type ToolWaitReason =
  | { kind: "source_check" }
  | { kind: "running_tools"; tools: readonly string[] };

const offset = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function toolAdmissionSpans(metadata: Record<string, unknown> | undefined): ToolAdmissionSpan[] {
  const timing = metadata?.toolTiming;
  if (!timing || typeof timing !== "object" || Array.isArray(timing)) return [];
  const at = timing as Record<string, unknown>;
  const edges: readonly [ToolAdmissionStage, unknown, unknown][] = [
    ["pending_record", 0, at.pendingPersisted],
    ["schedule", at.pendingPersisted, at.queued],
    ["earlier_batch", at.queued, at.batchSelected],
    ["source_check", at.batchSelected, at.sourceChecked],
    ["start_record", at.sourceChecked ?? at.batchSelected, at.workerRequested],
    ["worker_slot", at.workerRequested, at.workerAcquired],
    ["permission", 0, at.permissionWaitMs],
    ["encode_result", at.serializationStarted, at.serialized],
  ];
  return edges.flatMap(([stage, from, to]) =>
    offset(from) && offset(to) && to >= from ? [{ stage, ms: to - from }] : []);
}

/** Largest total first, so the first row names the stage to look at. */
export function summarizeToolAdmission(
  calls: readonly (readonly ToolAdmissionSpan[])[],
): ToolAdmissionStageSummary[] {
  const samples = new Map<ToolAdmissionStage, number[]>();
  for (const spans of calls) {
    for (const { stage, ms } of spans) {
      const known = samples.get(stage);
      if (known) known.push(ms);
      else samples.set(stage, [ms]);
    }
  }
  return [...samples]
    .map(([stage, values]) => {
      const { count, p95, max } = latencyQuantiles(values);
      return { stage, totalMs: values.reduce((total, value) => total + value, 0), count, p95, max };
    })
    .sort((left, right) => right.totalMs - left.totalMs ||
      TOOL_ADMISSION_STAGES.indexOf(left.stage) - TOOL_ADMISSION_STAGES.indexOf(right.stage));
}
