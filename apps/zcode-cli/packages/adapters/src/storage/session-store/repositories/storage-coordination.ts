import { beginImmediateWithRetry } from "../sqlite-busy-retry.js";import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const SCOPE_GLOBAL = "global";
export const SCOPE_ID_DEFAULT = "default";
export const NAMESPACE_STORAGE = "storage";
const KEY_LEASE = "coordinator_lease";
const ACTIVITY_KEY_PREFIX = "process_activity_";
const pendingReleases = new WeakMap<DatabaseSync, Map<string, CoordinatorLease>>();

/** Default maintenance lease lifetime; a bounded pass or VACUUM must renew to exceed it. */
export const DEFAULT_COORDINATOR_LEASE_TTL_MS = 10 * 60 * 1000;
/** Default freshness window a resident CLI republishes its active session IDs for. */
export const DEFAULT_PROCESS_ACTIVITY_TTL_MS = 2 * 60 * 1000;
/**
 * T-664: how long a holder keeps a lease past its TTL while its process is still
 * alive. `process.kill(pid, 0)` only proves that SOME process owns the number, so
 * a recycled PID used to make an abandoned lease look held forever. The holder is
 * already fenced once `expiresAt` passes (renew/assert refuse), so reclaiming it
 * cannot create a second writer; the window only avoids stealing from a holder
 * that is a few milliseconds late.
 */
export const COORDINATOR_LEASE_RECLAIM_GRACE_MS = 30_000;
export const COORDINATOR_LEASE_UNKNOWN = "coordinator_lease_unknown";
export const COORDINATOR_LEASE_HELD = "coordinator_lease_held";
export const SESSION_ACTIVITY_UNKNOWN = "session_activity_unknown";

/**
 * T-511 section 4: a durable maintenance lease. `token` is a fresh fencing value
 * per acquisition, so a stale holder that lost its lease can never release or
 * renew the successor's lease. The owner's PID lets a reclaim prove the previous
 * holder is actually dead instead of trusting wall-clock expiry alone.
 */
export interface CoordinatorLease {
  ownerId: string;
  token: string;
  pid: number;
  acquiredAt: number;
  expiresAt: number;
}

interface PersistedProcessActivity {
  processId: string;
  pid: number;
  sessionIds: string[];
  updatedAt: number;
  expiresAt: number;
}

function parseCoordinatorLease(value: string): CoordinatorLease {
  const parsed = JSON.parse(value) as Partial<CoordinatorLease>;
  if (
    typeof parsed.ownerId !== "string" ||
    parsed.ownerId.length === 0 ||
    typeof parsed.token !== "string" ||
    parsed.token.length === 0 ||
    typeof parsed.pid !== "number" ||
    !Number.isSafeInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.acquiredAt !== "number" ||
    !Number.isFinite(parsed.acquiredAt) ||
    typeof parsed.expiresAt !== "number" ||
    !Number.isFinite(parsed.expiresAt) ||
    parsed.expiresAt <= parsed.acquiredAt
  ) {
    throw new Error("Invalid persisted coordinator lease");
  }
  return {
    ownerId: parsed.ownerId,
    token: parsed.token,
    pid: parsed.pid,
    acquiredAt: typeof parsed.acquiredAt === "number" ? parsed.acquiredAt : 0,
    expiresAt: parsed.expiresAt,
  };
}

