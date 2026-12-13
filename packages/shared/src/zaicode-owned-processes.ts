/**
 * T-818: which processes ZAICODE started itself.
 *
 * A process tree that outlives the app has to be stopped, and an image name
 * proves nothing: the operator runs Python, Node and PowerShell of his own. So
 * Main, every Host and every agent keep one small file naming the processes
 * they started. It is written from Node's own `child_process` channel, which
 * sees every spawn, the ones inside libraries (MCP servers) included.
 *
 * The file is evidence, not permission. The sweep still compares it with the
 * live process table: same PID, the owner's PID as parent, born while that
 * spawn ran. A PID that Windows gave to somebody else fails all three.
 *
 * It is a journal: the first line is the whole ledger, every later one says
 * what changed. One append to the open file takes 4 microseconds (a rewrite
 * with a rename takes 440, and 50 ms at worst), so it happens in the same tick
 * and a crash loses nothing. A root that ended keeps its line: what it started
 * may still run.
 */
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

export const ZAICODE_OWNED_PROCESS_DIR_ENV = "ZAICODE_OWNED_PROCESS_DIR";
/** While a root lives: how far behind `aliveAt` may be. What the root starts after it cannot be proven. */
const ALIVE_EVERY_MS = 5_000;
/** Some 10 000 starts. Then the file is written anew, with the newest ended roots only. */
const JOURNAL_MAX_BYTES = 1024 * 1024;
const JOURNAL_KEEPS_ENDED = 2_000;

export interface ZaicodeOwnedRoot {
  pid: number;
  /** Image as it was started, for the log line. */
  file: string;
  /** The process was born between these two moments. */
  startedFrom: number;
  startedTo: number;
  /**
   * When its owner was told that it ended. Node holds the process open until
   * then, and Windows gives out no PID that is held open: up to this moment
   * every child of this PID was its own.
   */
  exitedAt?: number;
}

export interface ZaicodeOwnedProcessLedger {
  owner: { pid: number; role: string; /** The owner was already running then. */ seenAt: number };
  /** At this moment every root below without an `exitedAt` still held its PID. */
  aliveAt: number;
  roots: ZaicodeOwnedRoot[];
}

/** A line after the first: a root, the end of one, or just the time. */
type JournalLine = { start: ZaicodeOwnedRoot } | { end: { pid: number; startedFrom: number; at: number } } | { alive: number };

const keepers = new WeakSet<ChildProcess>();

/**
 * For what the operator opens through ZAICODE and expects to keep: a terminal,
 * an editor. Call it in the same tick as the spawn, and spawn it `detached`:
 * Windows ends every other child together with ZAICODE.
 */
export function keepZaicodeProcessAfterQuit<T extends ChildProcess>(child: T): T {
  keepers.add(child);
  return child;
}

