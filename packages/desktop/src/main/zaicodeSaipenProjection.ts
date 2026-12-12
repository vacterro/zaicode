import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeZaicodeSaipenStatus, type ZaicodeSaipenProjection } from "@zcode/shared";

const WINDOWS_PYHIDE_DIR = join(tmpdir(), "zcode-win-pyhide-v1");
const WINDOWS_PYHIDE_SOURCE = `# zcode-win-pyhide-v1
import os

if os.name == "nt" and os.environ.get("ZCODE_WINDOWS_HIDE_SUBPROCESS") == "1":
    try:
        import subprocess as _sp

        _orig_init = _sp.Popen.__init__
        if not getattr(_orig_init, "_zcode_win_hide", False):
            _CNW = getattr(_sp, "CREATE_NO_WINDOW", 0x08000000)
            _MASK = (
                _CNW
                | getattr(_sp, "CREATE_NEW_CONSOLE", 0x00000010)
                | getattr(_sp, "DETACHED_PROCESS", 0x00000008)
            )

            def _zcode_quiet_popen_init(self, *args, **kwargs):
                flags = int(kwargs.get("creationflags", 0) or 0)
                if (flags & _MASK) == 0:
                    kwargs["creationflags"] = flags | _CNW
                return _orig_init(self, *args, **kwargs)

            _zcode_quiet_popen_init._zcode_win_hide = True
            _sp.Popen.__init__ = _zcode_quiet_popen_init
    except Exception:
        pass
`;

function buildHiddenWindowsEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return base;
  const env: NodeJS.ProcessEnv = { ...base, ZCODE_WINDOWS_HIDE_SUBPROCESS: "1" };
  try {
    mkdirSync(WINDOWS_PYHIDE_DIR, { recursive: true });
    const file = join(WINDOWS_PYHIDE_DIR, "sitecustomize.py");
    let existing = "";
    try {
      existing = readFileSync(file, "utf8");
    } catch {
      existing = "";
    }
    if (existing !== WINDOWS_PYHIDE_SOURCE) {
      writeFileSync(file, WINDOWS_PYHIDE_SOURCE, "utf8");
    }
    const currentKey = Object.keys(env).find((key) => key.toLowerCase() === "pythonpath");
    const current = (currentKey ? env[currentKey] : undefined) ?? "";
    if (currentKey && currentKey !== "PYTHONPATH") delete env[currentKey];
    const entries = current
      .split(";")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (!entries.some((entry) => entry.toLowerCase() === WINDOWS_PYHIDE_DIR.toLowerCase())) {
      entries.unshift(WINDOWS_PYHIDE_DIR);
    }
    env.PYTHONPATH = entries.join(";");
  } catch {
    // Best-effort popup suppression; status probe still runs if temp dir is unavailable.
  }
  return env;
}

/**
 * SAIPEN's own projection for ZAICODE's read model (T-41): `saipen status
 * --json` through the SAIPEN launcher (the protocol's DIRECT_LAUNCHER
 * transport, never a hand-built interpreter path). The answer is cached per
 * project until STATE, BOARD or LOG change, so polling ZAICODE surfaces do not
 * re-run SAIPEN; a failed read only for a few seconds. One run per project at
 * a time.
 */

/**
 * SRC-610:R006: a cold `saipen status --json` took 33.25 s on a project with a
 * 1.66 MB LOG. The old 30 s limit killed exactly the run it had paid ~6
 * CPU-seconds for, cached the failure and spawned it again five seconds later.
 */
export const ZAICODE_SAIPEN_RUN_TIMEOUT_MS = 90_000;
const RUN_TIMEOUT_MS = ZAICODE_SAIPEN_RUN_TIMEOUT_MS;
/**
 * SRC-610:R006: every checkpoint by any agent changes STATE / BOARD / LOG, and
 * each change used to spawn a fresh ~6 CPU-second run (measured: two runs per
 * 90 s for one active project). After a good answer a project is re-projected
 * at most this often: requests inside the window share ONE trailing run that
 * reads the files as they are when it starts, so the last change is never
 * lost. A failed answer keeps its short retry (FAILURE_RETRY_MS).
 */
