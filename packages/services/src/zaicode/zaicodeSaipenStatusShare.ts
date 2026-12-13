import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { CrossProcessStatusStore } from "./zaicodeSaipenCrossProcessCache.js";

export {
  CrossProcessStatusStore,
  SAIPEN_STATUS_CACHE_DIR_ENV,
  SAIPEN_STATUS_FLIGHT_STALE_MS,
  type CrossProcessStatusKind,
  type CrossProcessStatusRecord,
  type CrossProcessStoreOptions,
} from "./zaicodeSaipenCrossProcessCache.js";

/**
 * SRC-610:R007 (performance audit H2): the audit-loop ownership check and the
 * autopilot grant each spawned their own `saipen status --json` -- measured at
 * 5.8-6.2 CPU-seconds and 12-33 s wall on a project with a 1.66 MB LOG -- and
 * shared nothing, not even a run already in flight for the same project.
 *
 * The TTL applies only to completed reads. A changed stamp invalidates the
 * answer and queues one fresh read. Callers still verify STATE and authority.
 */

export const SAIPEN_STATUS_SHARE_TTL_MS = 15_000;

export type SaipenStatusRunner = (
  launcher: string,
  args: string[],
  projectPath: string,
) => Promise<string>;

interface Entry {
  running?: { stamp: string; output: Promise<string> };
  trailing?: Promise<string>;
  success?: { stamp: string; at: number; output: string };
  failure?: { count: number; until: number; error: unknown };
}

