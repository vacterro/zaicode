/* oxlint-disable eslint(max-lines) -- one Host authority owns admission, durability and recovery. */
/**
 * Host-owned execution lease store (desktop main process).
 *
 * SRC-358/T-510: the renderer's localStorage lease was a read-modify-write
 * between independent windows, so two owners could both believe they held the
 * same episode and a stale owner could delete a newer owner's record. This
 * store is the single atomic authority: at most one live lease per
 * project/session, admission decided inside one synchronous critical section in
 * the main process, a durable file committed with a fsynced temp file + rename
 * + directory fsync, and a lease id that every later mutation must present as
 * its fencing token.
 *
 * SRC-372/T-520 P0-A: durability must fail closed. Admission used to be
 * reported as ADMITTED even when the file write failed or when a corrupt file
 * was silently treated as an empty store, so "durable fail-closed admission"
 * was untrue. Now:
 * - a mutation is only reported as ADMITTED/RELEASED/SETTLED after its state
 *   transition is durably committed, otherwise the in-memory state is rolled
 *   back and the call answers REFUSED_STATE_UNAVAILABLE;
 * - a genuinely absent file is the only empty state the store may adopt;
 * - unreadable, unparsable, schema-invalid or semantically ambiguous state is
 *   `unavailable`: every admission is refused until an explicit `recover()`
 *   quarantines that file and records where it went. It never silently becomes
 *   an empty authority, and the refusal is not a permanent lock because the
 *   recovery path is explicit, audited and reachable.
 *
 * Rules this file owns:
 * - a competing owner is refused while an admitted lease is live;
 * - a strictly newer sweep generation may replace an owner that has not started
 *   executing, and the replaced record is kept as `reconciled`;
 * - renderer-side expiry never overrides an `executing` lease; only the Host can
 *   settle it;
 * - a release request never deletes an executing lease, it only records intent;
 * - records are keyed by lease id, so a superseded or stale owner is answered
 *   explicitly instead of silently erasing the newer owner;
 * - a new Host process generation reconciles the previous generation's records,
 *   because a crashed Host cannot still be executing.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  ZAICODE_HOST_EXECUTION_LEASE_DEFAULT_TTL_MS,
  isZaicodeHostExecutionLeaseActive,
  type ZaicodeHostExecutionLease,
  type ZaicodeHostExecutionSettlementRequest,
  type ZaicodeHostExecutionLeaseAdmitRequest,
  type ZaicodeHostExecutionLeaseFile,
  type ZaicodeHostExecutionLeaseResult,
  type ZaicodeHostExecutionLeaseStateInfo,
  type ZaicodeHostExecutionLeaseStateStatus,
  zaicodeHostExecutionLeaseFileSchema,
} from "@zcode/shared";

const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const RETIRED_RETENTION_MS = 60 * 60 * 1000;

/**
 * The file primitives the store needs, injectable so durability failures are
 * provable instead of hoped for: a test can fail the durable write, the rename
 * or the directory fsync and assert that nothing was admitted.
 */
