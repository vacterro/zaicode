import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * SRC-610:R007 (performance audit H2): the audit-loop ownership check and the
 * autopilot grant each spawned their own `saipen status --json` -- measured at
 * 5.8-6.2 CPU-seconds and 12-33 s wall on a project with a 1.66 MB LOG -- and
 * shared nothing, not even a run already in flight for the same project.
 *
 * One answer per project is shared while the project's SAIPEN files are
 * unchanged and for at most `ttlMs`. Both callers still re-check STATE.md
 * against the answer themselves (a grant that changed mid-read is refused
 * there), so sharing never lets a stale answer through: a moved STATE changes
 * the stamp, and a changed stamp is a new run.
 */

export const SAIPEN_STATUS_SHARE_TTL_MS = 15_000;

export type SaipenStatusRunner = (launcher: string, args: string[], projectPath: string) => Promise<string>;

interface Entry {
  stamp: string;
  at: number;
  output: Promise<string>;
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
    journal = readdirSync(join(memory, "recovery", "ops")).sort().join(",");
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
    const key = `${launcher}\u0000${projectPath}`;
    const stamp = this.stamp(projectPath);
    const now = this.now();
    const cached = this.entries.get(key);
    if (cached && cached.stamp === stamp && now - cached.at < this.ttlMs) return cached.output;
    const output = runner(launcher, ["status", "--json", "--project-root", projectPath], projectPath);
    const entry: Entry = { stamp, at: now, output };
    this.entries.set(key, entry);
    // A failed run is never shared: the next caller asks SAIPEN again.
    output.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return output;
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
