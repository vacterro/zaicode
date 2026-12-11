import { beginImmediateWithRetry } from "../sqlite-busy-retry.js";import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { StorageCleanupPassResult, StorageOptimizeResult } from "@zcode/shared";
import {
  SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, DEFAULT_COORDINATOR_LEASE_TTL_MS,
  COORDINATOR_LEASE_HELD, acquireCoordinatorLease, assertCoordinatorLease, renewCoordinatorLease,
  releaseCoordinatorLease, retryPendingCoordinatorReleases, writeCoordinatorLease, readActiveSessionIdsAcrossProcesses, type CoordinatorLease,
} from "./storage-coordination.js";
import { checkSessionCleanupEligibility } from "./storage-eligibility.js";
import { writeSessionTrash, purgeSessionTrash } from "./session-trash.js";
import {
  STORAGE_RETENTION_NEVER, MAX_SCAN_DURATION_MS, MAX_STATS_ELIGIBILITY_SCAN,
  readStorageRetentionConfig, readPinnedSessionIds, writeStorageCleanupStats, getFileStats,
  readAvailableBytes, hasActiveStorageWork,
} from "./storage-retention-policy.js";
export {
  DEFAULT_COORDINATOR_LEASE_TTL_MS, DEFAULT_PROCESS_ACTIVITY_TTL_MS, COORDINATOR_LEASE_HELD,
  COORDINATOR_LEASE_UNKNOWN, SESSION_ACTIVITY_UNKNOWN, acquireCoordinatorLease, assertCoordinatorLease,
  renewCoordinatorLease, releaseCoordinatorLease, retryPendingCoordinatorReleases, publishProcessActivity, clearProcessActivity,
  readActiveSessionIdsAcrossProcesses, type CoordinatorLease,
} from "./storage-coordination.js";
export { checkSessionCleanupEligibility } from "./storage-eligibility.js";
export {
  DEFAULT_STORAGE_RETENTION_CONFIG, MAX_STORAGE_RETENTION_MINUTES, STORAGE_RETENTION_NEVER,
  MAX_STATS_ELIGIBILITY_SCAN, readStorageRetentionConfig, writeStorageRetentionConfig,
  readStorageCleanupStats, writeStorageCleanupStats, readPinnedSessionIds, writePinnedSessionIds,
  getFileStats, getDatabaseStorageStats, type StorageOptimizeResult,
} from "./storage-retention-policy.js";

const KEY_CURSOR = "cleanup_cursor";