/** Starts this process's file. Does nothing when the app named no folder for it. */
export function recordZaicodeOwnedProcesses(
  role: string,
  dir = process.env[ZAICODE_OWNED_PROCESS_DIR_ENV],
): () => void {
  if (process.platform !== "win32" || !dir) return () => undefined;
  const owner = { pid: process.pid, role, seenAt: Date.now() };
  const path = join(dir, `${owner.pid}-${owner.seenAt}.json`);
  const roots = new Map<ChildProcess, ZaicodeOwnedRoot>();
  let file: number | undefined;
  let size = 0;
  let broken = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  /** The whole ledger as the first line of a new file, put in place in one step. */
  const begin = (ledger: ZaicodeOwnedProcessLedger) => {
    const text = `${JSON.stringify(ledger)}\n`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${path}.tmp`, text);
    renameSync(`${path}.tmp`, path);
    file = openSync(path, "a");
    size = Buffer.byteLength(text);
  };
  const add = (line: JournalLine) => {
    if (broken) return;
    try {
      if (file !== undefined && size > JOURNAL_MAX_BYTES) {
        closeSync(file);
        file = undefined;
        begin(shortened(readLedger(path)));
      }
      if (file === undefined) begin({ owner, aliveAt: Date.now(), roots: [] });
      const text = `${JSON.stringify(line)}\n`;
      writeSync(file!, text);
      size += Buffer.byteLength(text);
    } catch {
      // No evidence means no sweep: the process stays, nothing is killed on a guess.
      broken = true;
    }
  };
  const alive = () => {
    if (roots.size > 0) add({ alive: Date.now() });
  };
  const beat = () => {
    if (roots.size > 0 && !timer) {
      timer = setInterval(alive, ALIVE_EVERY_MS);
      timer.unref?.();
    } else if (roots.size === 0) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const onSpawn = (message: unknown) => {
    const child = (message as { process?: ChildProcess }).process;
    if (!child) return;
    const startedFrom = Date.now();
    child.once("spawn", () => {
      if (!child.pid || keepers.has(child)) return;
      const root = { pid: child.pid, file: child.spawnfile, startedFrom, startedTo: Date.now() };
      roots.set(child, root);
      add({ start: root });
      beat();
    });
    child.once("exit", () => {
      const root = roots.get(child);
      if (!root) return;
      roots.delete(child);
      add({ end: { pid: root.pid, startedFrom: root.startedFrom, at: Date.now() } });
      beat();
    });
  };
  subscribe("child_process", onSpawn);
  process.once("exit", alive);
  return () => {
    unsubscribe("child_process", onSpawn);
    process.off("exit", alive);
    clearInterval(timer);
    alive();
    if (file !== undefined) closeSync(file);
    file = undefined;
    broken = true;
  };
}

function shortened(ledger: ZaicodeOwnedProcessLedger): ZaicodeOwnedProcessLedger {
  const ended = ledger.roots.filter((root) => root.exitedAt !== undefined);
  const dropped = new Set(ended.slice(0, Math.max(0, ended.length - JOURNAL_KEEPS_ENDED)));
  return { ...ledger, roots: ledger.roots.filter((root) => !dropped.has(root)) };
}

/** Reads up to the first line that makes no sense: what stands before it was written whole. */
function readLedger(path: string): ZaicodeOwnedProcessLedger {
  const [first, ...lines] = readFileSync(path, "utf8").split("\n");
  const ledger = JSON.parse(first ?? "") as ZaicodeOwnedProcessLedger;
  if (!isLedger(ledger)) throw new Error("not an owned-process ledger");
  const living = new Map(ledger.roots.filter((root) => !root.exitedAt).map((root) => [keyOf(root), root]));
  for (const text of lines) {
    let line: JournalLine;
    try {
      line = JSON.parse(text) as JournalLine;
    } catch {
      break;
    }
    if ("start" in line && isRoot(line.start)) {
      ledger.roots.push(line.start);
      living.set(keyOf(line.start), line.start);
      ledger.aliveAt = line.start.startedTo;
    } else if ("end" in line && numbers(line.end?.pid, line.end?.startedFrom, line.end?.at)) {
      const root = living.get(keyOf(line.end));
      if (root) root.exitedAt = line.end.at;
      living.delete(keyOf(line.end));
      ledger.aliveAt = line.end.at;
    } else if ("alive" in line && numbers(line.alive)) ledger.aliveAt = line.alive;
    else break;
  }
  return ledger;
}

const keyOf = (root: { pid: number; startedFrom: number }) => `${root.pid}-${root.startedFrom}`;

/** Every readable file with its path; a torn or foreign one is left out. */
export function readZaicodeOwnedProcessLedgers(
  dir: string,
): { path: string; ledger: ZaicodeOwnedProcessLedger }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^\d+-\d+\.json$/.test(name))
    .flatMap((name) => {
      const path = join(dir, name);
      try {
        return [{ path, ledger: readLedger(path) }];
      } catch {
        return [];
      }
    });
}

const numbers = (...all: unknown[]) => all.every((item) => Number.isSafeInteger(item));

const isRoot = (root: ZaicodeOwnedRoot | undefined): boolean =>
  numbers(root?.pid, root?.startedFrom, root?.startedTo) && (root?.exitedAt === undefined || numbers(root.exitedAt));

function isLedger(value: ZaicodeOwnedProcessLedger | null): boolean {
  return (
    numbers(value?.owner?.pid, value?.owner?.seenAt, value?.aliveAt) &&
    typeof value?.owner.role === "string" &&
    Array.isArray(value.roots) &&
    value.roots.every(isRoot)
  );
}