export const ZAICODE_SAIPEN_MIN_REPROJECT_MS = 30_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
/**
 * A failed read (launcher missing or busy, timeout, no JSON) is asked again
 * after this even when the files did not change: caching the failure until
 * the next checkpoint left ZAICODE on "projection unavailable" long after
 * SAIPEN answered again (T-43 fault matrix, stale-snapshot).
 */
const FAILURE_RETRY_MS = 5000;
/**
 * An answer that says "an operation is pending" is asked again after this even
 * with the same files: a status read that lands while another SAIPEN command
 * still holds its journal sees `recovery_pending`, and when that command ends
 * STATE / BOARD / LOG may not change again -- the project stayed on RECOVERY
 * forever (SRC-049, a project with no chats left).
 */
const PENDING_RETRY_MS = 10_000;

interface CacheEntry {
  key: string;
  projection: ZaicodeSaipenProjection | null;
  at: number;
}

async function fileKey(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/** The operation journals SAIPEN keeps while a command runs (`.saipen/recovery/ops`); empty when settled. */
async function journalKey(memory: string): Promise<string> {
  try {
    return (await readdir(join(memory, "recovery", "ops"))).sort().join(",");
  } catch {
    return "";
  }
}

/** Whether a cached answer can be reused for these files. */
export function zaicodeSaipenCacheFresh(
  cached: { key: string; projection: ZaicodeSaipenProjection | null; at: number } | undefined,
  key: string,
  now: number,
): boolean {
  if (!cached || cached.key !== key) return false;
  if (cached.projection === null) return now - cached.at < FAILURE_RETRY_MS;
  if (cached.projection.recoveryPending) return now - cached.at < PENDING_RETRY_MS;
  return true;
}

/** SAIPEN_HOME from the ZAICODE launcher, else the home STATE.md names. */
export async function resolveZaicodeSaipenHome(projectPath: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (env.SAIPEN_HOME?.trim()) return env.SAIPEN_HOME.trim();
  try {
    const state = await readFile(join(projectPath, ".saipen", "STATE.md"), "utf8");
    const match = /^saipen_home:\s*"?([^"\r\n]+)"?\s*$/m.exec(state);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function runStatus(launcher: string, projectPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // cmd.exe runs the .cmd launcher; paths are quoted whole. A path that could escape the quotes is refused.
    if (/["%\r\n]/.test(launcher) || /["%\r\n]/.test(projectPath)) {
      reject(new Error("path contains characters that cannot be passed to the SAIPEN launcher safely"));
      return;
    }
    const command = `""${launcher}" status --json --project-root "${projectPath}""`;
    const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command], {
      cwd: projectPath,
      env: buildHiddenWindowsEnv(process.env),
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const timer = setTimeout(() => {
      if (process.platform === "win32" && child.pid) {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once("error", () => child.kill());
      } else {
        child.kill();
      }
      reject(new Error(`saipen status did not answer in ${RUN_TIMEOUT_MS / 1000}s`));
    }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT_BYTES) output += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(output);
    });
  });
}

