import type { ToolLatencyTurnLedger } from "@zcode/shared";

/**
 * Director Economy & Operational Telemetry (Handoff §6).
 *
 * Measures real Director operational metrics without adding heavy I/O or
 * duplicating existing tool-latency ledgers:
 *
 * - timeToFirstUsefulActionMs
 * - directorSchedulingLatencyMs
 * - missionPreparationLatencyMs
 * - toolAdmissionLatencyMs (ingested from `ToolLatencyTurnLedger` when present)
 * - providerStreamingLatencyMs
 * - workerExecutionCalls / workerExecutionCost
 * - protocolPayloadBytes / contextBytesSaved
 * - repeatedIdleIterations
 * - usefulEngineeringActions / usefulEngineeringThroughputPerHour
 *
 * Explicitly preserves honest attribution: external pre-execution waits (such
 * as the BZDECOMP 50.13-minute pre-execution interval) remain separated from
 * SAIPEN CLI/mission-card execution latency.
 */

export interface DirectorLatencySummary {
  count: number;
  lastMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
}

export interface ZaicodeDirectorTelemetrySnapshot {
  autopilotId: string;
  workspaceKey: string;
  startedAtMs: number;
  firstUsefulActionAtMs: number | null;
  timeToFirstUsefulActionMs: number | null;
  directorSchedulingLatency: DirectorLatencySummary;
  missionPreparationLatency: DirectorLatencySummary;
  toolAdmissionLatency: DirectorLatencySummary;
  providerStreamingLatency: DirectorLatencySummary;
  missionCardCalls: number;
  missionCardCacheHits: number;
  protocolPayloadBytes: number;
  contextBytesSaved: number;
  workerExecutionCalls: number;
  workerExecutionCost: number;
  repeatedIdleIterations: number;
  totalIdleIterations: number;
  usefulEngineeringActions: number;
  usefulEngineeringThroughputPerHour: number;
}

interface MetricBucket {
  autopilotId: string;
  workspaceKey: string;
  startedAtMs: number;
  firstUsefulActionAtMs: number | null;
  schedulingMs: number[];
  missionPrepMs: number[];
  toolAdmissionMs: number[];
  providerStreamingMs: number[];
  missionCardCalls: number;
  missionCardCacheHits: number;
  protocolPayloadBytes: number;
  contextBytesSaved: number;
  workerExecutionCalls: number;
  workerExecutionCost: number;
  repeatedIdleIterations: number;
  totalIdleIterations: number;
  usefulEngineeringActions: number;
}

const MAX_SAMPLES = 128;

function pushBounded(samples: number[], value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  samples.push(value);
  if (samples.length > MAX_SAMPLES) samples.shift();
}

function summarize(samples: readonly number[]): DirectorLatencySummary {
  if (samples.length === 0) {
    return { count: 0, lastMs: null, avgMs: null, maxMs: null };
  }
  let sum = 0;
  let max = 0;
  for (const s of samples) {
    sum += s;
    if (s > max) max = s;
  }
  return {
    count: samples.length,
    lastMs: Math.round(samples.at(-1)! * 100) / 100,
    avgMs: Math.round((sum / samples.length) * 100) / 100,
    maxMs: Math.round(max * 100) / 100,
  };
}

export class ZaicodeDirectorTelemetryCollector {
  private readonly buckets = new Map<string, MetricBucket>();

  private key(autopilotId: string, workspaceKey: string): string {
    return `${autopilotId}\u0000${workspaceKey}`;
  }

  private ensure(autopilotId: string, workspaceKey: string, nowMs: number): MetricBucket {
    const k = this.key(autopilotId, workspaceKey);
    let bucket = this.buckets.get(k);
    if (!bucket) {
      bucket = {
        autopilotId,
        workspaceKey,
        startedAtMs: nowMs,
        firstUsefulActionAtMs: null,
        schedulingMs: [],
        missionPrepMs: [],
        toolAdmissionMs: [],
        providerStreamingMs: [],
        missionCardCalls: 0,
        missionCardCacheHits: 0,
        protocolPayloadBytes: 0,
        contextBytesSaved: 0,
        workerExecutionCalls: 0,
        workerExecutionCost: 0,
        repeatedIdleIterations: 0,
        totalIdleIterations: 0,
        usefulEngineeringActions: 0,
      };
      this.buckets.set(k, bucket);
    }
    return bucket;
  }