export function deleteSingleSession(
  db: DatabaseSync,
  sessionId: string,
  options?: {
    force?: boolean;
    /**
     * T-658: explicit operator deletion. Admitted inputs and an active/paused
     * goal would otherwise make retention refuse (input_queued /
     * goal_active_or_paused). Resolve them INSIDE this transaction, so a
     * refusal/error rolls the cleanup back with the session still intact.
     */
    resolvePendingWork?: boolean;
    activeSessionIds?: ReadonlySet<string>;
    pinnedSessionIds?: ReadonlySet<string>;
    beforeTime?: number;
    lease?: CoordinatorLease;
    cursor?: CleanupCursor;
    forceAllEligible?: boolean;
    /**
     * Explicit Clear All: ignore the retention window and treat the pass as a
     * manual cleanup, so idle sessions deleted moments ago are removed too.
     * Eligibility (running work, pins, goals, admitted inputs) still protects
     * anything live.
     */
    purgeAllIdle?: boolean;
    /**
     * T-748: the trash snapshot's own reason. An explicit operator delete must
     * be recorded as such, so recovery never resurrects history the operator
     * asked to remove (retention reaping remains recoverable).
     */
    trashReason?: "retention" | "operator_delete" | "clear_all";
  },
): boolean {
  db.exec("PRAGMA foreign_keys = ON;");
  beginImmediateWithRetry(db);
  try {
    let beforeTime = options?.beforeTime ?? Date.now();
    if (options?.lease) {
      assertCoordinatorLease(db, options.lease);
      const config = readStorageRetentionConfig(db);
      const purgeAllIdle = options.purgeAllIdle === true;
      const refused = purgeAllIdle
        ? !config.allowManualCleanup
        : config.retentionMinutes === STORAGE_RETENTION_NEVER ||
          (options.forceAllEligible ? !config.allowManualCleanup : !config.autoCleanupEnabled);
      if (refused) throw new Error("retention_policy_changed");
      beforeTime = purgeAllIdle ? Date.now()
        : Math.min(beforeTime, Date.now() - config.retentionMinutes * 60_000);
      writeCoordinatorLease(db, { ...options.lease, expiresAt: Date.now() + DEFAULT_COORDINATOR_LEASE_TTL_MS }, Date.now());
    }
    if (options?.cursor && !writeCleanupCursor(db, options.cursor)) {
      throw new Error("cleanup_cursor_write_failed");
    }
    if (options?.resolvePendingWork) {
      // Same two effects the lifecycle used to perform BEFORE the delete, now in
      // the delete's own transaction: a refusal below rolls them back.
      const settledAt = Date.now();
      db.prepare(
        `update session_input
            set status = 'cancelled', status_reason = 'session_deleted', time_updated = ?
          where session_id = ? and status = 'admitted'`,
      ).run(settledAt, sessionId);
      db.prepare("DELETE FROM session_target WHERE session_id = ?").run(sessionId);
    }
    if (!options?.force) {
      const check = checkSessionCleanupEligibility(db, sessionId, beforeTime, {
        activeSessionIds: new Set([
          ...(options?.activeSessionIds ?? []),
          ...readActiveSessionIdsAcrossProcesses(db),
        ]),
        pinnedSessionIds: new Set([...readPinnedSessionIds(db), ...(options?.pinnedSessionIds ?? [])]),
      });
      if (check.reason?.startsWith("eligibility_unknown_")) throw new Error(check.reason);
      if (!check.eligible) {
        // T-658: an explicit deletion that resolved pending work must restore it
        // when the delete is refused. Committing here is exactly the partial
        // destruction the ticket reports.
        if (options?.resolvePendingWork) {
          db.exec("ROLLBACK;");
        } else {
          db.exec("COMMIT;");
        }
        return false;
      }
    }

    // T-744 / SRC-558: snapshot the transcript BEFORE the cascade. A failed
    // write propagates and the caller's catch rolls the delete back, so losing
    // the snapshot can never become losing the session.
    writeSessionTrash(db, sessionId, {
      reason: options?.trashReason ?? (options?.purgeAllIdle ? "clear_all" : "retention"),
    });

    // 1. Clean non-cascading historical references
    db.prepare("DELETE FROM input_history WHERE session_id = ?").run(sessionId);

    db.prepare("UPDATE dwf_actor SET session_id = NULL WHERE session_id = ?").run(sessionId);
    db.prepare("UPDATE dwf_run SET parent_session_id = NULL WHERE parent_session_id = ?").run(sessionId);
    db.prepare("UPDATE workflow_run SET parent_session_id = NULL WHERE parent_session_id = ?").run(sessionId);
    db.prepare("UPDATE workflow_activity SET child_session_id = NULL WHERE child_session_id = ?").run(sessionId);
    db.prepare("UPDATE session SET parent_id = NULL WHERE parent_id = ?").run(sessionId);
    db.prepare("DELETE FROM session_task_link WHERE child_session_id = ?").run(sessionId);
    db.prepare("UPDATE session_task_link SET parent_session_id = NULL WHERE parent_session_id = ?").run(sessionId);

    // 6. Delete root session record — ON DELETE CASCADE purges:
    // message, part, todo, session_entry, session_target, model_usage, turn_usage, tool_usage, session_input
    const res = db.prepare("DELETE FROM session WHERE id = ?").run(sessionId);
    db.exec("COMMIT;");
    return Number(res.changes) > 0;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {}
    throw error;
  }
}

export function checkpointWal(
  db: DatabaseSync,
  mode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "PASSIVE",
): { busy: number; log: number; checkpointed: number } {
  const row = db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
    | { busy: number; log: number; checkpointed: number }
    | undefined;
  if (!row || !Number.isSafeInteger(row.busy) || row.busy < 0 ||
    !Number.isSafeInteger(row.log) || row.log < -1 ||
    !Number.isSafeInteger(row.checkpointed) || row.checkpointed < -1) {
    throw new Error("wal_checkpoint_invalid_result");
  }
  return row;
}

interface CleanupCursor {
  timeUpdated: number;
  id: string;
}

