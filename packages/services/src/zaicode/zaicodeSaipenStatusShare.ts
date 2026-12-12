import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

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
  private readonly stamp: (projectPath: string) => string;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: SaipenStatusShareOptions = {}) {
    this.stamp = options.stamp ?? saipenStatusStamp;
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? SAIPEN_STATUS_SHARE_TTL_MS;
  }

  /** `saipen status --json` for one project: the shared answer when it is still current, else one new run. */
  status(runner: SaipenStatusRunner, launcher: string, projectPath: string): Promise<string> {
    const key = `${pathKey(launcher)}\u0000${pathKey(projectPath)}`;
    const stamp = this.stamp(projectPath);
    const now = this.now();
    const entry: Entry = this.entries.get(key) ?? {};
    // 命令可能比缓存有效期更长。运行中只按代次合并，文件变化则等前一次结束再读取最新代次。
    if (entry.running) {
      if (entry.running.stamp === stamp) return entry.running.output;
      const refresh = () => {
        entry.trailing = undefined;
        return this.status(runner, launcher, projectPath);
      };
      return (entry.trailing ??= entry.running.output.then(refresh, refresh));
    }
    if (entry.failure && now < entry.failure.until) return Promise.reject(entry.failure.error);
    const cached = entry.success;
    if (cached && cached.stamp === stamp && now >= cached.at && now - cached.at < this.ttlMs) {
      return Promise.resolve(cached.output);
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
      try {
        const output = await runner(
          launcher,
          ["status", "--json", "--project-root", projectPath],
          projectPath,
        );
        entry.failure = undefined;
        if (this.stamp(projectPath) !== stamp) {
          gate.reject(new Error("stale SAIPEN status: project changed during read"));
          return;
        }
        entry.success = { stamp, at: this.now(), output };
        gate.resolve(output);
      } catch (error) {
        // 第一次失败允许立即恢复。后续仅在请求到达时重试，不保留后台定时器。
        const count = (entry.failure?.count ?? 0) + 1;
        const delay = count === 1 ? 0 : Math.min(8000, 500 * 2 ** (count - 2));
        entry.failure = { count, until: this.now() + delay * (1 + Math.random() / 4), error };
        gate.reject(error);
      } finally {
        entry.running = undefined;
      }
    };
    void run();
    return gate.promise;
  }
}

const shared = new SaipenStatusShare();

/**
 * The production path: callers that use the default launcher runner share one
 * answer. A caller that injected its own runner (tests, a remote host) is run
 * as before, unshared.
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
  return shared.status(runner, launcher, projectPath);
}
