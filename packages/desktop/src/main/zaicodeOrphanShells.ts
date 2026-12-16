// Orphaned agent shells (T-133).
//
// An agent's Bash tool runs `bash -c ". <storage>/cli/exec/bash-startup/... \n <command>"`. A command that outlives
// the foreground deadline moves to the background with no end, and the agent runtime that owns it is meant to kill
// its tree when it stops. On the operator's machine that did not happen: three `node --test | grep` pipelines an
// agent started on 27.09 were still running three days and two app restarts later, their owner (a `zcode.cjs
// app-server`) long gone, and the bundled ugrep one of them held kept the launcher from pruning an old build folder
// at every start.
//
// So ZAICODE sweeps. A shell carrying the agent's startup signature whose parent process no longer exists (or whose
// parent PID now belongs to a younger process) has no owner left to read its output or stop it; it is killed with
// its whole tree. A shell whose owner lives -- this app's agents, another app's, a terminal -- is never touched,
// and nothing is ever selected by image name.
//
// T-818: what carries no such signature (Python, Node, MCP servers) is picked by zaicodeOrphanOwned.ts.
import { execFile } from "node:child_process";
import { join } from "node:path";
import {
  defaultWindowsTaskkillRunner,
  filterCurrentProcessIdentitiesAsync,
  readWindowsProcessListAsync,
  type ProcessIdentity,
  type ProcessTreeTerminatorWaitOptions,
  verifyWindowsProcessIdentityAsync,
} from "@zcode/services/node";
import {
  takeZaicodeOrphanOwnedTrees,
  zaicodeOwnedLedgerStore,
  type ZaicodeOwnedLedgerStore,
} from "./zaicodeOrphanOwned.js";
import { settleZaicodeExit, type ZaicodeExitSettle } from "./zaicodeExitSettle.js";

export interface ZaicodeProcessRow {
  pid: number;
  parentPid: number;
  name: string;
  /** Only filled for shells; empty for everything else. */
  commandLine: string;
  /** Windows counts in microseconds; the fraction stays, because the identity check compares all of it. */
  createdAtMs: number;
  /** SAIPEN's own background service: it serves every project and stays up by design, whoever started it. */
  independent?: boolean;
  /** It shows a window: the operator sees it and can close it himself. */
  window?: boolean;
}

export interface ZaicodeOrphanShell {
  pid: number;
  parentPid: number;
  createdAtMs: number;
  commandLine: string;
}

/** The sources an agent's Bash tool puts in front of every command (upstream bash-startup-script.ts). */
export const ZAICODE_AGENT_SHELL_SIGNATURE = /[\\/]cli[\\/]exec[\\/](?:bash-startup|shell-snapshots)[\\/]/i;
const SHELL_IMAGE = /^(?:ba)?sh(?:\.exe)?$/i;
/** A shell is only swept once it is this old: an owner that is shutting down gets time to kill its own tree. */
export const ZAICODE_ORPHAN_SHELL_MIN_AGE_MS = 5 * 60_000;
const FIRST_SWEEP_DELAY_MS = 20_000;
const SWEEP_INTERVAL_MS = 30 * 60_000;
const SCAN_TIMEOUT_MS = 20_000;
const KILL_TIMEOUT_MS = 10_000;

export function isZaicodeAgentShell(row: Pick<ZaicodeProcessRow, "name" | "commandLine">): boolean {
  return SHELL_IMAGE.test(row.name) && ZAICODE_AGENT_SHELL_SIGNATURE.test(row.commandLine);
}

/**
 * The roots of orphaned agent shell trees. A root's parent is gone (not in the table, or its PID was reused by a
 * process started after the shell); its forks and children are not listed separately, because killing the root
 * with /T takes them along. Only shells born at or before `cutoffMs` are considered.
 */
