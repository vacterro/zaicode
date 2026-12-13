/**
 * T-825: what in `.saipen` means progress. Only the state of each ticket, the phase, the
 * ticket in work and the blocker do. LOG.md grows with every retry, and STATE.md gets a
 * new time and event number each time it is written: neither is progress.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const FACTS = /^(?:phase|task|blocker):.*$/gm;
const TICKET = /^- \[(.)\] (T-\d+)/gm;
const read = new Map<string, { version: string; stamp: string }>();
const READ_MAX = 64;
/** Windows stamps files by clock tick: two writes in one tick look like one, and `[ ]` is as long as `[x]`. */
const SETTLED_MS = 1_000;

/** The same text while nothing moved. "-" without a board. An unchanged file is not read again. */
export function saipenProgressStamp(workspaceRoot: string): string {
  try {
    const files = ["STATE.md", "BOARD.md"].map((name) => join(workspaceRoot, ".saipen", name));
    const stats = files.map((file) => statSync(file));
    const version = stats.map((stat) => `${stat.size}:${stat.mtimeMs}`).join("|");
    const known = read.get(workspaceRoot);
    if (known?.version === version) return known.stamp;
    const [state, board] = files.map((file) => readFileSync(file, "utf8")) as [string, string];
    const stamp = [
      ...(state.match(FACTS) ?? []),
      ...[...board.matchAll(TICKET)].map(([, box, id]) => `${id}${box}`).sort(),
    ].join("\n");
    if (read.size >= READ_MAX) read.delete(read.keys().next().value!);
    const settled = stats.every((stat) => Date.now() - stat.mtimeMs > SETTLED_MS);
    if (settled) read.set(workspaceRoot, { version, stamp });
    else read.delete(workspaceRoot);
    return stamp;
  } catch {
    return "-";
  }
}