function pathKey(path: string): string {
  if (process.platform !== "win32") return path;
  // Windows 允许目录区分大小写。由文件系统确认实际拼写，无法确认时不合并。
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export interface SaipenStatusShareOptions {
  /** The project's SAIPEN file stamp; a different stamp is a different answer. */
  stamp?: (projectPath: string) => string;
  now?: () => number;
  ttlMs?: number;
  /** Optional cross-process projection store; authority mode publishes one-way and never reads cached projections. */
  crossProcess?: CrossProcessStatusStore | false;
  /** Authority admission never reads cached projections; projection mode may reuse same-stamp entries and join in-flight reads. */
  mode?: "authority" | "projection";
}

export interface SaipenStatusMetrics {
  launches: number;
  inMemoryHits: number;
  inMemoryJoins: number;
  crossProcessHits: number;
  crossProcessJoins: number;
  staleRejections: number;
  authorityProjectionBypasses: number;
  stampReads: number;
  totalStampMs: number;
  totalLaunchMs: number;
}

function createEmptyMetrics(): SaipenStatusMetrics {
  return {
    launches: 0,
    inMemoryHits: 0,
    inMemoryJoins: 0,
    crossProcessHits: 0,
    crossProcessJoins: 0,
    staleRejections: 0,
    authorityProjectionBypasses: 0,
    stampReads: 0,
    totalStampMs: 0,
    totalLaunchMs: 0,
  };
}

/** size:mtime of STATE, BOARD and LOG plus the open recovery journals, like the desktop projection key. */
export function saipenStatusStamp(projectPath: string): string {
  const memory = join(projectPath, ".saipen");
  const parts = ["STATE.md", "BOARD.md", "LOG.md"].map((name) => {
    try {
      const info = statSync(join(memory, name));
      return `${info.size}:${info.mtimeMs}`;
    } catch {
      return "missing";
    }
  });
  let journal = "";
  try {
    journal = readdirSync(join(memory, "recovery", "ops"))
      .sort()
      .join(",");
  } catch {
    journal = "";
  }
  return [...parts, journal].join("|");
}

export class SaipenStatusShare {
  private readonly entries = new Map<string, Entry>();
  private readonly stampFn: (projectPath: string) => string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly crossProcess: CrossProcessStatusStore | null;
  private readonly mode: "authority" | "projection";
  private readonly metrics: SaipenStatusMetrics = createEmptyMetrics();

  constructor(options: SaipenStatusShareOptions = {}) {
    this.stampFn = options.stamp ?? saipenStatusStamp;
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? SAIPEN_STATUS_SHARE_TTL_MS;
    this.crossProcess = options.crossProcess ? options.crossProcess : null;
    this.mode = options.mode ?? "authority";
  }

  getMetrics(): SaipenStatusMetrics {
    return { ...this.metrics };
  }

  resetMetrics(): void {
    Object.assign(this.metrics, createEmptyMetrics());
  }

  private readStamp(projectPath: string): string {
    const t0 = performance.now();
    const value = this.stampFn(projectPath);
    this.metrics.stampReads += 1;
    this.metrics.totalStampMs += performance.now() - t0;
    return value;
  }

  /** `saipen status --json` for one project: the shared answer when it is still current, else one new run. */
  status(
    runner: SaipenStatusRunner,
    launcher: string,
    projectPath: string,
    options?: { signal?: AbortSignal; pollMs?: number; maxWaitMs?: number },
  ): Promise<string> {
    const key = `${pathKey(launcher)}\u0000${pathKey(projectPath)}`;
    const stamp = this.readStamp(projectPath);
    const now = this.now();
    const entry: Entry = this.entries.get(key) ?? {};
    // 命令可能比缓存有效期更长。运行中只按代次合并，文件变化则等前一次结束再读取最新代次。
    if (entry.running) {
      if (entry.running.stamp === stamp) {
        this.metrics.inMemoryJoins += 1;
        return entry.running.output;
      }
      const refresh = () => {
        entry.trailing = undefined;
        return this.status(runner, launcher, projectPath, options);
      };
      return (entry.trailing ??= entry.running.output.then(refresh, refresh));
    }
    if (entry.failure && now < entry.failure.until) return Promise.reject(entry.failure.error);
    const cached = entry.success;
    if (cached && cached.stamp === stamp && now >= cached.at && now - cached.at < this.ttlMs) {
      this.metrics.inMemoryHits += 1;
      return Promise.resolve(cached.output);
    }
    if (this.crossProcess) {
      if (this.mode === "projection") {
        const hit = this.crossProcess.read(key, stamp, {
          now,
          ttlMs: this.ttlMs,
          allowProjection: true,
        });
        if (hit) {
          this.metrics.crossProcessHits += 1;
          entry.success = { stamp, at: now, output: hit.output };
          this.entries.set(key, entry);
          return Promise.resolve(hit.output);
        }
      } else if (this.crossProcess.hasFreshProjection(key, stamp, now, this.ttlMs)) {
        // Authority admission MUST NEVER be served from a cached projection.
        this.metrics.authorityProjectionBypasses += 1;
      }
    }
    if (this.entries.size >= 128) {
      for (const [id, item] of this.entries) {
        if (!item.running && !item.trailing && (item.failure?.until ?? 0) <= now) {
          this.entries.delete(id);
          if (this.entries.size < 128) break;
        }
      }
    }
    entry.success = undefined;
    this.entries.set(key, entry);
    const gate = Promise.withResolvers<string>();
    entry.running = { stamp, output: gate.promise };
    const run = async () => {
      const flight = this.crossProcess?.acquireFlight(key, stamp, this.now());
      try {
        if (
          this.crossProcess &&
          this.mode === "projection" &&
          flight &&
          !flight.acquired &&
          flight.ownerStamp === stamp
        ) {
          const waited = await this.crossProcess.waitForFlight(key, stamp, {
            now: this.now,
            ttlMs: this.ttlMs,
            pollMs: options?.pollMs,
            maxWaitMs: options?.maxWaitMs,
            signal: options?.signal,
          });
          if (waited.joined) {
            entry.failure = undefined;
            if (this.readStamp(projectPath) !== stamp) {
              this.metrics.staleRejections += 1;
              gate.reject(new Error("stale SAIPEN status: project changed during read"));
              return;
            }
            this.metrics.crossProcessJoins += 1;
            entry.success = { stamp, at: this.now(), output: waited.output };
            gate.resolve(waited.output);
            return;
          }
        }
        const launchStart = performance.now();
        this.metrics.launches += 1;
        const output = await runner(
          launcher,
          ["status", "--json", "--project-root", projectPath],
          projectPath,
        );
        this.metrics.totalLaunchMs += performance.now() - launchStart;
        entry.failure = undefined;
        if (this.readStamp(projectPath) !== stamp) {
          this.metrics.staleRejections += 1;
          gate.reject(new Error("stale SAIPEN status: project changed during read"));
          return;
        }
        const completedAt = this.now();
        entry.success = { stamp, at: completedAt, output };
        this.crossProcess?.write(key, stamp, output, this.mode, completedAt);
        gate.resolve(output);
      } catch (error) {
        // 第一次失败允许立即恢复。后续仅在请求到达时重试，不保留后台定时器。
        const count = (entry.failure?.count ?? 0) + 1;
        const delay = count === 1 ? 0 : Math.min(8000, 500 * 2 ** (count - 2));
        entry.failure = { count, until: this.now() + delay * (1 + Math.random() / 4), error };
        gate.reject(error);
      } finally {
        flight?.release();
        entry.running = undefined;
      }
    };
    void run();
    return gate.promise;
  }
}

const sharedCrossProcessStore = new CrossProcessStatusStore();
const sharedAuthority = new SaipenStatusShare({
  crossProcess: sharedCrossProcessStore,
  mode: "authority",
});
const sharedProjection = new SaipenStatusShare({
  crossProcess: sharedCrossProcessStore,
  mode: "projection",
  ttlMs: 30_000,
});

export function getSaipenStatusShareMetrics(): {
  authority: SaipenStatusMetrics;
  projection: SaipenStatusMetrics;
} {
  return {
    authority: sharedAuthority.getMetrics(),
    projection: sharedProjection.getMetrics(),
  };
}

export function resetSaipenStatusShareMetrics(): void {
  sharedAuthority.resetMetrics();
  sharedProjection.resetMetrics();
}

/**
 * The production authority path (Host grant & ownership checks): callers that use
 * the default launcher runner share Host-local runs and publish verified answers
 * one-way to the cross-process projection store, NEVER reading cached UI projections.
 */
export function runSaipenStatus(
  runner: SaipenStatusRunner,
  defaultRunner: SaipenStatusRunner,
  launcher: string,
  projectPath: string,
): Promise<string> {
  if (runner !== defaultRunner) {
    return runner(launcher, ["status", "--json", "--project-root", projectPath], projectPath);
  }
  return sharedAuthority.status(runner, launcher, projectPath);
}

/**
 * The read-only UI projection path (Desktop Main): reuses same-stamp cross-process
 * answers written by Host or another projection, and joins in-flight runs instead of
 * spawning a duplicate `saipen status --json`.
 */
export function runSharedSaipenProjection(
  runner: SaipenStatusRunner,
  launcher: string,
  projectPath: string,
  options?: { signal?: AbortSignal },
): Promise<string> {
  return sharedProjection.status(runner, launcher, projectPath, options);
}