export function selectZaicodeOrphanAgentShells(
  rows: readonly ZaicodeProcessRow[],
  cutoffMs: number,
): ZaicodeOrphanShell[] {
  const byPid = new Map<number, ZaicodeProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);
  const orphans: ZaicodeOrphanShell[] = [];
  for (const row of rows) {
    if (!isZaicodeAgentShell(row)) continue;
    if (!(row.createdAtMs > 0) || row.createdAtMs > cutoffMs) continue;
    const parent = byPid.get(row.parentPid);
    const parentIsOwner = parent !== undefined && parent.pid !== row.pid && parent.createdAtMs <= row.createdAtMs;
    if (parentIsOwner) continue;
    orphans.push({
      pid: row.pid,
      parentPid: row.parentPid,
      createdAtMs: row.createdAtMs,
      commandLine: row.commandLine,
    });
  }
  return orphans;
}

/** Parses the scan's JSON: ConvertTo-Json writes one object (not an array) when a single row matches. */
export function parseZaicodeProcessTable(json: string): ZaicodeProcessRow[] {
  const text = json.trim();
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const rows: ZaicodeProcessRow[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const pid = Number(record.p);
    const parentPid = Number(record.pp);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || parentPid < 0) continue;
    rows.push({
      pid,
      parentPid,
      name: typeof record.n === "string" ? record.n : "",
      commandLine: typeof record.c === "string" ? record.c : "",
      createdAtMs: (Number(record.us) || 0) / 1000,
      ...(record.s === true ? { independent: true } : {}),
      ...(record.w === true ? { window: true } : {}),
    });
  }
  return rows;
}

const SYSTEM32 = join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32");

// Command lines are only read for shells, so the table stays small; UTF-8 so a non-ASCII path survives the pipe.
const SCAN_SCRIPT = [
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
  "$windows = @{}; Get-Process | ForEach-Object { if ($_.MainWindowHandle -ne 0) { $windows[$_.Id] = 1 } }",
  "Get-CimInstance Win32_Process | ForEach-Object {",
  "  $shell = $_.Name -match '^(ba)?sh\\.exe$'",
  "  [pscustomobject]@{",
  "    p = $_.ProcessId; pp = $_.ParentProcessId; n = $_.Name",
  "    c = if ($shell) { $_.CommandLine } else { '' }",
  "    w = $windows.ContainsKey([int]$_.ProcessId)",
  "    s = $_.CommandLine -match '[\\\\/]authority_service\\.py\\b'",
  "    us = if ($_.CreationDate) { [long](($_.CreationDate.ToUniversalTime().Ticks - 621355968000000000) / 10) } else { 0 }",
  "  }",
  "} | ConvertTo-Json -Compress",
].join("\n");

