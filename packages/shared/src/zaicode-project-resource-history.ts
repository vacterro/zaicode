import type { ZaicodeProjectResourceRow } from "./zaicode-project-resources.js";
import type { ZaicodeProjectRuntimeState } from "./zaicode-runtime-snapshot.js";

const RETENTION_MS = 60 * 60_000;
const MAX_SAMPLES = 361;

interface ResourcePoint {
  at: number;
  cpu: number | null;
  ram: number | null;
  state?: ZaicodeProjectRuntimeState;
}

class ProjectSeries {
  readonly points: ResourcePoint[] = [];
  cursor = 0;
  lastAt = 0;

  append(point: ResourcePoint): void {
    this.points[this.cursor] = point;
    this.cursor = (this.cursor + 1) % MAX_SAMPLES;
    this.lastAt = point.at;
  }

  read(from: number): ResourcePoint[] {
    const points = this.points.length === MAX_SAMPLES
      ? [...this.points.slice(this.cursor), ...this.points.slice(0, this.cursor)]
      : this.points;
    return points.filter((point) => point.at >= from);
  }
}

export class ZaicodeProjectResourceHistory {
  private readonly series = new Map<string, ProjectSeries>();
  private lastAt = 0;

  record(
    at: number,
    projects: readonly ZaicodeProjectResourceRow[],
    activity: ReadonlyMap<string, ZaicodeProjectRuntimeState>,
  ): void {
    if (at <= this.lastAt) return;
    this.lastAt = at;
    for (const [key, history] of this.series) {
      if (at - history.lastAt > RETENTION_MS) this.series.delete(key);
    }
    for (const project of projects) {
      const { workspaceKey, cpuPercent, memoryBytes } = project;
      const series = this.series.get(workspaceKey) ?? new ProjectSeries();
      series.append({ at, cpu: cpuPercent, ram: memoryBytes, state: activity.get(workspaceKey) });
      this.series.set(workspaceKey, series);
    }
  }

  summarize(key: string, windowMs: number, asOf: number) {
    const samples = this.series.get(key)?.read(asOf - Math.min(RETENTION_MS, windowMs)) ?? [];
    const cpu = samples.flatMap((point) => point.cpu === null ? [] : [point.cpu]);
    const ram = samples.flatMap((point) => point.ram === null ? [] : [point.ram]);
    const mean = (values: number[]) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    const peak = (values: number[]) => values.length ? Math.max(...values) : null;
    return {
      samples,
      averageCpu: mean(cpu),
      peakCpu: peak(cpu),
      averageRam: mean(ram),
      peakRam: peak(ram),
      ramGrowth: ram.length > 1 ? ram.at(-1)! - ram[0]! : null,
    };
  }

  idleCpu(key: string, asOf: number, threshold: number, durationMs: number, maxGapMs: number): boolean {
    const samples = this.series.get(key)?.read(asOf - durationMs - maxGapMs) ?? [];
    let start = asOf;
    let previousAt = asOf;
    for (let index = samples.length - 1; index >= 0; index--) {
      const point = samples[index]!;
      if (previousAt - point.at > maxGapMs || (point.state !== "idle" && point.state !== "done") ||
          point.cpu === null || point.cpu < threshold) break;
      start = point.at;
      previousAt = point.at;
    }
    return asOf - start >= durationMs;
  }
}
