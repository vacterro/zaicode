// T-818: orphans that carry no signature. Python, cmd, PowerShell, Node, native helpers and MCP servers look like
// anybody's, so they are swept only when the file their dead owner left behind names their tree and the live process
// table agrees (the files: @zcode/shared/zaicode-owned-processes).
//
// Windows ends an owner's direct children together with it: Node keeps them in a job. cmd.exe and Python do no such
// thing for theirs, so what survives is one step further down, the `node` under an `npx` cmd.exe. Its parent PID still
// names the recorded root, and the file says since when and until when that PID was ours.
import { rmSync } from "node:fs";
import {
  readZaicodeOwnedProcessLedgers,
  type ZaicodeOwnedProcessLedger,
} from "@zcode/shared/zaicode-owned-processes";
import type { ZaicodeOrphanShell, ZaicodeProcessRow } from "./zaicodeOrphanShells.js";

export interface ZaicodeOwnedLedgerStore {
  read(): readonly { path: string; ledger: ZaicodeOwnedProcessLedger }[];
  drop(path: string): void;
}

export const zaicodeOwnedLedgerStore = (dir: string): ZaicodeOwnedLedgerStore => ({
  read: () => readZaicodeOwnedProcessLedgers(dir),
  drop: (path) => rmSync(path, { force: true }),
});

/** What to sweep now. A dead owner's file goes once nothing it names is left. */
export function takeZaicodeOrphanOwnedTrees(
  rows: readonly ZaicodeProcessRow[],
  cutoffMs: number,
  store: ZaicodeOwnedLedgerStore,
): ZaicodeOrphanShell[] {
  return store.read().flatMap(({ path, ledger }) => {
    if (!isZaicodeLedgerOwnerGone(rows, ledger)) return [];
    const left = selectZaicodeOrphanOwnedTrees(rows, [ledger]);
    if (left.length === 0) store.drop(path);
    return left.filter((tree) => tree.createdAtMs <= cutoffMs);
  });
}

/** Clock readings on both sides of a spawn, in milliseconds; Windows rounds them differently. */
const SPAWN_CLOCK_SLACK_MS = 100;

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
): ZaicodeOrphanShell[] {
  return ledgers
    .filter((ledger) => isZaicodeLedgerOwnerGone(rows, ledger))
    .flatMap((ledger) => ledger.roots.flatMap((root) => livingTopOf(rows, ledger, root)))
    .filter((row) => !row.independent && row.createdAtMs > 0)
    .map(({ pid, parentPid, createdAtMs, commandLine }) => ({ pid, parentPid, createdAtMs, commandLine }));
}

/** The root itself while it lives; otherwise the children it had while the file still vouched for its PID. */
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
  return rows.filter(
    (row) =>
      row.parentPid === root.pid &&
      row.createdAtMs >= root.startedFrom - SPAWN_CLOCK_SLACK_MS &&
      row.createdAtMs <= aliveAt,
  );
}