export function scanZaicodeProcessTable(): Promise<ZaicodeProcessRow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCAN_SCRIPT],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: SCAN_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        try {
          resolve(parseZaicodeProcessTable(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

export function killZaicodeProcessTree(pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      join(SYSTEM32, "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { timeout: KILL_TIMEOUT_MS, windowsHide: true },
      (error) => resolve(!error),
    );
  });
}

/**
 * T-622 (SRC-459:R031): one fresh process identity read per sweep, shared by
 * every candidate. A PID reused between the scan and the kill must never be
 * signalled; an unavailable read yields no permissions, never an empty grant.
 */
export type ZaicodeOrphanIdentityVerifier = (
  candidates: readonly ZaicodeOrphanShell[],
) => Promise<ReadonlySet<number>>;

/**
 * T-623: one candidate's freshly verified identity plus its owned descendants.
 * The termination route receives this whole target, not a bare PID.
 */
export interface ZaicodeOrphanTerminationTarget {
  candidate: ZaicodeOrphanShell;
  identity: ZaicodeProcessRow;
  descendants: readonly ZaicodeProcessRow[];
}

/** Re-fence immediately before kill: an earlier slow kill can let a later PID change identity. */
export type ZaicodeOrphanIdentityFence = (
  candidate: ZaicodeOrphanShell,
) => Promise<ZaicodeOrphanTerminationTarget | undefined>;

/** Ownership check stays fail closed: unknown never authorizes a kill. */
export type ZaicodeOrphanOwnershipCheck = (target: ZaicodeOrphanTerminationTarget) => Promise<boolean>;

const sameRowIdentity = (row: ZaicodeProcessRow, orphan: ZaicodeOrphanShell): boolean =>
  row.pid === orphan.pid &&
  row.createdAtMs === orphan.createdAtMs &&
  row.parentPid === orphan.parentPid &&
  row.commandLine === orphan.commandLine;

export const verifyZaicodeOrphansAgainstRows = (
  candidates: readonly ZaicodeOrphanShell[],
  rows: readonly ZaicodeProcessRow[],
): ReadonlySet<number> => {
  const verified = new Set<number>();
  for (const orphan of candidates) {
    if (rows.some((row) => sameRowIdentity(row, orphan))) verified.add(orphan.pid);
  }
  return verified;
};

/** Descendants are only the rows whose parent chain reaches the verified root. */
export const collectZaicodeOwnedDescendants = (
  identity: ZaicodeProcessRow,
  rows: readonly ZaicodeProcessRow[],
): ZaicodeProcessRow[] => {
  const children = new Map<number, ZaicodeProcessRow[]>();
  for (const row of rows) {
    if (row.pid === identity.pid) continue;
    const siblings = children.get(row.parentPid) ?? [];
    siblings.push(row);
    children.set(row.parentPid, siblings);
  }
  const descendants: ZaicodeProcessRow[] = [];
  const seen = new Set<number>([identity.pid]);
  const visit = (pid: number): void => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      descendants.push(child);
      visit(child.pid);
    }
  };
  visit(identity.pid);
  return descendants;
};

export const isZaicodeOwnedTree = (
  target: ZaicodeOrphanTerminationTarget,
  rows: readonly ZaicodeProcessRow[],
): boolean => {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const root = byPid.get(target.identity.pid);
  if (!root || root.window || !sameRowIdentity(root, target.identity)) return false;
  // A descendant owned by another operation is not ours to terminate.
  for (const descendant of target.descendants) {
    const current = byPid.get(descendant.pid);
    if (!current || current.independent || current.window || !sameRowIdentity(current, descendant)) return false;
    const parent = byPid.get(current.parentPid);
    if (parent && parent.createdAtMs > current.createdAtMs) return false;
  }
  return true;
};

export const isZaicodeTreeExited = (
  target: ZaicodeOrphanTerminationTarget,
  rows: readonly ZaicodeProcessRow[],
): boolean => {
  const pids = new Set([target.identity.pid, ...target.descendants.map((row) => row.pid)]);
  return !rows.some((row) => pids.has(row.pid));
};

export type ZaicodeOrphanTerminationOutcome =
  | "TERMINATION_REQUESTED"
  | "ROOT_EXIT_CONFIRMED"
  | "TREE_EXIT_CONFIRMED"
  | "TERMINATION_FAILED"
  | "TERMINATION_UNCONFIRMED";

export interface ZaicodeOrphanTermination {
  outcome: ZaicodeOrphanTerminationOutcome;
  requestAccepted: boolean;
  rootExited: boolean;
  treeExited: boolean;
}

/**
 * T-623: termination receives the fenced identity, not a bare PID. A fresh
 * identity read at this boundary plus the typed outcome keep the verified
 * owner coupled to the kill route.
 */
export type ZaicodeOrphanTerminator = (
  candidate: ZaicodeOrphanShell,
  identity: ZaicodeProcessRow,
) => Promise<ZaicodeOrphanTermination>;

/** Injectable OS adapter; production builds it from @zcode/services process utilities. */
export interface ZaicodeOrphanProcessAdapter {
  readFreshRows(): Promise<readonly ZaicodeProcessRow[]>;
  verifyIdentity(identity: ProcessIdentity, timeoutMs?: number): Promise<boolean>;
  currentIdentities(identities: readonly ProcessIdentity[]): Promise<readonly ProcessIdentity[]>;
  captureDescendants(
    identity: ProcessIdentity,
    options: ProcessTreeTerminatorWaitOptions,
  ): Promise<readonly ProcessIdentity[]>;
  terminate(request: {
    candidate: ZaicodeOrphanShell;
    identity: ZaicodeProcessRow;
    options: ProcessTreeTerminatorWaitOptions;
  }): Promise<{ requestAccepted: boolean; rootExited: boolean; treeExited: boolean }>;
}