function readCleanupCursor(db: DatabaseSync): CleanupCursor | null {
  try {
    const row = db
      .prepare(
        `SELECT value FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
      )
      .get(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_CURSOR) as
      | { value: string }
      | undefined;
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value) as Partial<CleanupCursor>;
    if (typeof parsed.timeUpdated === "number" && Number.isSafeInteger(parsed.timeUpdated) && parsed.timeUpdated >= 0 &&
      typeof parsed.id === "string" && parsed.id.trim().length > 0) {
      return { timeUpdated: parsed.timeUpdated, id: parsed.id };
    }
    return null;
  } catch {
    return null;
  }
}

/**

 * T-511 section 7: cursor persistence failure must be observable, not silent. A
 * cursor that cannot be written only costs a restart from the beginning, but the
 * caller has to be able to see that the pass is not making durable progress.
 */
function writeCleanupCursor(db: DatabaseSync, cursor: CleanupCursor | null): boolean {
  try {
    if (!cursor) {
      db.prepare(
        `DELETE FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
      ).run(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_CURSOR);
      return true;
    }
    const now = Date.now();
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
      KEY_CURSOR,
      JSON.stringify(cursor),
      now,
      now,
    );
    return true;
  } catch {
    return false;
  }
}

export function executeCleanupPass(
  db: DatabaseSync,
  dbPath: string,
  options?: Parameters<typeof executeLeasedCleanupPass>[2],
): StorageCleanupPassResult {
  let lease: CoordinatorLease | null = null;
  const started = Date.now();
  let result: StorageCleanupPassResult = {
    deletedSessions: 0, remainingEligible: 0, remainingEligibleKnown: false,
    preservedActive: 0, durationMs: 0, status: "failed",
  };
  try {
    retryPendingCoordinatorReleases(db);
    const config = readStorageRetentionConfig(db);
    const manual = options?.forceAllEligible === true || options?.purgeAllIdle === true;
    if (config.retentionMinutes === STORAGE_RETENTION_NEVER && options?.purgeAllIdle !== true) {
      return { deletedSessions: 0, remainingEligible: 0, preservedActive: 0, durationMs: 0, status: "disabled" };
    }
    if ((!config.autoCleanupEnabled && !manual) || (manual && !config.allowManualCleanup)) {
      return { deletedSessions: 0, remainingEligible: 0, preservedActive: 0, durationMs: 0, status: "disabled" };
    }
    lease = options?.lease ?? acquireCoordinatorLease(db, `cleanup_${process.pid}_${randomUUID()}`);
    if (!lease) {
      // T-553: a foreign owner holds the live maintenance lease; name it instead
      // of leaving the caller to read "skipped" as protected work of its own.
      return { ...result, status: "skipped_active_work", reason: "foreign_lease" };
    }
    assertCoordinatorLease(db, lease);
    result = executeLeasedCleanupPass(db, dbPath, { ...options, lease });
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (lease && !options?.lease) {
      try { releaseCoordinatorLease(db, lease); }
      catch (error) {
        result.status = "failed";
        result.error = [result.error, error instanceof Error ? error.message : String(error)].filter(Boolean).join("; ");
      }
    }
  }
  result.durationMs = Date.now() - started;
  writeStorageCleanupStats(db, {
    lastCleanupTime: Date.now(), lastCleanupDeletedSessions: result.deletedSessions,
    lastCleanupReclaimedBytes: result.reclaimedBytes, lastCleanupDurationMs: result.durationMs,
    lastCleanupStatus: result.status,
  });
  return result;
}

