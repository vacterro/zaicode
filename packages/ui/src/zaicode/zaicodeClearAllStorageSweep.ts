import type { IZCodeAgentService } from "@zcode/services";

/** Compaction is only worth blocking the operator for when the file is materially bloated. */
export const CLEAR_ALL_RECLAIM_THRESHOLD_BYTES = 256 * 1024 * 1024;

export interface ZaicodeClearAllStorageSweepResult {
  storagePurgedSessions: number;
  reclaimedBytes: number;
}

export interface ZaicodeClearAllHistoryResult {
  /** Session rows actually deleted by the purge-all pass. */
  deletedSessions: number;
  /** Rows the eligibility check refused to delete (running, pinned, unknown). */
  preservedSessions: number;
  /** Physical disk space returned by compaction; 0 when VACUUM was deferred. */
  reclaimedBytes: number;
  vacuumed: boolean;
  problems: string[];
}

/**
 * Deleting task rows is not deleting sessions. Sweep the session store for
 * idle rows the task index never saw, then return the freed pages to the
 * filesystem: SQLite keeps them inside db.sqlite unless VACUUM runs, which is
 * exactly the "deleted but still occupying disk" state an operator reports.
 */
export async function sweepAndReclaimClearAllStorage(
  agentService: Pick<IZCodeAgentService, "cleanStorageNow" | "optimizeStorage" | "getStorageStatus">,
  purgeAllIdle: boolean,
  problems: string[],
): Promise<ZaicodeClearAllStorageSweepResult> {
  let storagePurgedSessions = 0;
  let reclaimedBytes = 0;
  try {
    const sweep = await agentService.cleanStorageNow({ purgeAllIdle });
    storagePurgedSessions = sweep.deletedSessions;
  } catch (error) {
    problems.push(`Storage sweep failed: ${errorMessage(error)}`);
  }
  try {
    const status = await agentService.getStorageStatus();
    if (status.storage.reclaimableBytes >= CLEAR_ALL_RECLAIM_THRESHOLD_BYTES) {
      const optimized = await agentService.optimizeStorage({ force: true });
      if (optimized.vacuumed) reclaimedBytes = optimized.reclaimedBytes;
      else problems.push(`Database compaction deferred: ${optimized.reason ?? "maintenance deferred"}`);
    }
  } catch (error) {
    problems.push(`Database compaction failed: ${errorMessage(error)}`);
  }
  return { storagePurgedSessions, reclaimedBytes };
}

/**
 * Explicit operator Clear All: delete every idle session regardless of the
 * retention window, then return the freed pages to the filesystem even when
 * the store sits below the background reclaim threshold. The control promises
 * that the history is gone, not merely unlinked; running, pinned or otherwise
 * unverifiable work is still refused by the storage eligibility check and
 * reported back instead of disappearing silently.
 */
export async function purgeAllSessionsHistory(
  agentService: Pick<IZCodeAgentService, "cleanStorageNow" | "optimizeStorage">,
): Promise<ZaicodeClearAllHistoryResult> {
  const problems: string[] = [];
  let deletedSessions = 0;
  let preservedSessions = 0;
  let reclaimedBytes = 0;
  let vacuumed = false;

  try {
    const sweep = await agentService.cleanStorageNow({ purgeAllIdle: true });
    deletedSessions = sweep.deletedSessions;
    preservedSessions = sweep.preservedActive;
    if (sweep.status === "failed") {
      problems.push(`Purge incomplete after ${sweep.deletedSessions} session(s): ${sweep.error ?? "unknown error"}`);
    } else if (sweep.status !== "completed") {
      problems.push(`Purge did not run (${sweep.status}${sweep.reason ? `: ${sweep.reason}` : ""})`);
    }
  } catch (error) {
    problems.push(`Storage purge failed: ${errorMessage(error)}`);
  }

  try {
    const optimized = await agentService.optimizeStorage({ force: true });
    vacuumed = optimized.vacuumed;
    if (optimized.vacuumed) reclaimedBytes = optimized.reclaimedBytes;
    else problems.push(`Database compaction deferred: ${optimized.reason ?? "maintenance deferred"}`);
  } catch (error) {
    problems.push(`Database compaction failed: ${errorMessage(error)}`);
  }

  return { deletedSessions, preservedSessions, reclaimedBytes, vacuumed, problems };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