export interface ZaicodeOrphanSweepDeps {
  scan: () => Promise<readonly ZaicodeProcessRow[]>;
  kill: (pid: number) => Promise<boolean>;
  log: (message: string) => void;
  now: () => number;
  /** Optional for compatibility; production always supplies it. Missing verifier fails closed. */
  verifyIdentity?: ZaicodeOrphanIdentityVerifier;
  /** Per-candidate termination-boundary re-fence. Missing fence fails closed. */
  fenceIdentity?: ZaicodeOrphanIdentityFence;
  /** Parent/descendant ownership checks. Missing checks fail closed. */
  verifyOwnership?: ZaicodeOrphanOwnershipCheck;
  verifyDescendants?: ZaicodeOrphanDescendantCheck;
  /** Typed production termination route. Missing terminator fails closed. */
  terminate?: ZaicodeOrphanTerminator;
  /** T-818: the files the owners left. Without them only signed agent shells are swept. */
  ledgers?: ZaicodeOwnedLedgerStore;
}

export interface ZaicodeOrphanSweepResult {
  found: ZaicodeOrphanShell[];
  /** Termination requests accepted; not proof that any process exited. */
  killed: number[];
  failed: number[];
  /** No confirmed resource release: identity/ownership changed, kill failed, or descendants remain. */
  unconfirmed: number[];
  /** Verified complete owned tree exit. */
  released: number[];
  outcomes: Record<string, ZaicodeOrphanTerminationOutcome>;
}

const nameOf = (rows: readonly ZaicodeProcessRow[], pid: number): string =>
  rows.find((row) => row.pid === pid)?.name ?? "?";

const emptyResult = (): ZaicodeOrphanSweepResult => ({
  found: [],
  killed: [],
  failed: [],
  unconfirmed: [],
  released: [],
  outcomes: {},
});

/** One sweep: scan, pick the orphan roots born before the cutoff, kill each tree. Never throws. */
export async function sweepZaicodeOrphanAgentShells(
  appStartedAtMs: number,
  deps: ZaicodeOrphanSweepDeps,
): Promise<ZaicodeOrphanSweepResult> {
  const result = emptyResult();
  let rows: readonly ZaicodeProcessRow[];
  try {
    rows = await deps.scan();
  } catch (error) {
    deps.log(`[zaicode-orphans] process scan failed: ${error instanceof Error ? error.message : String(error)}`);
    return result;
  }
  // Shells from before this app started are fair game at once; later ones only after the owner had time to clean up.
  const cutoffMs = Math.max(appStartedAtMs, deps.now() - ZAICODE_ORPHAN_SHELL_MIN_AGE_MS);
  const owned = deps.ledgers ? takeZaicodeOrphanOwnedTrees(rows, cutoffMs, deps.ledgers) : [];
  const shells = selectZaicodeOrphanAgentShells(rows, cutoffMs);
  const found = [...shells, ...owned.filter((root) => !shells.some((shell) => shell.pid === root.pid))];
  return await stopOrphans(found, rows, deps);
}

/**
 * T-818: the last step of a full quit, after the Hosts are gone: what they, their agents and Main started ends now,
 * not at the next start. Nothing recorded costs nothing; nothing left costs one reading of the process table. The
 * quit waits for this, so the kill follows that reading at once (a second one would be no newer) and all trees end
 * side by side; a second reading then says what is really gone.
 */