/** Absent row is "free"; any unreadable row is "unreadable" and must block. */
function readCoordinatorLease(
  db: DatabaseSync,
): { state: "free" } | { state: "held"; lease: CoordinatorLease } | { state: "unreadable" } {
  const row = db
    .prepare(
      `SELECT value FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
    )
    .get(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_LEASE) as
    | { value: string }
    | undefined;
  if (!row) return { state: "free" };
  try {
    return { state: "held", lease: parseCoordinatorLease(row.value) };
  } catch {
    return { state: "unreadable" };
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Whether an existing lease still blocks a contender.
 *
 * Inside the TTL the lease always holds. Past it, the lease holds only while its
 * holder process is alive AND the reclaim grace has not elapsed: after that the
 * row is abandoned even if the recorded PID was recycled by an unrelated
 * process, so durable writes recover instead of staying refused forever.
 */
function coordinatorLeaseBlocks(lease: CoordinatorLease, now: number): boolean {
  if (now < lease.expiresAt) return true;
  if (now >= lease.expiresAt + COORDINATOR_LEASE_RECLAIM_GRACE_MS) return false;
  return isProcessAlive(lease.pid);
}

export function acquireCoordinatorLease(
  db: DatabaseSync,
  ownerId: string,
  ttlMs = DEFAULT_COORDINATOR_LEASE_TTL_MS,
): CoordinatorLease | null {
  if (!ownerId.trim() || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("Invalid coordinator lease request");
  }
  retryPendingCoordinatorReleases(db);
  const now = Date.now();
  beginImmediateWithRetry(db);
  try {
    const existing = readCoordinatorLease(db);
    if (existing.state === "unreadable") throw new Error(COORDINATOR_LEASE_UNKNOWN);
    if (existing.state === "held" && coordinatorLeaseBlocks(existing.lease, now)) {
      db.exec("ROLLBACK;");
      return null;
    }

    const lease: CoordinatorLease = {
      ownerId,
      token: randomUUID(),
      pid: process.pid,
      acquiredAt: now,
      expiresAt: now + ttlMs,
    };
    writeCoordinatorLease(db, lease, now);
    db.exec("COMMIT;");
    return lease;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    throw error;
  }
}

export function writeCoordinatorLease(db: DatabaseSync, lease: CoordinatorLease, now: number): void {
  db.prepare(
    `INSERT INTO local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(scope, scope_id, namespace, key) DO UPDATE SET
       value = excluded.value,
       time_updated = excluded.time_updated`,
  ).run(
    SCOPE_GLOBAL,
    SCOPE_ID_DEFAULT,
    NAMESPACE_STORAGE,
    KEY_LEASE,
    JSON.stringify(lease),
    now,
    now,
  );
}

/**
 * Extend a lease only when the caller still owns the exact fence token. Returns
 * false when the token is stale or the lease is gone/unreadable, so a holder
 * that fell behind must re-acquire rather than continue assuming ownership.
 */
export function renewCoordinatorLease(
  db: DatabaseSync,
  lease: CoordinatorLease,
  ttlMs = DEFAULT_COORDINATOR_LEASE_TTL_MS,
): boolean {
  const now = Date.now();
  beginImmediateWithRetry(db);
  try {
    const existing = readCoordinatorLease(db);
    if (
      existing.state !== "held" || existing.lease.token !== lease.token ||
      existing.lease.ownerId !== lease.ownerId || existing.lease.pid !== process.pid ||
      now >= existing.lease.expiresAt || !Number.isSafeInteger(ttlMs) || ttlMs <= 0
    ) {
      db.exec("ROLLBACK;");
      return false;
    }
    const renewed: CoordinatorLease = { ...existing.lease, expiresAt: now + ttlMs };
    writeCoordinatorLease(db, renewed, now);
    lease.expiresAt = renewed.expiresAt;
    db.exec("COMMIT;");
    return true;
  } catch {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    return false;
  }
}

export function assertCoordinatorLease(db: DatabaseSync, lease: CoordinatorLease): void {
  const current = readCoordinatorLease(db);
  if (current.state === "unreadable") throw new Error(COORDINATOR_LEASE_UNKNOWN);
  if (current.state !== "held" || current.lease.token !== lease.token ||
    current.lease.ownerId !== lease.ownerId || current.lease.pid !== process.pid ||
    Date.now() >= current.lease.expiresAt) throw new Error(COORDINATOR_LEASE_HELD);
}

export function releaseCoordinatorLease(db: DatabaseSync, lease: CoordinatorLease): void {
  let transactionStarted = false;
  try {
    beginImmediateWithRetry(db);
    transactionStarted = true;
    const existing = readCoordinatorLease(db);
    if (existing.state === "unreadable") throw new Error(COORDINATOR_LEASE_UNKNOWN);
    // The fence token must match: a stale holder that lost ownership (expired and
    // reclaimed, or superseded) must never delete a successor's lease.
    if (existing.state === "held" && existing.lease.token === lease.token &&
      existing.lease.ownerId === lease.ownerId && existing.lease.pid === process.pid && lease.pid === process.pid) {
      db.prepare(
        `DELETE FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
      ).run(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_LEASE);
    }
    db.exec("COMMIT;");
    pendingReleases.get(db)?.delete(lease.token);
  } catch (error) {
    if (transactionStarted) { try { db.exec("ROLLBACK;"); } catch {} }
    let pending = pendingReleases.get(db);
    if (!pending) { pending = new Map(); pendingReleases.set(db, pending); }
    pending.set(lease.token, { ...lease });
    throw error;
  }
}

