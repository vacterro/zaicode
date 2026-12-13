// T-818: orphans that carry no signature. Python, cmd, PowerShell, Node, native helpers and MCP servers look like
// anybody's, so they are swept only when the file their dead owner left behind names their tree and the live process
// table agrees (the files: @zcode/shared/zaicode-owned-processes).
//
// Windows ends an owner's direct children together with it: Node keeps them in a job. cmd.exe and Python do no such
// thing for theirs, so what survives is one step further down, the `node` under an `npx` cmd.exe. Its parent PID still
// names the recorded root, and the file says since when and until when that PID was ours.
//
// Whose it is also counts. A process with a window belongs to the operator by now, and so does a program (no script
// host) that outlived the command which opened it: agents are asked to open things. Both stay, with their whole tree.
//
// Not provable, so left alone: a process whose parent was neither an owner nor a recorded root and is gone too, and one
// the root started in the last seconds (ALIVE_EVERY_MS) before its owner was killed.
import { rmSync } from "node:fs";
import {
  readZaicodeOwnedProcessLedgers,
  type ZaicodeOwnedProcessLedger,
} from "@zcode/shared/zaicode-owned-processes";
import type { ZaicodeOrphanShell, ZaicodeProcessRow } from "./zaicodeOrphanShells.js";

/** What runs scripts and servers. Not a list to kill by: it only narrows what the proof already allows. */
const SCRIPT_HOST =
  /^(?:pythonw?|pyw?|node|bun|deno|cmd|powershell|pwsh|bash|sh|uvx?)(?:[\d.]+)?\.exe$/i;

export interface ZaicodeOwnedLedgerStore {
  read(): readonly { path: string; ledger: ZaicodeOwnedProcessLedger }[];
  drop(path: string): void;
  /** Asks Windows itself: a table that came back incomplete must not make a living owner look dead. */
  isRunning(pid: number): boolean;
}

export const zaicodeOwnedLedgerStore = (dir: string): ZaicodeOwnedLedgerStore => ({
  read: () => readZaicodeOwnedProcessLedgers(dir),
  drop: (path) => [path, `${path}.tmp`].forEach((file) => rmSync(file, { force: true })),
  isRunning: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  },
});

/**
 * What to sweep now. A dead owner's file goes once nothing it names is left.
 * `leaving` is the owner that is about to end: its trees are over with it, its file is still open.
 */
export function takeZaicodeOrphanOwnedTrees(
  rows: readonly ZaicodeProcessRow[],
  cutoffMs: number,
  store: ZaicodeOwnedLedgerStore,
  leaving?: number,
): ZaicodeOrphanShell[] {
  return store.read().flatMap(({ path, ledger }) => {
    const leaves = ledger.owner.pid === leaving;
    if (!leaves && !isZaicodeLedgerOwnerGone(rows, ledger)) return [];
    if (
      !leaves &&
      !rows.some((row) => row.pid === ledger.owner.pid) &&
      store.isRunning(ledger.owner.pid)
    )
      return [];
    const left = selectZaicodeOrphanOwnedTrees(rows, [ledger], leaving);
    if (left.length === 0 && !leaves) store.drop(path);
    return left.filter((tree) => tree.createdAtMs <= cutoffMs);
  });
}

/** Clock readings on both sides of a spawn, in milliseconds; Windows rounds them differently. */
const SPAWN_CLOCK_SLACK_MS = 100;
/** Windows stamps a birth with its last clock tick, at most this long ago. A child is never older than its root. */
const TICK_MS = 16;

/** The owner named in a file is gone, or Windows gave its PID to a process born later. */
export function isZaicodeLedgerOwnerGone(
  rows: readonly ZaicodeProcessRow[],
  { owner }: ZaicodeOwnedProcessLedger,
): boolean {
  const holder = rows.find((row) => row.pid === owner.pid);
  return holder === undefined || holder.createdAtMs > owner.seenAt;
}

/** The topmost living process of every tree a dead owner started. A tree that cannot be proven is not listed. */
export function selectZaicodeOrphanOwnedTrees(
  rows: readonly ZaicodeProcessRow[],
  ledgers: readonly ZaicodeOwnedProcessLedger[],
  leaving?: number,
): ZaicodeOrphanShell[] {
  return ledgers
    .filter((ledger) => ledger.owner.pid === leaving || isZaicodeLedgerOwnerGone(rows, ledger))
    .flatMap((ledger) => ledger.roots.flatMap((root) => livingTopOf(rows, ledger, root)))
    .filter(
      (row) => row.createdAtMs > 0 && !treeHolds(rows, row, (one) => one.independent || one.window),
    )
    .map(({ pid, parentPid, createdAtMs, commandLine }) => ({
      pid,
      parentPid,
      createdAtMs,
      commandLine,
    }));
}

function treeHolds(
  rows: readonly ZaicodeProcessRow[],
  top: ZaicodeProcessRow,
  test: (row: ZaicodeProcessRow) => boolean | undefined,
): boolean {
  const tree = new Set([top]);
  // A set takes new members while it is walked, so this reaches every level.
  for (const parent of tree) {
    if (test(parent)) return true;
    for (const row of rows)
      if (row.parentPid === parent.pid && row.createdAtMs >= parent.createdAtMs) tree.add(row);
  }
  return false;
}

/** The root itself while it lives; otherwise the children it had for as long as the PID was provably its own. */
function livingTopOf(
  rows: readonly ZaicodeProcessRow[],
  { owner, aliveAt }: ZaicodeOwnedProcessLedger,
  root: ZaicodeOwnedProcessLedger["roots"][number],
): readonly ZaicodeProcessRow[] {
  const bornAtStart = (row: ZaicodeProcessRow) =>
    row.createdAtMs >= root.startedFrom - SPAWN_CLOCK_SLACK_MS &&
    row.createdAtMs <= root.startedTo + SPAWN_CLOCK_SLACK_MS;
  const holder = rows.find((row) => row.pid === root.pid);
  if (holder && holder.parentPid === owner.pid && bornAtStart(holder)) return [holder];
  const provenUntil = root.exitedAt ?? aliveAt;
  return rows.filter(
    (row) =>
      row.parentPid === root.pid &&
      row.createdAtMs >= root.startedFrom - TICK_MS &&
      row.createdAtMs <= provenUntil &&
      (root.exitedAt === undefined || SCRIPT_HOST.test(row.name)),
  );
}
