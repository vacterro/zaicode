import { beginImmediateWithRetry } from "../sqlite-busy-retry.js";import { statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import type { DatabaseSync } from "node:sqlite";
import type { DatabaseStorageStats, StorageCleanupStats, StorageRetentionConfig } from "@zcode/contracts";
import {
  DEFAULT_STORAGE_RETENTION_CONFIG, MAX_STORAGE_RETENTION_MINUTES, STORAGE_RETENTION_NEVER,
  zcodeStorageConfigUpdateSchema, zcodeStorageRetentionConfigSchema,
  type StorageOptimizeResult,
} from "@zcode/shared";
export { DEFAULT_STORAGE_RETENTION_CONFIG, MAX_STORAGE_RETENTION_MINUTES, STORAGE_RETENTION_NEVER };
export type { StorageOptimizeResult };
import { SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, readActiveSessionIdsAcrossProcesses } from "./storage-coordination.js";
import { checkSessionCleanupEligibility, RECOVERABLE_DWF_PREDICATE } from "./storage-eligibility.js";

const KEY_CONFIG = "retention_config";
const KEY_STATS = "cleanup_stats";
const KEY_PINNED = "pinned_sessions";
/** Upper bound on the sessions one statistics scan inspects before reporting an unknown remainder. */
export const MAX_STATS_ELIGIBILITY_SCAN = 2000;
// ponytail: 250 ms bounds work between SQLite statements; interruptible statements need a worker.
export const MAX_SCAN_DURATION_MS = 250;

export function readStorageRetentionConfig(db: DatabaseSync): StorageRetentionConfig {
  try {
    const row = db
      .prepare(
        `SELECT value FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
      )
      .get(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_CONFIG) as
      | { value: string }
      | undefined;

    if (!row) {
      return { ...DEFAULT_STORAGE_RETENTION_CONFIG };
    }

    const parsed = zcodeStorageConfigUpdateSchema.parse(JSON.parse(row.value));
    return zcodeStorageRetentionConfigSchema.parse({ ...DEFAULT_STORAGE_RETENTION_CONFIG, ...parsed });
  } catch {
    // T-511: an unreadable persisted config must never re-enable destructive cleanup.
    return { ...DEFAULT_STORAGE_RETENTION_CONFIG, autoCleanupEnabled: false, retentionMinutes: STORAGE_RETENTION_NEVER, allowManualCleanup: false };
  }
}

export function writeStorageRetentionConfig(
  db: DatabaseSync,
  configUpdate: Partial<StorageRetentionConfig>,
): StorageRetentionConfig {
  const update = zcodeStorageConfigUpdateSchema.parse(configUpdate);
  beginImmediateWithRetry(db);
  try {
    const current = readStorageRetentionConfig(db);
    const next = zcodeStorageRetentionConfigSchema.parse({ ...current, ...update });
    const now = Date.now();
    db.prepare(
      `INSERT INTO local_setting (scope, scope_id, namespace, key, value, schema_version, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(scope, scope_id, namespace, key) DO UPDATE SET
         value = excluded.value,
         time_updated = excluded.time_updated`,
    ).run(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_CONFIG, JSON.stringify(next), now, now);
    db.exec("COMMIT;");
    return next;
  } catch (error) {
    try { db.exec("ROLLBACK;"); } catch {}
    throw error;
  }
}

export function readStorageCleanupStats(db: DatabaseSync): StorageCleanupStats {
  try {
    const row = db
      .prepare(
        `SELECT value FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
      )
      .get(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_STATS) as
      | { value: string }
      | undefined;

    if (!row?.value) return {};
    return JSON.parse(row.value) as StorageCleanupStats;
  } catch {
    return {};
  }
}

export function writeStorageCleanupStats(db: DatabaseSync, stats: StorageCleanupStats): void {
  const now = Date.now();
  try {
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
      KEY_STATS,
      JSON.stringify(stats),
      now,
      now,
    );
  } catch {
    // Non-fatal if writing stats fails
  }
}

export function readPinnedSessionIds(db: DatabaseSync): string[] {
  try {
    const row = db
      .prepare(
        `SELECT value FROM local_setting WHERE scope = ? AND scope_id = ? AND namespace = ? AND key = ?`,
      )
      .get(SCOPE_GLOBAL, SCOPE_ID_DEFAULT, NAMESPACE_STORAGE, KEY_PINNED) as
      | { value: string }
      | undefined;

    if (!row) return [];
    const parsed: unknown = JSON.parse(row.value);
    if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string" && id.trim().length > 0)) {
      throw new Error("Invalid persisted pin list");
    }
    return parsed;
  } catch (cause) {
    throw new Error("pinned_sessions_unknown", { cause });
  }
}

export function writePinnedSessionIds(db: DatabaseSync, sessionIds: readonly string[]): void {
  const now = Date.now();
  const unique = [...new Set(sessionIds)];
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
    KEY_PINNED,
    JSON.stringify(unique),
    now,
    now,
  );
}

