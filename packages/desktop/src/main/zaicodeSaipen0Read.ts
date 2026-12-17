import { execFile } from "node:child_process";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readSaipenV1, resolveSaipen0Executable, resolveSaipenUserHome } from "@zcode/services/zaicode/saipenV1";
import { locateSaipenStore } from "@zcode/shared/node";
import {
  checkSaipenStyleValue,
  setSaipenStyleKeyInText,
  type ZaicodeSaipen0Read,
  type ZaicodeSaipenGoalChange,
  type ZaicodeSaipenStyleChange,
} from "@zcode/shared";

/**
 * The host half of ZAICODE's SAIPEN view: `saipen json` (schema `saipen.v1`)
 * for one project, read by the 0.x binary and nothing else. Every surface
 * (composer strip, side pane, sidebar) asks through here.
 *
 * Asking is cheap: the answer is cached until a file of the project's store,
 * its inbox or the user's `style.md` changes (a few dozen `stat` calls), so
 * the renderer can poll every few seconds without spawning SAIPEN each time.
 * A folder with no 0.x store here or above is a plain project and never runs
 * the binary.
 */

/** A failed read is asked again after this even when no file changed (the binary may be back). */
export const ZAICODE_SAIPEN0_FAILURE_RETRY_MS = 5000;

/** Store entries that never change what `saipen json` prints. */
const IGNORED_STORE_ENTRIES = new Set([".lock", ".stop-guard", "cache", "import", "legacy-8x", "checks.log", "last-check.log"]);

function stampOf(path: string): string {
  try {
    const info = statSync(path);
    return `${info.size}:${info.mtimeMs}`;
  } catch {
    return "-";
  }
}

function listStamp(dir: string): string {
  try {
    return readdirSync(dir)
      .sort()
      .map((name) => `${name}=${stampOf(join(dir, name))}`)
      .join(",");
  } catch {
    return "-";
  }
}

/**
 * What `saipen json` depends on, as a string that changes when any of it
 * changes; `plain` when no 0.x store governs the folder.
 */
export function zaicodeSaipen0Stamp(projectPath: string, env: NodeJS.ProcessEnv = process.env): string {
  const location = locateSaipenStore(projectPath, { env });
  if (!location) return "plain";
  if (!location.store) return `damaged:${location.reason ?? ""}`;
  const parts: string[] = [location.store];
  let entries: string[] = [];
  try {
    entries = readdirSync(location.store).sort();
  } catch {
    return `unreadable:${location.store}`;
  }
  for (const name of entries) {
    if (IGNORED_STORE_ENTRIES.has(name)) continue;
    const path = join(location.store, name);
    parts.push(`${name}=${stampOf(path)}`);
    if (name === "tasks" || name === "memory") parts.push(`${name}/${listStamp(path)}`);
  }
  parts.push(`ingest/${listStamp(join(location.root, "audit", "ingest"))}`);
  parts.push(`style=${stampOf(join(resolveSaipenUserHome({ env }), "style.md"))}`);
  return parts.join("|");
}

interface CacheEntry {
  stamp: string;
  read: ZaicodeSaipen0Read;
}

export interface ZaicodeSaipen0ReaderDeps {
  stamp(projectPath: string): string;
  read(projectPath: string): Promise<ZaicodeSaipen0Read>;
  now(): number;
}

async function readOnce(projectPath: string): Promise<ZaicodeSaipen0Read> {
  const result = await readSaipenV1(projectPath);
  const readAt = Date.now();
  if (result.snapshot?.present) return { snapshot: result.snapshot, reason: null, readAt };
  // A store is here (the stamp said so) but SAIPEN did not answer with it: say why.
  return { snapshot: null, reason: result.reason ?? "SAIPEN did not report the store this folder has", readAt };
}

/** One cache and one in-flight read per project. */
export class ZaicodeSaipen0Reader {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<ZaicodeSaipen0Read>>();

  constructor(private readonly deps: ZaicodeSaipen0ReaderDeps) {}