export function retryPendingCoordinatorReleases(db: DatabaseSync): void {
  for (const lease of pendingReleases.get(db)?.values() ?? []) releaseCoordinatorLease(db, lease);
}

/**
 * T-511 section 4: publish this process's active session IDs so a cleanup pass in
 * another CLI process can prove those sessions are in use. Rows expire; a reader
 * that finds none proves nothing, only that no cooperating process is resident.
 */
export function publishProcessActivity(
  db: DatabaseSync,
  processId: string,
  sessionIds: readonly string[],
  ttlMs = DEFAULT_PROCESS_ACTIVITY_TTL_MS,
): void {
  if (!processId.trim() || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 ||
    !sessionIds.every(id => typeof id === "string" && id.trim().length > 0)) {
    throw new Error(SESSION_ACTIVITY_UNKNOWN);
  }
  retryPendingCoordinatorReleases(db);
  const now = Date.now();
  const row: PersistedProcessActivity = {
    processId,
    pid: process.pid,
    sessionIds: [...new Set(sessionIds)],
    updatedAt: now,
    expiresAt: now + ttlMs,
  };
  beginImmediateWithRetry(db);
  try {
    const lease = readCoordinatorLease(db);
    if (lease.state === "unreadable") throw new Error(COORDINATOR_LEASE_UNKNOWN);
    if (sessionIds.length > 0 && lease.state === "held" &&
      coordinatorLeaseBlocks(lease.lease, now)) {
      throw new Error(COORDINATOR_LEASE_HELD);
    }
    db.prepare(
      `INSERT INTO local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(scope, scope_id, namespace, key) DO UPDATE SET
         value = excluded.value, time_updated = excluded.time_updated`,
    ).run(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE,
      `${ACTIVITY_KEY_PREFIX}${processId}`, JSON.stringify(row), now, now);
    db.exec("COMMIT;");
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

export function clearProcessActivity(db: DatabaseSync, processId: string): void {
  try {
    db.prepare(
      `DELETE FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
    ).run(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, `${ACTIVITY_KEY_PREFIX}${processId}`);
  } catch {
    // Failed removal conservatively protects the sessions until this process exits.
  }
}

/** Live process activity remains protective after heartbeat expiry; unreadable rows block maintenance. */
export function readActiveSessionIdsAcrossProcesses(
  db: DatabaseSync,
): Set<string> {
  const result = new Set<string>();
  let rows: Array<{ key: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT key, value FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key LIKE ?`,
      )
      .all(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, `${ACTIVITY_KEY_PREFIX}%`) as Array<{
      key: string;
      value: string;
    }>;
  } catch (cause) {
    throw new Error(SESSION_ACTIVITY_UNKNOWN, { cause });
  }

  for (const row of rows) {
    let activity: PersistedProcessActivity;
    try {
      const parsed = JSON.parse(row.value) as Partial<PersistedProcessActivity>;
      if (
        !parsed || typeof parsed.processId !== "string" ||
        row.key !== `${ACTIVITY_KEY_PREFIX}${parsed.processId}` ||
        !Number.isSafeInteger(parsed.pid) || Number(parsed.pid) <= 0 ||
        typeof parsed.updatedAt !== "number" || !Number.isFinite(parsed.updatedAt) ||
        typeof parsed.expiresAt !== "number" || !Number.isFinite(parsed.expiresAt) ||
        parsed.expiresAt <= parsed.updatedAt || !Array.isArray(parsed.sessionIds) ||
        !parsed.sessionIds.every(id => typeof id === "string" && id.trim().length > 0)
      ) throw new Error("Invalid persisted process activity");
      activity = parsed as PersistedProcessActivity;
    } catch (cause) {
      throw new Error(SESSION_ACTIVITY_UNKNOWN, { cause });
    }
    // A stalled event loop can miss a heartbeat while still holding live resources.
    if (!isProcessAlive(activity.pid)) continue;
    for (const id of activity.sessionIds) result.add(id);
  }
  return result;
}