export interface HostExecutionLeaseStoreIo {
  readFile(path: string): string;
  ensureDir(path: string): void;
  /** Writes the whole payload and fsyncs it before returning. */
  writeDurable(path: string, data: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
  /** fsyncs the parent directory so the rename itself is durable. */
  fsyncDirectory(path: string): void;
  exists(path: string): boolean;
}

const nodeIo: HostExecutionLeaseStoreIo = {
  readFile: (path) => readFileSync(path, "utf8"),
  ensureDir: (path) => mkdirSync(path, { recursive: true }),
  writeDurable: (path, data) => {
    const handle = openSync(path, "w");
    try {
      writeSync(handle, data, null, "utf8");
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  },
  rename: (from, to) => renameSync(from, to),
  remove: (path) => rmSync(path, { force: true }),
  fsyncDirectory: (path) => {
    // Windows cannot fsync a directory handle; the rename is still the atomic
    // commit point and the file itself was already fsynced.
    if (process.platform === "win32") return;
    const handle = openSync(path, "r");
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  },
  exists: (path) => {
    try {
      readFileSync(path, { encoding: "utf8", flag: "r" });
      return true;
    } catch {
      return false;
    }
  },
};

export interface HostExecutionLeaseLogger {
  warn(message: string, meta?: unknown): void;
}

export interface HostExecutionLeaseStoreOptions {
  filePath: string;
  now?: () => number;
  hostGeneration?: string;
  logger?: HostExecutionLeaseLogger;
  io?: Partial<HostExecutionLeaseStoreIo>;
}

export interface HostExecutionLeaseRecovery {
  /** Why an operator/Host chose to quarantine the unusable state. */
  reason: string;
  /** Explicit confirmation that the corrupt file may be moved aside. */
  quarantine?: boolean;
}

export interface HostExecutionLeaseStore {
  readonly hostGeneration: string;
  admit(
    request: ZaicodeHostExecutionLeaseAdmitRequest,
    ownerId: string,
  ): ZaicodeHostExecutionLeaseResult;
  markAccepted(leaseId: string, ownerId: string): ZaicodeHostExecutionLeaseResult;
  /** Host-internal: the Host itself reports live execution of an admitted lease. */
  markExecuting(
    leaseId: string,
    execution?: { executionId: string; fencingToken: string; ownerId: string },
  ): ZaicodeHostExecutionLeaseResult;
  /**
   * Host-internal adoption of an admitted lease by the execution that actually
   * started for its session (SRC-373/T-521). The autonomous dispatcher admits
   * the lease but never learns the executor's run id; the Host sees that run
   * lease itself. Binding here is what lets the later terminal settle exactly
   * this attempt instead of nothing. A live different execution is never
   * overridden, and an inactive lease is never bound.
   */
  bindSessionExecution(request: {
    sessionId: string;
    executionId: string;
    ownerId: string;
    fencingToken: string;
  }): ZaicodeHostExecutionLeaseResult;
  /** Host-internal: the Host itself reports a terminal execution. */
  settle(leaseId: string): ZaicodeHostExecutionLeaseResult;
  /**
   * Executor-reported terminal result. Only the lease owner may settle, so a
   * different renderer cannot close someone else's execution (SRC-372 P0-B).
   */
  settleByOwner(leaseId: string, ownerId: string): ZaicodeHostExecutionLeaseResult;
  /**
   * Authoritative "this owner can no longer be executing" reconciliation, used
   * when its renderer is destroyed. Other owners are untouched.
   */
  reconcileOwner(ownerId: string, reason: string): ZaicodeHostExecutionLease[];
  release(leaseId: string, ownerId: string): ZaicodeHostExecutionLeaseResult;
  /**
   * Host-authoritative settlement of whatever execution of this session is
   * live, used when the execution lifecycle reports a terminal attempt
   * (SRC-373/T-521). Durability fails closed exactly like settle().
   */
  settleActiveForSession(sessionId: string, reason: string): ZaicodeHostExecutionLeaseResult;
  /**
   * Exact settlement of one execution attempt (SRC-373 / T-521). The lease must
   * have been bound to this execution identity at `markExecuting`, and the
   * caller must present the same fencing token and owner. A terminal of an
   * attempt that is no longer live never settles a newer lease of the episode.
   */
  settleExecution(request: {
    sessionId: string;
    executionId: string;
    ownerId: string;
    fencingToken: string;
    projectKey?: string;
    leaseId?: string;
  }): ZaicodeHostExecutionLeaseResult;
  /**
   * Host-authoritative recovery for an executing lease whose terminal event was
   * lost (T-708): the executor reported a live run, then died or lost its
   * terminal, so nothing ever settled the lease. Only a lease past its expiry
   * whose bound execution is no longer live is recovered; a live execution is
   * never overridden by expiry. The settled record keeps the binding as the
   * audit fact of which attempt it closed.
   */
  recoverLostExecutions(request: {
    at?: number;
    isExecutionLive?: (executionId: string) => boolean;
  }): { recovered: ZaicodeHostExecutionLease[]; refused: boolean };
  /** Durable-state health; `unavailable` refuses every admission. */
  status(): ZaicodeHostExecutionLeaseStateInfo;
  /** Explicit, audited recovery of unusable state; never automatic. */
  recover(recovery: HostExecutionLeaseRecovery): ZaicodeHostExecutionLeaseStateInfo;
  list(): ZaicodeHostExecutionLease[];
  get(leaseId: string): ZaicodeHostExecutionLease | undefined;
}

function clampTtl(ttlMs: number | undefined): number {
  if (ttlMs === undefined) return ZAICODE_HOST_EXECUTION_LEASE_DEFAULT_TTL_MS;
  return Math.min(Math.max(Math.trunc(ttlMs), 1_000), MAX_TTL_MS);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const REFUSED_STATE_UNAVAILABLE: ZaicodeHostExecutionLeaseResult = {
  outcome: "REFUSED_STATE_UNAVAILABLE",
  lease: null,
};

export function createHostExecutionLeaseStore(
  options: HostExecutionLeaseStoreOptions,
): HostExecutionLeaseStore {
  const now = options.now ?? Date.now;
  const hostGeneration = options.hostGeneration ?? randomUUID();
  const logger = options.logger;
  const io: HostExecutionLeaseStoreIo = { ...nodeIo, ...options.io };
  const leases = new Map<string, ZaicodeHostExecutionLease>();
  let loaded = false;
  let status: ZaicodeHostExecutionLeaseStateStatus = "absent";
  let lastError: string | null = null;
  let quarantinedFile: string | null = null;

  const stateInfo = (): ZaicodeHostExecutionLeaseStateInfo => ({
    status,
    filePath: options.filePath,
    lastError,
    quarantinedFile,
  });

  const markUnavailable = (message: string, error: unknown): void => {
    status = "unavailable";
    lastError = `${message}: ${errorText(error)}`;
    logger?.warn(`[zaicode] ${message}`, {
      filePath: options.filePath,
      error: errorText(error),
    });
  };

  const snapshot = (): Map<string, ZaicodeHostExecutionLease> => new Map(leases);
  const restore = (previous: Map<string, ZaicodeHostExecutionLease>): void => {
    leases.clear();
    for (const [key, value] of previous) leases.set(key, value);
  };

  const retire = (lease: ZaicodeHostExecutionLease, at: number): ZaicodeHostExecutionLease => {
    const retired: ZaicodeHostExecutionLease = {
      ...lease,
      state: "reconciled",
      revision: lease.revision + 1,
      settledAt: lease.settledAt ?? at,
      releaseRequested: false,
    };
    leases.set(retired.leaseId, retired);
    return retired;
  };

  /**
   * Commits the current map. A failure before the rename leaves the previous
   * file untouched; a failure after it leaves memory and disk agreeing, and the
   * caller is still refused so nothing is reported as admitted un-durably.
   */
  const persist = ():
    | { ok: true }
    | { ok: false; committed: boolean; error: string } => {
    const retiredBefore = now() - RETIRED_RETENTION_MS;
    const retained = [...leases.values()].filter(
      (lease) =>
        isZaicodeHostExecutionLeaseActive(lease) ||
        (lease.settledAt ?? lease.requestedAt) >= retiredBefore,
    );
    const file: ZaicodeHostExecutionLeaseFile = {
      schemaVersion: 1,
      hostGeneration,
      leases: retained,
    };
    const temporary = `${options.filePath}.${process.pid}.tmp`;
    const directory = dirname(options.filePath);
    try {
      io.ensureDir(directory);
      io.writeDurable(temporary, `${JSON.stringify(file, null, 2)}\n`);
    } catch (error) {
      try {
        io.remove(temporary);
      } catch {
        // best effort: a leftover temp file is not authoritative state
      }
      const message = "host execution lease state could not be written";
      lastError = `${message}: ${errorText(error)}`;
      logger?.warn(`[zaicode] ${message}`, {
        filePath: options.filePath,
        error: errorText(error),
      });
      return { ok: false, committed: false, error: errorText(error) };
    }
    try {
      io.rename(temporary, options.filePath);
    } catch (error) {
      try {
        io.remove(temporary);
      } catch {
        // see above
      }
      const message = "host execution lease state could not be committed";
      lastError = `${message}: ${errorText(error)}`;
      logger?.warn(`[zaicode] ${message}`, {
        filePath: options.filePath,
        error: errorText(error),
      });
      return { ok: false, committed: false, error: errorText(error) };
    }
    try {
      io.fsyncDirectory(directory);
    } catch (error) {
      // The rename already happened, so memory and disk agree; the commit is
      // reported as failed so the caller cannot claim durable admission.
      const message = "host execution lease directory could not be fsynced";
      lastError = `${message}: ${errorText(error)}`;
      logger?.warn(`[zaicode] ${message}`, {
        filePath: options.filePath,
        error: errorText(error),
      });
      // The record is on disk, so memory must stay in step with it: rolling
      // back here would let a second window admit the same episode.
      return { ok: false, committed: true, error: errorText(error) };
    }
    lastError = null;
    if (status === "absent") status = "loaded";
    return { ok: true };
  };

  /** Answers a non-durable commit, undoing memory only when disk is unchanged. */
  const rejectNonDurable = (
    previous: Map<string, ZaicodeHostExecutionLease>,
    lease: ZaicodeHostExecutionLease | null,
    committed: boolean,
  ): ZaicodeHostExecutionLeaseResult => {
    if (!committed) restore(previous);
    return { outcome: "REFUSED_STATE_UNAVAILABLE", lease };
  };

  const reconcilePreviousGeneration = (): void => {
    const at = now();
    for (const lease of leases.values()) {
      if (lease.hostGeneration === hostGeneration) continue;
      if (!isZaicodeHostExecutionLeaseActive(lease)) continue;
      // A previous Host process cannot still be executing: its claim is kept as
      // an audit fact instead of blocking the new generation forever.
      retire(lease, at);
    }
  };

  /** Rejects state whose meaning is ambiguous instead of trusting it. */
  const isAmbiguous = (file: ZaicodeHostExecutionLeaseFile): boolean => {
    const seen = new Set<string>();
    const activeEpisodes = new Set<string>();
    for (const lease of file.leases) {
      if (seen.has(lease.leaseId)) return true;
      seen.add(lease.leaseId);
      if (!isZaicodeHostExecutionLeaseActive(lease)) continue;
      const episode = `${lease.projectKey}\u0000${lease.sessionId}`;
      if (activeEpisodes.has(episode)) return true;
      activeEpisodes.add(episode);
    }
    return false;
  };

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    let raw: string;
    try {
      raw = io.readFile(options.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // A genuinely absent first run is the only legitimate empty state.
        status = "absent";
        return;
      }
      markUnavailable("host execution lease state could not be read", error);
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      markUnavailable("host execution lease state is not JSON", error);
      return;
    }
    const parsed = zaicodeHostExecutionLeaseFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      markUnavailable(
        "host execution lease state failed validation",
        `${parsed.error.issues.length} issues`,
      );
      return;
    }
    if (isAmbiguous(parsed.data)) {
      markUnavailable(
        "host execution lease state is ambiguous",
        "duplicate lease ids or two live leases for one episode",
      );
      return;
    }
    for (const lease of parsed.data.leases) {
      leases.set(lease.leaseId, lease);
    }
    status = "loaded";
    if (parsed.data.hostGeneration !== hostGeneration) {
      const previous = snapshot();
      reconcilePreviousGeneration();
      const committed = persist();
      if (!committed.ok) {
        // Reconciliation that could not be made durable leaves the claim
        // uncertain: keep the audit facts readable but admit nothing.
        restore(previous);
        status = "unavailable";
        return;
      }
    }
  };

  /** Admission and mutation are refused while the authority is not usable. */
  const usable = (): boolean => {
    load();
    return status !== "unavailable";
  };

  /** The one live lease for a project/session, if any. */
  const activeLeaseFor = (
    projectKey: string,
    sessionId: string,
  ): ZaicodeHostExecutionLease | undefined => {
    let found: ZaicodeHostExecutionLease | undefined;
    for (const lease of leases.values()) {
      if (lease.projectKey !== projectKey || lease.sessionId !== sessionId) continue;
      if (!isZaicodeHostExecutionLeaseActive(lease)) continue;
      if (!found || lease.requestedAt >= found.requestedAt) found = lease;
    }
    return found;
  };

  const markExecutingLease = (
    leaseId: string,
    execution?: { executionId: string; fencingToken: string; ownerId: string },
  ): ZaicodeHostExecutionLeaseResult => {
    if (!usable()) return REFUSED_STATE_UNAVAILABLE;
    const lease = leases.get(leaseId);
    if (!lease) return { outcome: "UNKNOWN_LEASE", lease: null };
    if (lease.state === "executing") return { outcome: "IDEMPOTENT", lease };
    if (lease.state !== "attempted" && lease.state !== "accepted") {
      return { outcome: "ALREADY_SETTLED", lease };
    }
    const previous = snapshot();
    const at = now();
    const executing: ZaicodeHostExecutionLease = {
      ...lease,
      state: "executing",
      revision: lease.revision + 1,
      acceptedAt: lease.acceptedAt ?? at,
      expiresAt: at + lease.ttlMs,
      // The binding is recorded with the transition that claims the lease is
      // really running, so a terminal event can later be matched exactly.
      ...(execution
        ? {
            executionId: execution.executionId,
            executionFencingToken: execution.fencingToken,
            executionOwnerId: execution.ownerId,
          }
        : {}),
    };
    leases.set(executing.leaseId, executing);
    const committed = persist();
    if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
    return { outcome: "ADMITTED", lease: executing };
  };

  return {
    hostGeneration,

    admit(request, ownerId) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      const at = now();
      const existing = activeLeaseFor(request.projectKey, request.sessionId);
      const previous = snapshot();

      if (existing) {
        if (existing.commandId === request.commandId && existing.ownerId === ownerId) {
          // Same owner, same episode: one logical execution, never a second lease.
          const refreshed: ZaicodeHostExecutionLease = {
            ...existing,
            revision: existing.revision + 1,
          };
          leases.set(refreshed.leaseId, refreshed);
          const committed = persist();
          if (!committed.ok) return rejectNonDurable(previous, existing, committed.committed);
          return { outcome: "IDEMPOTENT", lease: refreshed };
        }
        if (existing.state === "executing") {
          // The Host is running it; renderer metadata or expiry cannot take
          // ownership away, and a second execution must not start.
          return { outcome: "REFUSED_EXECUTING", lease: existing };
        }
        if (at < existing.expiresAt && request.sweepGeneration <= existing.sweepGeneration) {
          return { outcome: "REFUSED_ACTIVE", lease: existing };
        }
        // Either the admitted window elapsed with no accepted execution, or a
        // strictly newer sweep generation arrived: supersede, keeping the old
        // claim as an audit fact.
        retire(existing, at);
      }

      const ttlMs = clampTtl(request.ttlMs);
      const lease: ZaicodeHostExecutionLease = {
        leaseId: randomUUID(),
        projectKey: request.projectKey,
        sessionId: request.sessionId,
        commandId: request.commandId,
        sweepGeneration: request.sweepGeneration,
        ownerId,
        hostGeneration,
        state: "attempted",
        revision: 1,
        requestedAt: at,
        acceptedAt: null,
        settledAt: null,
        expiresAt: at + ttlMs,
        ttlMs,
        releaseRequested: false,
        executionId: null,
        executionFencingToken: null,
        executionOwnerId: null,
      };
      leases.set(lease.leaseId, lease);
      const committed = persist();
      if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
      return { outcome: "ADMITTED", lease };
    },

    markAccepted(leaseId, ownerId) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      const lease = leases.get(leaseId);
      if (!lease) return { outcome: "UNKNOWN_LEASE", lease: null };
      const active = activeLeaseFor(lease.projectKey, lease.sessionId);
      if (active && active.leaseId !== lease.leaseId) {
        return { outcome: "REFUSED_STALE_OWNER", lease };
      }
      if (lease.ownerId !== ownerId) return { outcome: "REFUSED_STALE_OWNER", lease };
      if (lease.state === "attempted") {
        const previous = snapshot();
        const at = now();
        const accepted: ZaicodeHostExecutionLease = {
          ...lease,
          state: "accepted",
          revision: lease.revision + 1,
          acceptedAt: at,
          expiresAt: at + lease.ttlMs,
        };
        leases.set(accepted.leaseId, accepted);
        const committed = persist();
        if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
        return { outcome: "IDEMPOTENT", lease: accepted };
      }
      if (lease.state === "accepted" || lease.state === "executing") {
        return { outcome: "IDEMPOTENT", lease };
      }
      return { outcome: "ALREADY_SETTLED", lease };
    },