  async get(projectPath: string): Promise<ZaicodeSaipen0Read> {
    const key = resolve(projectPath);
    const stamp = this.deps.stamp(key);
    if (stamp === "plain") return { snapshot: null, reason: null, readAt: this.deps.now() };
    const cached = this.cache.get(key);
    if (cached && cached.stamp === stamp) {
      const failed = cached.read.snapshot === null;
      if (!failed || this.deps.now() - cached.read.readAt < ZAICODE_SAIPEN0_FAILURE_RETRY_MS) return cached.read;
    }
    const running = this.inflight.get(key);
    if (running) return running;
    const promise = this.deps
      .read(key)
      .catch((error: unknown): ZaicodeSaipen0Read => ({
        snapshot: null,
        reason: error instanceof Error ? error.message : String(error),
        readAt: this.deps.now(),
      }))
      .then((read) => {
        this.cache.set(key, { stamp, read });
        return read;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  forget(projectPath: string): void {
    this.cache.delete(resolve(projectPath));
  }
}

export const zaicodeSaipen0Reader = new ZaicodeSaipen0Reader({
  stamp: (projectPath) => zaicodeSaipen0Stamp(projectPath),
  read: readOnce,
  now: () => Date.now(),
});

export function getZaicodeSaipen0(projectPath: string): Promise<ZaicodeSaipen0Read> {
  return zaicodeSaipen0Reader.get(projectPath);
}

/** The `style.md` a change writes: the user's (`<SAIPEN home>/style.md`) or the project store's. */
export function zaicodeSaipenStyleFile(
  change: Pick<ZaicodeSaipenStyleChange, "projectPath" | "scope">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (change.scope === "user") return join(resolveSaipenUserHome({ env }), "style.md");
  const location = locateSaipenStore(change.projectPath, { env });
  if (!location?.store) throw new Error("this project has no SAIPEN 0.x store for a project style.md");
  return join(location.store, "style.md");
}

/**
 * Set or remove ONE key of one `style.md` and keep the rest of the file. The
 * value is checked against what SAIPEN accepts first, so the file never
 * carries a value SAIPEN would ignore with a warning. Takes effect in the
 * next brief; answers the fresh read.
 */
export async function setZaicodeSaipenStyle(change: ZaicodeSaipenStyleChange): Promise<ZaicodeSaipen0Read> {
  if (change.value !== null) {
    const problem = checkSaipenStyleValue(change.key, change.value);
    if (problem) throw new Error(problem);
  }
  const file = zaicodeSaipenStyleFile(change);
  let before = "";
  try {
    before = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const after = setSaipenStyleKeyInText(before, change.key, change.value);
  if (after !== before) {
    const temp = `${file}.zaicode-${process.pid}.tmp`;
    writeFileSync(temp, after, "utf8");
    renameSync(temp, file);
  }
  zaicodeSaipen0Reader.forget(change.projectPath);
  return getZaicodeSaipen0(change.projectPath);
}

const OPERATOR_CLOSED_GOAL = "closed by the operator in ZAICODE";

/** The `saipen` call behind one goal change; `--goal` makes SAIPEN refuse a goal that was replaced. */
export function zaicodeSaipenGoalArgs(change: Pick<ZaicodeSaipenGoalChange, "goalId" | "action">): string[] {
  if (!/^g[\w-]+$/.test(change.goalId)) throw new Error(`not a SAIPEN goal id: ${change.goalId}`);
  const goal = ["--goal", change.goalId];
  if (change.action === "unblock") return ["goal", "resume", ...goal];
  // Both: SAIPEN uses the override (and records it as one) only when its own checks do not prove the goal.
  return ["goal", "done", ...goal, "--evidence", OPERATOR_CLOSED_GOAL, "--override", OPERATOR_CLOSED_GOAL];
}

function runSaipenGoalCommand(exe: string, args: string[], cwd: string): Promise<void> {
  // The click is the operator's, not an agent session's: never let SAIPEN tie it to one.
  const { CLAUDE_CODE_SESSION_ID: _session, ...env } = process.env;
  return new Promise((resolvePromise, reject) => {
    execFile(exe, args, { cwd, env, timeout: 60_000, windowsHide: true }, (error, stdout, stderr) => {
      // A refusal is explained on stdout (exit 3), an error on stderr.
      if (error) reject(new Error(stdout.trim() || stderr.trim() || error.message));
      else resolvePromise();
    });
  });
}

export interface ZaicodeSaipenGoalDeps {
  exe: () => string | null;
  run: (exe: string, args: string[], cwd: string) => Promise<void>;
  read: (projectPath: string) => Promise<ZaicodeSaipen0Read>;
}

/**
 * Unblock or close the project's goal through the `saipen` CLI, only while it
 * is still the blocked goal the operator saw: a goal that was paused or
 * replaced meanwhile keeps its state. Answers the fresh read.
 */
export async function changeZaicodeSaipenGoal(
  change: ZaicodeSaipenGoalChange,
  deps: ZaicodeSaipenGoalDeps = {
    exe: () => resolveSaipen0Executable(),
    run: runSaipenGoalCommand,
    read: getZaicodeSaipen0,
  },
): Promise<ZaicodeSaipen0Read> {
  const args = zaicodeSaipenGoalArgs(change);
  const before = await deps.read(change.projectPath);
  const goal = before.snapshot?.goal;
  if (goal?.id !== change.goalId || goal.status !== "blocked") {
    throw new Error(before.reason ?? `goal ${change.goalId} is no longer blocked`);
  }
  const exe = deps.exe();
  if (!exe) throw new Error("saipen 0.0.1 binary not found");
  await deps.run(exe, args, change.projectPath);
  zaicodeSaipen0Reader.forget(change.projectPath);
  return deps.read(change.projectPath);
}