/** The first JSON object in the launcher output (it may print a banner before it). */
export function extractZaicodeSaipenJson(output: string): unknown {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(output.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** What the scheduler needs from the world: file stamps, one SAIPEN run, a clock. */
export interface ZaicodeSaipenProjectionRunner {
  /** The cache key of the project's SAIPEN files; starts with `missing` when there is no STATE. */
  key(projectPath: string): Promise<string>;
  run(projectPath: string): Promise<ZaicodeSaipenProjection | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface ProjectSlot {
  cache?: CacheEntry;
  /** When the last run that produced a projection started; the window is counted from it. */
  lastGoodStartAt: number;
  running?: { key: string; promise: Promise<ZaicodeSaipenProjection | null> };
  /** A run that is scheduled but has not started: every request until it starts joins it. */
  pending?: Promise<ZaicodeSaipenProjection | null>;
  /** Identity of the scheduled run `pending` belongs to. */
  pendingTicket?: object;
}

/** One cache, one in-flight run and one trailing run per project (SRC-610:R006). */
export class ZaicodeSaipenProjectionScheduler {
  private readonly slots = new Map<string, ProjectSlot>();

  constructor(
    private readonly runner: ZaicodeSaipenProjectionRunner,
    private readonly minIntervalMs: number = ZAICODE_SAIPEN_MIN_REPROJECT_MS,
  ) {}

  async get(projectPath: string): Promise<ZaicodeSaipenProjection | null> {
    const key = await this.runner.key(projectPath);
    if (key.startsWith("missing")) return null;
    const slot = this.slot(projectPath);
    if (slot.cache && zaicodeSaipenCacheFresh(slot.cache, key, this.runner.now())) return slot.cache.projection;
    if (slot.pending) return slot.pending;
    if (slot.running && slot.running.key === key) return slot.running.promise;
    return this.schedule(projectPath, slot);
  }

  private slot(projectPath: string): ProjectSlot {
    let slot = this.slots.get(projectPath);
    if (!slot) {
      slot = { lastGoodStartAt: Number.NEGATIVE_INFINITY };
      this.slots.set(projectPath, slot);
    }
    return slot;
  }

  private schedule(projectPath: string, slot: ProjectSlot): Promise<ZaicodeSaipenProjection | null> {
    const ticket: object = {};
    slot.pendingTicket = ticket;
    slot.pending = this.runTrailing(projectPath, slot, ticket);
    return slot.pending;
  }

  /** Clears the pending slot when THIS scheduled run starts (or fails), never a newer one. */
  private release(slot: ProjectSlot, ticket: object): void {
    if (slot.pendingTicket !== ticket) return;
    slot.pendingTicket = undefined;
    slot.pending = undefined;
  }

  private async runTrailing(
    projectPath: string,
    slot: ProjectSlot,
    ticket: object,
  ): Promise<ZaicodeSaipenProjection | null> {
    // Yield once: `schedule` stores this promise as `slot.pending` before the
    // body can release it, even when there is nothing to wait for.
    await Promise.resolve();
    try {
      // A run for older files is still going: the next one starts after it.
      if (slot.running) await slot.running.promise;
      const wait = slot.lastGoodStartAt + this.minIntervalMs - this.runner.now();
      if (wait > 0) await this.runner.sleep(wait);
      this.release(slot, ticket);
      // The files as they are NOW: everything that changed during the wait is in this run.
      const key = await this.runner.key(projectPath);
      if (key.startsWith("missing")) return null;
      if (slot.cache && zaicodeSaipenCacheFresh(slot.cache, key, this.runner.now())) return slot.cache.projection;
      const startedAt = this.runner.now();
      const running = { key, promise: this.runner.run(projectPath).catch(() => null) };
      slot.running = running;
      const projection = await running.promise;
      if (slot.running === running) slot.running = undefined;
      slot.cache = { key, projection, at: this.runner.now() };
      if (projection !== null) slot.lastGoodStartAt = startedAt;
      return projection;
    } catch {
      // A stat that threw is no projection, never an unhandled rejection.
      this.release(slot, ticket);
      return null;
    }
  }
}

async function projectionKey(projectPath: string): Promise<string> {
  const memory = join(projectPath, ".saipen");
  const parts = await Promise.all([
    ...["STATE.md", "BOARD.md", "LOG.md"].map((name) => fileKey(join(memory, name))),
    journalKey(memory),
  ]);
  return parts.join("|");
}

async function runProjection(projectPath: string): Promise<ZaicodeSaipenProjection | null> {
  const home = await resolveZaicodeSaipenHome(projectPath);
  if (!home) return null;
  const output = await runStatus(join(home, "bin", "saipen.cmd"), projectPath);
  return normalizeZaicodeSaipenStatus(extractZaicodeSaipenJson(output), Date.now());
}

const scheduler = new ZaicodeSaipenProjectionScheduler({
  key: projectionKey,
  run: runProjection,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

export function getZaicodeSaipenProjection(projectPath: string): Promise<ZaicodeSaipenProjection | null> {
  return scheduler.get(projectPath);
}
