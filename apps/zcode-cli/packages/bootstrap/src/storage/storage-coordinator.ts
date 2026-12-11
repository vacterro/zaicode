import { randomUUID } from "node:crypto";
import type { SqliteSessionStore } from "@zcode/adapters/storage";
import type {
  DatabaseStorageStats,
  StorageCleanupPassResult,
  StorageRetentionConfig,
} from "@zcode/contracts";

/** Upper bound on drain passes for one explicit Clear All; 60 × 250 ms ≈ 15 s. */
const CLEAR_ALL_MAX_PASSES = 60;

export interface StorageCoordinatorOptions {
  store: SqliteSessionStore;
  getActiveSessionIds?: () => readonly string[];
  logger?: {
    info?: (message: string, context?: Record<string, unknown>) => void;
    warn?: (message: string, context?: Record<string, unknown>) => void;
    error?: (message: string, context?: Record<string, unknown>) => void;
  };
}

export class StorageCoordinator {
  private timer?: NodeJS.Timeout;
  private readonly ownerId: string;
  private isScanInProgress = false;
  private isDisposed = false;
  private readonly store: SqliteSessionStore;
  private readonly getActiveSessionIds?: () => readonly string[];
  private readonly logger?: StorageCoordinatorOptions["logger"];

  constructor(options: StorageCoordinatorOptions) {
    this.store = options.store;
    this.getActiveSessionIds = options.getActiveSessionIds;
    this.logger = options.logger;
    this.ownerId = `coord_${process.pid}_${randomUUID().slice(0, 8)}`;
  }

  start(): void {
    if (this.isDisposed) return;
    this.logger?.info?.("[storage-coordinator] Started background storage coordinator", {
      ownerId: this.ownerId,
    });

    // Run initial scan in the background
    void this.triggerScan({ initial: true });

    // Schedule periodic interval scan
    this.scheduleNextScan();
  }

  stop(): void {
    this.isDisposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.logger?.info?.("[storage-coordinator] Stopped background storage coordinator", {
      ownerId: this.ownerId,
    });
  }

  async triggerScan(options?: {
    forceAllEligible?: boolean;
    purgeAllIdle?: boolean;
    initial?: boolean;
  }): Promise<StorageCleanupPassResult> {
    if (this.isScanInProgress || this.isDisposed) {
      return {
        deletedSessions: 0,
        remainingEligible: 0,
        preservedActive: 0,
        durationMs: 0,
        status: "skipped_active_work",
        // T-553: nothing ran here, and the reason says which nothing. "A pass is
        // already running" and "the coordinator was stopped" are not protected
        // work, and they must not read like a foreign owner's live lease.
        reason: this.isDisposed ? "disposed" : "scan_in_progress",
      };
    }

    const config = this.store.getStorageRetentionConfigSync();
    if (!config.autoCleanupEnabled && !options?.forceAllEligible && !options?.purgeAllIdle) {
      return {
        deletedSessions: 0,
        remainingEligible: 0,
        preservedActive: 0,
        durationMs: 0,
        status: "disabled",
      };
    }

    this.isScanInProgress = true;
    try {
      const activeIds = this.getActiveSessionIds?.() ?? [];
      const runPass = () => this.store.runCleanupPass({
        activeSessionIds: activeIds,
        forceAllEligible: options?.forceAllEligible,
        purgeAllIdle: options?.purgeAllIdle,
      });
      let result = await runPass();
      // Each pass is time-boxed so it never monopolizes the runtime. An
      // explicit Clear All must nevertheless report a finished job, so keep
      // draining bounded passes while they still delete something.
      if (options?.purgeAllIdle && result.status === "completed") {
        let totalDeleted = result.deletedSessions;
        let passes = 1;
        while (result.deletedSessions > 0 && passes < CLEAR_ALL_MAX_PASSES) {
          result = await runPass();
          totalDeleted += result.deletedSessions;
          passes++;
          if (result.status !== "completed") break;
        }
        result = { ...result, deletedSessions: totalDeleted };
      }

      try {
        if (result.status === "failed") {
          this.logger?.warn?.("[storage-coordinator] Cleanup pass failed", { ...result });
        } else if (result.deletedSessions > 0) {
          this.logger?.info?.("[storage-coordinator] Cleanup pass completed", { ...result });
        }
      } catch { /* Logging cannot replace a committed storage result. */ }

      return result;
    } catch (error) {
      try {
        this.logger?.warn?.("[storage-coordinator] Cleanup pass failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      } catch { /* Preserve the operation failure when the logger is unavailable. */ }
      return {
        deletedSessions: 0,
        remainingEligible: 0,
        preservedActive: 0,
        durationMs: 0,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.isScanInProgress = false;
    }
  }

  async optimize(options?: { force?: boolean }): ReturnType<SqliteSessionStore["optimizeDatabase"]> {
    return this.store.optimizeDatabase(options);
  }

  async getStats(): Promise<{
    storage: DatabaseStorageStats;
    config: StorageRetentionConfig;
  }> {
    const activeIds = this.getActiveSessionIds?.() ?? [];
    const storage = await this.store.getDatabaseStorageStats(activeIds);
    const config = await this.store.getStorageRetentionConfig();
    return { storage, config };
  }

  private scheduleNextScan(): void {
    if (this.isDisposed) return;
    const config = this.store.getStorageRetentionConfigSync();
    const intervalMinutes = Math.max(1, config.scanIntervalMinutes || 5);
    const intervalMs = intervalMinutes * 60 * 1000;

    this.timer = setTimeout(() => {
      void (async () => {
        try {
          await this.triggerScan();
        } finally {
          this.scheduleNextScan();
        }
      })();
    }, intervalMs);

    this.timer.unref?.();
  }
}
