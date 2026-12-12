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
 */
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ZAICODE_OWNED_PROCESS_DIR_ENV = "ZAICODE_OWNED_PROCESS_DIR";
/**
 * When the file is written after a change. Most children are gone before the
 * first moment and cost nothing. The later ones only move `aliveAt` on: a
 * child the root starts after it cannot be proven.
 */
const WRITE_DELAYS_MS = [500, 10_000, 60_000] as const;

export interface ZaicodeOwnedRoot {
  pid: number;
  /** Image as it was started, for the log line. */
  file: string;
  /** The process was born between these two moments. */
  startedFrom: number;
  startedTo: number;
}

export interface ZaicodeOwnedProcessLedger {
  owner: { pid: number; role: string; /** The owner was already running then. */ seenAt: number };
  /** Every root below was alive at this moment, so its PID was still its own. */
  aliveAt: number;
  roots: ZaicodeOwnedRoot[];
}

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let planned = 0;
  let written = false;

  const write = () => {
    try {
      if (roots.size > 0) {
        mkdirSync(dir, { recursive: true });
        const ledger: ZaicodeOwnedProcessLedger = { owner, aliveAt: Date.now(), roots: [...roots.values()] };
        writeFileSync(path, JSON.stringify(ledger));
        written = true;
      } else if (written) {
        rmSync(path, { force: true });
        written = false;
      }
    } catch {
      // No evidence means no sweep: the process stays, nothing is killed on a guess.
    }
  };
  const plan = (step: number) => {
    // A first write already on its way stays: constant short spawns must not push it off forever.
    if (timer && planned === 0) return;
    clearTimeout(timer);
    planned = step;
    timer = setTimeout(() => {
      timer = undefined;
      write();
      if (roots.size > 0) plan(Math.min(step + 1, WRITE_DELAYS_MS.length - 1));
    }, WRITE_DELAYS_MS[step]);
    timer.unref?.();
  };
  const changed = () => plan(0);
  const onSpawn = (message: unknown) => {
    const child = (message as { process?: ChildProcess }).process;
    if (!child) return;
    const startedFrom = Date.now();
    child.once("spawn", () => {
      if (!child.pid || keepers.has(child)) return;
      roots.set(child, { pid: child.pid, file: child.spawnfile, startedFrom, startedTo: Date.now() });
      changed();
    });
    child.once("exit", () => {
      if (roots.delete(child)) changed();
    });
  };
  subscribe("child_process", onSpawn);
  // What is still alive now is exactly what the next sweep has to look at.
  process.once("exit", write);
  return () => {
    unsubscribe("child_process", onSpawn);
    process.off("exit", write);
    clearTimeout(timer);
    write();
  };
}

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
        const ledger = JSON.parse(readFileSync(path, "utf8")) as ZaicodeOwnedProcessLedger;
        return isLedger(ledger) ? [{ path, ledger }] : [];
      } catch {
        return [];
      }
    });
}

function isLedger(value: ZaicodeOwnedProcessLedger): boolean {
  const numbers = (...all: unknown[]) => all.every((item) => Number.isSafeInteger(item));
  return (
    numbers(value?.owner?.pid, value.owner.seenAt, value.aliveAt) &&
    typeof value.owner.role === "string" &&
    Array.isArray(value.roots) &&
    value.roots.every((root) => numbers(root?.pid, root.startedFrom, root.startedTo))
  );
}