export function getFileStats(dbPath: string): {
  dbSizeBytes: number;
  walSizeBytes: number;
  shmSizeBytes: number;
  totalSizeBytes: number;
} {
  const dbSizeBytes = statSync(dbPath).size;
  const sidecarSize = (path: string): number => {
    try {
      return statSync(path).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
  };
  const walSizeBytes = sidecarSize(`${dbPath}-wal`);
  const shmSizeBytes = sidecarSize(`${dbPath}-shm`);

  return {
    dbSizeBytes,
    walSizeBytes,
    shmSizeBytes,
    totalSizeBytes: dbSizeBytes + walSizeBytes + shmSizeBytes,
  };
}

/**
 * Free bytes on the volume that holds the store. VACUUM needs roughly one
 * database copy of scratch space; an unmeasurable volume returns undefined so
 * the caller lets SQLite report its own failure instead of inventing a refusal.
 */
export function readAvailableBytes(dbPath: string): number | undefined {
  try {
    const stats = statfsSync(dirname(dbPath));
    const available = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(available) && available >= 0 ? available : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Work that makes automatic VACUUM unsafe/impolite: a live host session or any
 * executing unit that still expects fast database access. An explicit
 * operator-forced compaction skips this guard by decision, not by accident.
 */
export function hasActiveStorageWork(db: DatabaseSync): boolean {
  if (readActiveSessionIdsAcrossProcesses(db).size > 0) return true;
  for (const [table, predicate] of [
    ["model_usage", "status = 'running'"], ["turn_usage", "status = 'running'"],
    ["tool_usage", "status = 'running'"], ["session_input", "status = 'admitted'"],
    ["session_target", "status IN ('active', 'paused', 'budget_limited')"],
    ["workflow_run", "status IN ('pending', 'running', 'paused')"],
    ["workflow_activity", "status IN ('queued', 'running')"],
    ["dwf_run r", `(${RECOVERABLE_DWF_PREDICATE})`],
    ["session_entry", "type = 'v4/shared_context_import' AND json_extract(data, '$.status') IN ('pending', 'reserved')"],
  ]) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE ${predicate} LIMIT 1`).get()) return true;
  }
  return false;
}

export function getDatabaseStorageStats(
  db: DatabaseSync,
  dbPath: string,
  activeSessionIds?: readonly string[],
): DatabaseStorageStats {
  const fileStats = getFileStats(dbPath);

  const pageSize = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  const pageCount = Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count);
  const freelistCount = Number((db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
  const reclaimableBytes = freelistCount * pageSize;
  const totalSessions = Number((db.prepare("SELECT count(*) as count FROM session").get() as { count: number }).count);

  const config = readStorageRetentionConfig(db);
  const retentionMs = config.retentionMinutes * 60 * 1000;
  const beforeTime = Date.now() - retentionMs;

  const activeSet = new Set([
    ...(activeSessionIds ?? []),
    ...readActiveSessionIdsAcrossProcesses(db),
  ]);
  const pinnedSet = new Set(readPinnedSessionIds(db));

  // T-511: Never mode has no age-eligible session; counting with a zero window
  // would report the whole database as reclaimable.
  let eligibleSessions = 0;
  let eligibleSessionsKnown = true;
  if (config.retentionMinutes !== STORAGE_RETENTION_NEVER) {
    const deadline = performance.now() + MAX_SCAN_DURATION_MS;
    try {
    // T-511 section 7: bound the scan so a huge legacy database cannot block the
    // caller with an unbounded synchronous walk; report the count as partial
    // rather than silently under-reporting eligible sessions as zero remainder.
    const rows = db
      .prepare(`SELECT id FROM session WHERE time_updated <= ? ORDER BY time_updated, id LIMIT ?`)
      .all(beforeTime, MAX_STATS_ELIGIBILITY_SCAN + 1) as Array<{ id: string }>;

    if (rows.length > MAX_STATS_ELIGIBILITY_SCAN) {
      eligibleSessionsKnown = false;
    }

    for (const row of rows.slice(0, MAX_STATS_ELIGIBILITY_SCAN)) {
      if (performance.now() >= deadline) { eligibleSessionsKnown = false; break; }
      const eligibility = checkSessionCleanupEligibility(db, row.id, beforeTime, {
        activeSessionIds: activeSet,
        pinnedSessionIds: pinnedSet,
      });
      if (eligibility.eligible) eligibleSessions++;
      if (eligibility.reason?.startsWith("eligibility_unknown_")) eligibleSessionsKnown = false;
    }
    } catch {
      eligibleSessionsKnown = false;
    }
  }

  const activeOrProtectedSessions = Math.max(0, totalSessions - eligibleSessions);

  return {
    dbPath,
    dbSizeBytes: fileStats.dbSizeBytes,
    walSizeBytes: fileStats.walSizeBytes,
    shmSizeBytes: fileStats.shmSizeBytes,
    totalSizeBytes: fileStats.totalSizeBytes,
    pageSize,
    pageCount,
    freelistCount,
    reclaimableBytes,
    totalSessions,
    eligibleSessions,
    eligibleSessionsKnown,
    activeOrProtectedSessions,
  };
}