  recordScheduling(autopilotId: string, workspaceKey: string, durationMs: number, nowMs = Date.now()): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    pushBounded(bucket.schedulingMs, durationMs);
  }

  recordMissionPreparation(
    autopilotId: string,
    workspaceKey: string,
    input: { durationMs: number; payloadBytes: number; bytesSaved: number; cacheHit: boolean },
    nowMs = Date.now(),
  ): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    bucket.missionCardCalls += 1;
    if (input.cacheHit) {
      bucket.missionCardCacheHits += 1;
    } else {
      pushBounded(bucket.missionPrepMs, input.durationMs);
      bucket.protocolPayloadBytes += Math.max(0, input.payloadBytes);
    }
    bucket.contextBytesSaved += Math.max(0, input.bytesSaved);
  }

  recordToolLatencyLedger(
    autopilotId: string,
    workspaceKey: string,
    ledger: Pick<ToolLatencyTurnLedger, "stageTotals">,
    nowMs = Date.now(),
  ): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    for (const total of ledger.stageTotals) {
      if (
        total.stage === "ingress_to_admission" ||
        total.stage === "admission_to_dispatch" ||
        total.stage === "output_to_tool_admission" ||
        total.stage === "tool_batch_wait"
      ) {
        pushBounded(bucket.toolAdmissionMs, total.ms);
      } else if (
        total.stage === "provider_streaming" ||
        total.stage === "provider_request" ||
        total.stage === "dispatch_to_first_output"
      ) {
        pushBounded(bucket.providerStreamingMs, total.ms);
      }
    }
  }

  recordProviderStreaming(autopilotId: string, workspaceKey: string, durationMs: number, nowMs = Date.now()): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    pushBounded(bucket.providerStreamingMs, durationMs);
  }

  recordWorkerExecution(
    autopilotId: string,
    workspaceKey: string,
    calls: number,
    cost = 0,
    nowMs = Date.now(),
  ): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    if (Number.isFinite(calls) && calls > 0) bucket.workerExecutionCalls += calls;
    if (Number.isFinite(cost) && cost > 0) bucket.workerExecutionCost += cost;
  }

  recordUsefulAction(autopilotId: string, workspaceKey: string, nowMs = Date.now()): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    if (bucket.firstUsefulActionAtMs === null) {
      bucket.firstUsefulActionAtMs = nowMs;
    }
    bucket.usefulEngineeringActions += 1;
    bucket.repeatedIdleIterations = 0;
  }

  recordIdleIteration(autopilotId: string, workspaceKey: string, nowMs = Date.now()): void {
    const bucket = this.ensure(autopilotId, workspaceKey, nowMs);
    bucket.repeatedIdleIterations += 1;
    bucket.totalIdleIterations += 1;
  }

  snapshot(autopilotId: string, workspaceKey: string, nowMs = Date.now()): ZaicodeDirectorTelemetrySnapshot | null {
    const bucket = this.buckets.get(this.key(autopilotId, workspaceKey));
    if (!bucket) return null;
    const elapsedHours = Math.max(1 / 3600, (nowMs - bucket.startedAtMs) / 3_600_000);
    return {
      autopilotId: bucket.autopilotId,
      workspaceKey: bucket.workspaceKey,
      startedAtMs: bucket.startedAtMs,
      firstUsefulActionAtMs: bucket.firstUsefulActionAtMs,
      timeToFirstUsefulActionMs:
        bucket.firstUsefulActionAtMs !== null
          ? Math.max(0, bucket.firstUsefulActionAtMs - bucket.startedAtMs)
          : null,
      directorSchedulingLatency: summarize(bucket.schedulingMs),
      missionPreparationLatency: summarize(bucket.missionPrepMs),
      toolAdmissionLatency: summarize(bucket.toolAdmissionMs),
      providerStreamingLatency: summarize(bucket.providerStreamingMs),
      missionCardCalls: bucket.missionCardCalls,
      missionCardCacheHits: bucket.missionCardCacheHits,
      protocolPayloadBytes: bucket.protocolPayloadBytes,
      contextBytesSaved: bucket.contextBytesSaved,
      workerExecutionCalls: bucket.workerExecutionCalls,
      workerExecutionCost: Math.round(bucket.workerExecutionCost * 10_000) / 10_000,
      repeatedIdleIterations: bucket.repeatedIdleIterations,
      totalIdleIterations: bucket.totalIdleIterations,
      usefulEngineeringActions: bucket.usefulEngineeringActions,
      usefulEngineeringThroughputPerHour:
        Math.round((bucket.usefulEngineeringActions / elapsedHours) * 100) / 100,
    };
  }

  listAll(nowMs = Date.now()): ZaicodeDirectorTelemetrySnapshot[] {
    const out: ZaicodeDirectorTelemetrySnapshot[] = [];
    for (const bucket of this.buckets.values()) {
      const snap = this.snapshot(bucket.autopilotId, bucket.workspaceKey, nowMs);
      if (snap) out.push(snap);
    }
    return out;
  }
}