    markExecuting(leaseId, execution) {
      return markExecutingLease(leaseId, execution);
    },

    bindSessionExecution(request) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      let target: ZaicodeHostExecutionLease | undefined;
      let holder: ZaicodeHostExecutionLease | undefined;
      for (const lease of leases.values()) {
        if (lease.sessionId !== request.sessionId) continue;
        if (!isZaicodeHostExecutionLeaseActive(lease)) continue;
        if (lease.state === "executing") {
          if (!holder || lease.requestedAt >= holder.requestedAt) holder = lease;
          continue;
        }
        if (!target || lease.requestedAt >= target.requestedAt) target = lease;
      }
      // A live execution already owns the session: this start is either its own
      // repeat report or a foreign attempt, and neither may be adopted.
      if (holder) {
        return holder.executionId === request.executionId
          ? { outcome: "IDEMPOTENT", lease: holder }
          : { outcome: "REFUSED_EXECUTING", lease: holder };
      }
      if (!target) return { outcome: "NO_MATCHING_EXECUTION", lease: null };
      if (target.executionId === request.executionId) {
        return { outcome: "IDEMPOTENT", lease: target };
      }
      return markExecutingLease(target.leaseId, {
        executionId: request.executionId,
        fencingToken: request.fencingToken,
        ownerId: request.ownerId,
      });
    },

    settle(leaseId) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      const lease = leases.get(leaseId);
      if (!lease) return { outcome: "UNKNOWN_LEASE", lease: null };
      if (!isZaicodeHostExecutionLeaseActive(lease)) {
        return { outcome: "ALREADY_SETTLED", lease };
      }
      const previous = snapshot();
      const settled: ZaicodeHostExecutionLease = {
        ...lease,
        state: "terminal",
        revision: lease.revision + 1,
        settledAt: now(),
        releaseRequested: false,
      };
      leases.set(settled.leaseId, settled);
      const committed = persist();
      if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
      return { outcome: "SETTLED", lease: settled };
    },

    settleByOwner(leaseId, ownerId) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      const lease = leases.get(leaseId);
      if (!lease) return { outcome: "UNKNOWN_LEASE", lease: null };
      if (lease.ownerId !== ownerId) return { outcome: "REFUSED_STALE_OWNER", lease };
      const active = activeLeaseFor(lease.projectKey, lease.sessionId);
      if (active && active.leaseId !== lease.leaseId) {
        return { outcome: "REFUSED_STALE_OWNER", lease };
      }
      if (!isZaicodeHostExecutionLeaseActive(lease)) {
        return { outcome: "ALREADY_SETTLED", lease };
      }
      const previous = snapshot();
      const settled: ZaicodeHostExecutionLease = {
        ...lease,
        state: "terminal",
        revision: lease.revision + 1,
        settledAt: now(),
        releaseRequested: false,
      };
      leases.set(settled.leaseId, settled);
      const committed = persist();
      if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
      return { outcome: "SETTLED", lease: settled };
    },

    settleActiveForSession(sessionId, reason) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      let target: ZaicodeHostExecutionLease | undefined;
      for (const lease of leases.values()) {
        if (lease.sessionId !== sessionId) continue;
        if (!isZaicodeHostExecutionLeaseActive(lease)) continue;
        if (!target || lease.requestedAt >= target.requestedAt) target = lease;
      }
      if (!target) return { outcome: "ALREADY_SETTLED", lease: null };
      const previous = snapshot();
      const settled: ZaicodeHostExecutionLease = {
        ...target,
        state: "terminal",
        revision: target.revision + 1,
        settledAt: now(),
        releaseRequested: false,
      };
      leases.set(settled.leaseId, settled);
      const committed = persist();
      if (!committed.ok) return rejectNonDurable(previous, target, committed.committed);
      logger?.warn("[zaicode] host execution lease settled by execution lifecycle", {
        sessionId,
        leaseId: settled.leaseId,
        reason,
      });
      return { outcome: "SETTLED", lease: settled };
    },

    recoverLostExecutions(request) {
      if (!usable()) return { recovered: [], refused: true };
      const at = request.at ?? now();
      const isLive = request.isExecutionLive ?? (() => false);
      const eligible: ZaicodeHostExecutionLease[] = [];
      for (const lease of leases.values()) {
        if (lease.state !== "executing") continue;
        // A live execution is never overridden by expiry: only a lost terminal
        // is recovered, and the caller's registry is the authority on "live".
        if (lease.executionId && isLive(lease.executionId)) continue;
        if (at < lease.expiresAt) continue;
        eligible.push(lease);
      }
      if (eligible.length === 0) return { recovered: [], refused: false };
      const previous = snapshot();
      const recovered: ZaicodeHostExecutionLease[] = [];
      for (const lease of eligible) {
        const settled: ZaicodeHostExecutionLease = {
          ...lease,
          state: "terminal",
          revision: lease.revision + 1,
          settledAt: at,
          releaseRequested: false,
          // The binding stays as the audit fact of the attempt this recovery
          // closed; an execution may not reuse it to settle a newer lease.
        };
        leases.set(settled.leaseId, settled);
        recovered.push(settled);
      }
      const committed = persist();
      if (!committed.ok) {
        restore(previous);
        return { recovered: [], refused: true };
      }
      logger?.warn("[zaicode] host execution lease recovered after a lost terminal", {
        count: recovered.length,
        sessions: recovered.map((lease) => lease.sessionId),
        projectKeys: [...new Set(recovered.map((lease) => lease.projectKey))],
      });
      return { recovered, refused: false };
    },

    settleExecution(request: ZaicodeHostExecutionSettlementRequest) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      // Exact match first: only a lease that was bound to this execution when
      // the Host reported it running may be settled by it.
      const bound = [...leases.values()].filter(
        (lease) => lease.executionId === request.executionId,
      );
      if (bound.length === 0) {
        // An unbound terminal is not authority over any lease: it settles
        // nothing and is reported instead of silently succeeding.
        return { outcome: "NO_MATCHING_EXECUTION", lease: null };
      }
      const live = bound.filter((lease) => isZaicodeHostExecutionLeaseActive(lease));
      if (live.length === 0) {
        const newest = bound.reduce((latest, lease) =>
          lease.requestedAt >= latest.requestedAt ? lease : latest,
        );
        // A superseded attempt's lease stays an audit fact. If another live
        // lease owns this episode, the stale terminal must not touch it.
        const successor = activeLeaseFor(newest.projectKey, newest.sessionId);
        return { outcome: successor ? "REFUSED_STALE_OWNER" : "ALREADY_SETTLED", lease: successor ?? newest };
      }
      const target = live.reduce((latest, lease) =>
        lease.requestedAt >= latest.requestedAt ? lease : latest,
      );
      if (request.leaseId && request.leaseId !== target.leaseId) {
        return { outcome: "REFUSED_STALE_OWNER", lease: target };
      }
      if (
        (request.projectKey && request.projectKey !== target.projectKey) ||
        target.sessionId !== request.sessionId ||
        target.executionFencingToken !== request.fencingToken
      ) {
        return { outcome: "REFUSED_STALE_OWNER", lease: target };
      }
      if (target.executionOwnerId && target.executionOwnerId !== request.ownerId) {
        return { outcome: "REFUSED_STALE_OWNER", lease: target };
      }
      const previous = snapshot();
      const settled: ZaicodeHostExecutionLease = {
        ...target,
        state: "terminal",
        revision: target.revision + 1,
        settledAt: now(),
        releaseRequested: false,
        // The binding stays on the settled record as the audit fact of which
        // execution closed it, so a duplicate terminal is answered
        // ALREADY_SETTLED instead of a misleading NO_MATCHING_EXECUTION.
      };
      leases.set(settled.leaseId, settled);
      const committed = persist();
      if (!committed.ok) return rejectNonDurable(previous, target, committed.committed);
      logger?.warn("[zaicode] host execution lease settled by execution", {
        sessionId: settled.sessionId,
        projectKey: settled.projectKey,
        leaseId: settled.leaseId,
        executionId: request.executionId,
      });
      return { outcome: "SETTLED", lease: settled };
    },

    reconcileOwner(ownerId, reason) {
      load();
      const reconciled: ZaicodeHostExecutionLease[] = [];
      if (status === "unavailable") return reconciled;
      const previous = snapshot();
      const at = now();
      for (const lease of leases.values()) {
        if (lease.ownerId !== ownerId) continue;
        if (!isZaicodeHostExecutionLeaseActive(lease)) continue;
        reconciled.push(retire(lease, at));
      }
      if (reconciled.length === 0) return reconciled;
      const committed = persist();
      if (!committed.ok) {
        restore(previous);
        logger?.warn("[zaicode] host execution leases could not be reconciled durably", {
          ownerId,
          reason,
          error: committed.error,
        });
        return [];
      }
      logger?.warn("[zaicode] host execution leases reconciled after owner loss", {
        ownerId,
        reason,
        count: reconciled.length,
      });
      return reconciled;
    },

    release(leaseId, ownerId) {
      if (!usable()) return REFUSED_STATE_UNAVAILABLE;
      const lease = leases.get(leaseId);
      if (!lease) return { outcome: "UNKNOWN_LEASE", lease: null };
      const active = activeLeaseFor(lease.projectKey, lease.sessionId);
      if (active && active.leaseId !== lease.leaseId) {
        // A replaced owner must never delete the newer owner's lease.
        return { outcome: "REFUSED_STALE_OWNER", lease };
      }
      if (lease.ownerId !== ownerId) return { outcome: "REFUSED_STALE_OWNER", lease };
      if (lease.state === "executing") {
        // A returned send acknowledgement is not proof that Host execution
        // finished; keep ownership and let the Host settle it.
        const previous = snapshot();
        const deferred: ZaicodeHostExecutionLease = {
          ...lease,
          revision: lease.revision + 1,
          releaseRequested: true,
        };
        leases.set(deferred.leaseId, deferred);
        const committed = persist();
        if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
        return { outcome: "RELEASE_DEFERRED", lease: deferred };
      }
      if (!isZaicodeHostExecutionLeaseActive(lease)) {
        return { outcome: "ALREADY_SETTLED", lease };
      }
      const previous = snapshot();
      const released: ZaicodeHostExecutionLease = {
        ...lease,
        state: "released",
        revision: lease.revision + 1,
        settledAt: now(),
        releaseRequested: true,
      };
      leases.set(released.leaseId, released);
      const committed = persist();
      if (!committed.ok) return rejectNonDurable(previous, lease, committed.committed);
      return { outcome: "RELEASED", lease: released };
    },

    status() {
      load();
      return stateInfo();
    },

    recover(recovery) {
      load();
      if (status !== "unavailable") return stateInfo();
      if (recovery.quarantine !== true) {
        logger?.warn("[zaicode] host execution lease recovery refused without quarantine", {
          filePath: options.filePath,
          reason: recovery.reason,
        });
        return stateInfo();
      }
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
      const target = `${options.filePath}.corrupt-${stamp}`;
      try {
        if (io.exists(options.filePath)) io.rename(options.filePath, target);
      } catch (error) {
        markUnavailable("host execution lease state could not be quarantined", error);
        return stateInfo();
      }
      leases.clear();
      loaded = false;
      quarantinedFile = target;
      lastError = null;
      status = "absent";
      logger?.warn("[zaicode] host execution lease state quarantined; starting empty", {
        filePath: options.filePath,
        quarantinedFile: target,
        reason: recovery.reason,
      });
      load();
      return stateInfo();
    },

    list() {
      load();
      return [...leases.values()];
    },

    get(leaseId) {
      load();
      return leases.get(leaseId);
    },
  };
}