export async function releaseZaicodeOwnedTreesAtQuit(
  deps: Pick<ZaicodeOrphanSweepDeps, "ledgers" | "scan" | "kill" | "log" | "now">,
  mainPid = process.pid,
): Promise<{ released: number[]; unconfirmed: number[] }> {
  const { ledgers } = deps;
  const result: { released: number[]; unconfirmed: number[] } = { released: [], unconfirmed: [] };
  if (!ledgers?.read().some(({ ledger }) => ledger.roots.length > 0)) return result;
  // This reading's own PowerShell is a child of Main too, but it is born after this moment.
  const cutoffMs = deps.now();
  try {
    const rows = await deps.scan();
    const targets = takeZaicodeOrphanOwnedTrees(rows, cutoffMs, ledgers, mainPid).flatMap((candidate) => {
      const identity = rows.find((row) => row.pid === candidate.pid)!;
      const target = { candidate, identity, descendants: collectZaicodeOwnedDescendants(identity, rows) };
      if (isZaicodeOwnedTree(target, rows)) return [target];
      result.unconfirmed.push(candidate.pid);
      return [];
    });
    await Promise.all(targets.map((target) => deps.kill(target.candidate.pid)));
    const after = targets.length > 0 ? await deps.scan() : [];
    for (const target of targets)
      result[isZaicodeTreeExited(target, after) ? "released" : "unconfirmed"].push(target.candidate.pid);
    const { released, unconfirmed } = result;
    deps.log(
      `[zaicode-orphans] quit: ${released.length + unconfirmed.length} started processes were left, ${released.length} confirmed gone` +
        (unconfirmed.length > 0 ? `, UNVERIFIED: pid ${unconfirmed.join(", ")}` : ""),
    );
  } catch (error) {
    deps.log(`[zaicode-orphans] quit: UNVERIFIED, ${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}

/** Checks and stops each of them. Whatever cannot be proven any more is left running and named as unconfirmed. */
async function stopOrphans(
  found: ZaicodeOrphanShell[],
  rows: readonly ZaicodeProcessRow[],
  deps: ZaicodeOrphanSweepDeps,
): Promise<ZaicodeOrphanSweepResult> {
  const result = { ...emptyResult(), found };
  if (found.length === 0) return result;
  let verifiedPids: ReadonlySet<number>;
  try {
    verifiedPids = deps.verifyIdentity
      ? await deps.verifyIdentity(result.found)
      : new Set<number>();
  } catch (error) {
    deps.log(`[zaicode-orphans] identity recheck failed: ${error instanceof Error ? error.message : String(error)}`);
    result.unconfirmed = result.found.map((orphan) => orphan.pid);
    return result;
  }
  for (const orphan of result.found) {
    if (!verifiedPids.has(orphan.pid)) {
      deps.log(`[zaicode-orphans] identity changed before kill, skipped pid ${orphan.pid}`);
      result.outcomes[orphan.pid] = "TERMINATION_UNCONFIRMED";
      result.unconfirmed.push(orphan.pid);
      continue;
    }
    let target: ZaicodeOrphanTerminationTarget | undefined;
    try {
      target = deps.fenceIdentity ? await deps.fenceIdentity(orphan) : undefined;
    } catch (error) {
      deps.log(`[zaicode-orphans] termination identity fence failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!target) {
      deps.log(`[zaicode-orphans] identity unavailable at kill boundary, skipped pid ${orphan.pid}`);
      result.outcomes[orphan.pid] = "TERMINATION_UNCONFIRMED";
      result.unconfirmed.push(orphan.pid);
      continue;
    }
    let owned = false;
    try {
      owned = deps.verifyOwnership ? await deps.verifyOwnership(target) : false;
    } catch (error) {
      deps.log(`[zaicode-orphans] ownership check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!owned) {
      deps.log(`[zaicode-orphans] ownership unavailable or changed, skipped pid ${orphan.pid}`);
      result.outcomes[orphan.pid] = "TERMINATION_UNCONFIRMED";
      result.unconfirmed.push(orphan.pid);
      continue;
    }
    let termination: ZaicodeOrphanTermination | undefined;
    try {
      // Legacy injected kill stays available for the old positive contract;
      // production always supplies the typed terminator.
      termination = deps.terminate
        ? await deps.terminate(target.candidate, target.identity)
        : { outcome: "TERMINATION_REQUESTED", requestAccepted: await deps.kill(orphan.pid), rootExited: false, treeExited: false };
    } catch (error) {
      deps.log(`[zaicode-orphans] kill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!termination?.requestAccepted) {
      result.outcomes[orphan.pid] = "TERMINATION_FAILED";
      result.failed.push(orphan.pid);
      result.unconfirmed.push(orphan.pid);
      deps.log(`[zaicode-orphans] kill failed for pid ${orphan.pid}`);
      continue;
    }
    result.killed.push(orphan.pid);
    result.outcomes[orphan.pid] = termination.outcome;
    let treeExited = termination.treeExited;
    try {
      if (!treeExited && deps.verifyDescendants) {
        treeExited = await deps.verifyDescendants(target);
      }
    } catch (error) {
      deps.log(`[zaicode-orphans] descendant check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!treeExited) {
      result.outcomes[orphan.pid] = "TERMINATION_UNCONFIRMED";
      result.unconfirmed.push(orphan.pid);
      deps.log(`[zaicode-orphans] descendants remain after kill, pid ${orphan.pid}`);
    } else {
      result.outcomes[orphan.pid] = "TREE_EXIT_CONFIRMED";
      result.released.push(orphan.pid);
      deps.log(`[zaicode-orphans] complete owned tree exit confirmed: pid ${orphan.pid}`);
    }
    const age = Math.round((deps.now() - orphan.createdAtMs) / 60_000);
    const command = orphan.commandLine.replace(/\s+/g, " ").slice(-160);
    deps.log(`[zaicode-orphans] termination requested for a process left without its owner: pid ${orphan.pid} (parent ${orphan.parentPid} gone), ${age} min old, ...${command || nameOf(rows, orphan.pid)}`);
  }
  return result;
}

const WINDOWS_START_TIME_PREFIX = "windows-utc-us:";

function toProcessIdentity(row: ZaicodeProcessRow): ProcessIdentity {
  return {
    pid: row.pid,
    parentPid: row.parentPid,
    startTime: `${WINDOWS_START_TIME_PREFIX}${Math.round(row.createdAtMs * 1000)}`,
  };
}

function sameIdentity(identity: ProcessIdentity, row: ZaicodeProcessRow): boolean {
  return identity.startTime === toProcessIdentity(row).startTime;
}

/** Production OS adapter. Every mandatory sweep operation comes from here; none can be silently omitted. */
export function createZaicodeOrphanProcessAdapter(): ZaicodeOrphanProcessAdapter {
  return {
    async readFreshRows() {
      return scanZaicodeProcessTable();
    },
    async verifyIdentity(identity, timeoutMs = 3_000) {
      return await verifyWindowsProcessIdentityAsync(identity, timeoutMs);
    },
    async currentIdentities(identities) {
      return await filterCurrentProcessIdentitiesAsync(identities, {});
    },
    async captureDescendants(identity, options) {
      const list = await readWindowsProcessListAsync(options);
      const children = new Map<number, ProcessIdentity[]>();
      for (const row of list) {
        const siblings = children.get(row.parentPid) ?? [];
        siblings.push(row);
        children.set(row.parentPid, siblings);
      }
      const descendants: ProcessIdentity[] = [];
      const seen = new Set<number>([identity.pid]);
      const visit = (pid: number): void => {
        for (const child of children.get(pid) ?? []) {
          if (seen.has(child.pid)) continue;
          seen.add(child.pid);
          descendants.push(child);
          visit(child.pid);
        }
      };
      visit(identity.pid);
      return descendants;
    },
    async terminate({ identity, options }) {
      const result = await defaultWindowsTaskkillRunner({
        force: true,
        pid: identity.pid,
        timeoutMs: options.windowsTaskkillTimeoutMs ?? 2_000,
      });
      const requestAccepted = !result.error;
      let current: readonly ProcessIdentity[];
      try {
        current = await filterCurrentProcessIdentitiesAsync([identity], options);
      } catch {
        current = [];
      }
      const rootExited = requestAccepted && !current.some((row) => sameIdentity(row, identity));
      return { requestAccepted, rootExited, treeExited: false };
    },
  };
}


/** Builds production deps from one typed adapter; mandatory operations cannot be omitted. */
export function buildZaicodeOrphanSweepDeps(
  options: { appStartedAtMs: number; log: (message: string) => void; ownedProcessDir?: string; exitSettle?: ZaicodeExitSettle },
  adapter: ZaicodeOrphanProcessAdapter = createZaicodeOrphanProcessAdapter(),
): ZaicodeOrphanSweepDeps {
  const freshRowsFromScan = async (candidates: readonly ZaicodeOrphanShell[]) => {
    const fresh = await adapter.readFreshRows();
    return { fresh, verified: verifyZaicodeOrphansAgainstRows(candidates, fresh) };
  };
  const { ownedProcessDir } = options;
  return {
    ledgers: ownedProcessDir ? zaicodeOwnedLedgerStore(ownedProcessDir) : undefined,
    scan: scanZaicodeProcessTable,
    kill: killZaicodeProcessTree,
    log: options.log,
    now: Date.now,
    verifyIdentity: async (candidates) => (await freshRowsFromScan(candidates)).verified,
    fenceIdentity: async (candidate) => {
      const fresh = await adapter.readFreshRows();
      const identity = fresh.find((row) => sameRowIdentity(row, candidate));
      if (!identity || !(await adapter.verifyIdentity(toProcessIdentity(identity)))) return undefined;
      const descendants = await adapter.captureDescendants(toProcessIdentity(identity), {});
      // The second reading may fail or come back empty, so the table itself says what the tree holds. Whatever the
      // second one adds must match the verified sample; unknown ownership fails closed.
      const descendantRows = collectZaicodeOwnedDescendants(identity, fresh);
      const known = (descendant: ProcessIdentity) =>
        descendantRows.some((row) => row.pid === descendant.pid && sameIdentity(descendant, row));
      if (!descendants.every(known)) return undefined;
      return { candidate, identity, descendants: descendantRows };
    },
    verifyOwnership: async (target) => {
      const fresh = await adapter.readFreshRows();
      return isZaicodeOwnedTree(target, fresh) && (await adapter.currentIdentities([toProcessIdentity(target.identity)])).length === 1;
    },
    verifyDescendants: async (target) =>
      await settleZaicodeExit(async () => isZaicodeTreeExited(target, await adapter.readFreshRows()), options.exitSettle),
    terminate: async (candidate, identity) => {
      const options: ProcessTreeTerminatorWaitOptions = { windowsTaskkillTimeoutMs: 2_000 };
      const termination = await adapter.terminate({ candidate, identity, options });
      return {
        outcome: termination.treeExited
          ? "TREE_EXIT_CONFIRMED"
          : termination.rootExited
            ? "ROOT_EXIT_CONFIRMED"
            : termination.requestAccepted
              ? "TERMINATION_REQUESTED"
              : "TERMINATION_FAILED",
        ...termination,
      };
    },
  };
}

/** Sweeps once shortly after start, then every half hour. Windows only; the timers never keep the app alive. */
export function startZaicodeOrphanShellSweeps(options: {
  appStartedAtMs: number;
  log: (message: string) => void;
  /** Where Main, the Hosts and the agents keep their files. */
  ownedProcessDir?: string;
  adapter?: ZaicodeOrphanProcessAdapter;
}): () => void {
  if (process.platform !== "win32") return () => {};
  const deps = buildZaicodeOrphanSweepDeps(options, options.adapter);
  let running = false;
  const sweep = () => {
    if (running) return;
    running = true;
    void sweepZaicodeOrphanAgentShells(options.appStartedAtMs, deps).finally(() => {
      running = false;
    });
  };
  const first = setTimeout(sweep, FIRST_SWEEP_DELAY_MS);
  const every = setInterval(sweep, SWEEP_INTERVAL_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