function executeLeasedCleanupPass(
  db: DatabaseSync,
  dbPath: string,
  options?: {
    beforeTime?: number;
    activeSessionIds?: readonly string[];
    pinnedSessionIds?: readonly string[];
    batchSize?: number;
    forceAllEligible?: boolean;
    purgeAllIdle?: boolean;
    maxExaminedCandidates?: number;
    lease?: CoordinatorLease;
  },
): StorageCleanupPassResult {
  const startTime = Date.now();
  const deadline = performance.now() + MAX_SCAN_DURATION_MS;
  let deletedSessions = 0;
  let preservedActive = 0;
  let cursorPersisted = true;
  let beforeBytes: number | undefined;
  try { beforeBytes = getFileStats(dbPath).totalSizeBytes; } catch { /* Unknown measurement stays absent. */ }
  try { purgeSessionTrash(db); } catch { /* trash pruning never blocks the cleanup pass */ }
  try {
    const config = readStorageRetentionConfig(db);
    const beforeTime = options?.purgeAllIdle
      ? startTime
      : Math.min(options?.beforeTime ?? Infinity, startTime - config.retentionMinutes * 60_000);
    const pageSize = Math.min(500, options?.batchSize ?? 50);
    const maxExamined = Math.min(2000, options?.maxExaminedCandidates ?? 2000);
    if (!Number.isFinite(beforeTime) || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
      !Number.isSafeInteger(maxExamined) || maxExamined < 1) throw new Error("Invalid cleanup bounds");
    const activeSet = new Set([...(options?.activeSessionIds ?? []), ...readActiveSessionIdsAcrossProcesses(db)]);
    const pinnedSet = new Set([...readPinnedSessionIds(db), ...(options?.pinnedSessionIds ?? [])]);
    let cursor = readCleanupCursor(db);
    let examined = 0;
    let exhausted = false;
    while (examined < maxExamined && performance.now() < deadline) {
      const limit = Math.min(pageSize, maxExamined - examined);
      const rows = (cursor
        ? db.prepare(`SELECT id, time_updated FROM session WHERE time_updated <= ?
            AND (time_updated, id) > (?, ?)
            ORDER BY time_updated, id LIMIT ?`)
            .all(beforeTime, cursor.timeUpdated, cursor.id, limit)
        : db.prepare(`SELECT id, time_updated FROM session WHERE time_updated <= ?
            ORDER BY time_updated, id LIMIT ?`).all(beforeTime, limit)) as
          Array<{ id: string; time_updated: number }>;
      for (const candidate of rows) {
        if (performance.now() >= deadline) break;
        const next = { timeUpdated: candidate.time_updated, id: candidate.id };
        const check = checkSessionCleanupEligibility(db, candidate.id, beforeTime, {
          activeSessionIds: activeSet, pinnedSessionIds: pinnedSet,
        });
        if (check.reason?.startsWith("eligibility_unknown_")) throw new Error(check.reason);
        // A read-only rejection can wait for wraparound; deletion rechecks under
        // its write lock. An explicit Clear All resolves its own queued inputs
        // and goals inside that same transaction, so a read-only refusal is not
        // final for it: attempt the authoritative delete under the write lock.
        const purgeAllIdle = options?.purgeAllIdle === true;
        const deleted = (check.eligible || purgeAllIdle) && deleteSingleSession(db, candidate.id, {
          beforeTime, activeSessionIds: activeSet, pinnedSessionIds: pinnedSet,
          lease: options?.lease, cursor: next, forceAllEligible: options?.forceAllEligible,
          purgeAllIdle, resolvePendingWork: purgeAllIdle,
        });
        cursor = next;
        examined++;
        if (deleted) deletedSessions++;
        else preservedActive++;
      }
      if (performance.now() >= deadline) break;
      if (rows.length < limit) {
        exhausted = true;
        break;
      }
    }
    if (!exhausted && cursor) {
      exhausted = !db.prepare(`SELECT 1 FROM session WHERE time_updated <= ?
        AND (time_updated, id) > (?, ?) LIMIT 1`)
        .get(beforeTime, cursor.timeUpdated, cursor.id);
    }
    if (exhausted || examined > 0) {
      beginImmediateWithRetry(db);
      try {
        if (options?.lease) assertCoordinatorLease(db, options.lease);
        cursorPersisted = writeCleanupCursor(db, exhausted ? null : cursor);
        if (!cursorPersisted) throw new Error("cleanup_cursor_write_failed");
        db.exec("COMMIT;");
      } catch (error) {
        db.exec("ROLLBACK;");
        throw error;
      }
    }
    let remainingEligible = 0;
    let remainingEligibleKnown = false;
    if (exhausted) {
      const rows = db.prepare("SELECT id FROM session WHERE time_updated <= ? ORDER BY time_updated, id LIMIT ?")
        .all(beforeTime, MAX_STATS_ELIGIBILITY_SCAN + 1) as Array<{ id: string }>;
      remainingEligibleKnown = rows.length <= MAX_STATS_ELIGIBILITY_SCAN;
      for (const row of rows.slice(0, MAX_STATS_ELIGIBILITY_SCAN)) {
        if (performance.now() >= deadline) { remainingEligibleKnown = false; break; }
        const check = checkSessionCleanupEligibility(db, row.id, beforeTime, {
          activeSessionIds: activeSet, pinnedSessionIds: pinnedSet,
        });
        if (check.reason?.startsWith("eligibility_unknown_")) throw new Error(check.reason);
        if (check.eligible) remainingEligible++;
      }
    }
    let reclaimedBytes: number | undefined;
    if (beforeBytes !== undefined) {
      try { reclaimedBytes = Math.max(0, beforeBytes - getFileStats(dbPath).totalSizeBytes); }
      catch { /* Logical deletion does not establish filesystem reclamation. */ }
    }
    const durationMs = Date.now() - startTime;
    return { deletedSessions, remainingEligible, remainingEligibleKnown, cursorPersisted,
      preservedActive, reclaimedBytes, durationMs, status: "completed" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { deletedSessions, remainingEligible: 0, remainingEligibleKnown: false,
      cursorPersisted: cursorPersisted && message !== "cleanup_cursor_write_failed",
      preservedActive, durationMs: Date.now() - startTime, status: "failed", error: message };
  }
}


/**
 * T-511 sections 4+6: VACUUM is destructive-adjacent maintenance and must hold
 * the same durable lease as a cleanup pass. A TRUNCATE checkpoint that reports
 * busy is a normal returned result, not a thrown error, so the old
 * try/catch fallback never fired; we record the busy count instead of
 * pretending the WAL was fully checkpointed, and never claim reclamation that
 * did not physically happen.
 */
export function optimizeDatabase(
  db: DatabaseSync,
  dbPath: string,
  options?: { lease?: CoordinatorLease; force?: boolean },
): StorageOptimizeResult {
  const beforeBytes = getFileStats(dbPath).totalSizeBytes;
  const lease = options?.lease ?? acquireCoordinatorLease(db, `optimize_${process.pid}_${randomUUID()}`);
  if (!lease) throw new Error(COORDINATOR_LEASE_HELD);
  let result: StorageOptimizeResult;
  let operationFailed = false;
  try {
    assertCoordinatorLease(db, lease);
    result = optimizeLeasedDatabase(db, dbPath, lease, options?.force === true);
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    if (!options?.lease) {
      try { releaseCoordinatorLease(db, lease); }
      catch (error) { if (!operationFailed) throw error; }
    }
  }
  const afterBytes = getFileStats(dbPath).totalSizeBytes;
  return { ...result, beforeBytes, afterBytes, reclaimedBytes: result.vacuumed
    ? Math.max(0, beforeBytes - afterBytes) : 0 };
}

function optimizeLeasedDatabase(
  db: DatabaseSync,
  dbPath: string,
  lease: CoordinatorLease,
  force: boolean,
): StorageOptimizeResult {
  const beforeBytes = getFileStats(dbPath).totalSizeBytes;
  if (!renewCoordinatorLease(db, lease)) throw new Error(COORDINATOR_LEASE_HELD);
  const deferred = { beforeBytes, afterBytes: beforeBytes, reclaimedBytes: 0, vacuumed: false, walBusy: 0 };
  // An explicit Clear All has already stopped its sessions; refusing to
  // compact while any window merely holds an idle session is why the file
  // never shrank. `force` is that operator decision, not an automatic pass.
  if (!force && hasActiveStorageWork(db)) return { ...deferred, reason: "active_work" };
  // VACUUM builds a complete temporary copy before swapping it in, so the
  // operation needs roughly the live database size in free space. Refuse up
  // front instead of failing with SQLITE_FULL halfway through; an unknown
  // measurement proceeds and lets SQLite report its own failure.
  const availableBytes = readAvailableBytes(dbPath);
  if (availableBytes !== undefined && availableBytes < beforeBytes + 64 * 1024 * 1024) {
    return { ...deferred, reason: "insufficient_space" };
  }
  const checkpoint = checkpointWal(db, "TRUNCATE");
  if (checkpoint.busy > 0) return { ...deferred, walBusy: checkpoint.busy, reason: "wal_busy" };
  assertCoordinatorLease(db, lease);
  db.exec("VACUUM;");
  const finalCheckpoint = checkpointWal(db, "TRUNCATE");
  const afterBytes = getFileStats(dbPath).totalSizeBytes;
  return {
    beforeBytes, afterBytes, reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    vacuumed: true, walBusy: finalCheckpoint.busy,
  };
}
