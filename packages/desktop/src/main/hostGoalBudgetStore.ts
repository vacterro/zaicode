/* oxlint-disable eslint(max-lines) -- one Host authority owns budget durability and its invariants. */
/**
 * Host-owned durable goal budget ledger (T-661 / SAIHANDOFF MODE 2 §12).
 *
 * The renderer's `localStorage` was the budget owner: it survived a reload of
 * the same profile and nothing else. A second window, a disabled store, a
 * cleared profile or a renderer that simply wrote a smaller number could hand
 * the same objective a brand-new 72-hour envelope, which makes a "multiday
 * campaign" a claim rather than an accounting fact.
 *
 * This store is the authority. It commits the record atomically before it
 * acknowledges a write (the same fail-closed discipline as the retry scheduler)
 * and it enforces the two invariants that make the number meaningful:
 *
 *   spend never decreases            (only a declared operator reset may zero it)
 *   the campaign start never moves forward (the earliest observed start wins)
 *
 * `activeExecutionMs`, `providerWaitMs`, `tokensUsed` and `noProgressCount` are
 * observations, not authority: they are merged with the durable value instead of
 * replacing it, so a renderer that lost its cache cannot rewrite history.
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
  zaicodeHostGoalBudgetFileSchema,
  type ZaicodeHostGoalBudgetFile,
  type ZaicodeHostGoalBudgetRecord,
  type ZaicodeHostGoalBudgetWriteResult,
} from "@zcode/shared";

export interface HostGoalBudgetStoreLogger {
  warn(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
}

export type HostGoalBudgetStoreErrorCode =
  | "BUDGET_STATE_UNAVAILABLE"
  | "BUDGET_SPEND_REGRESSION_REFUSED";

export class HostGoalBudgetStoreError extends Error {
  readonly code: HostGoalBudgetStoreErrorCode;

  constructor(code: HostGoalBudgetStoreErrorCode, message: string) {
    super(message);
    this.name = "HostGoalBudgetStoreError";
    this.code = code;
  }
}

export interface HostGoalBudgetStoreOptions {
  filePath: string;
  now?: () => number;
  hostGeneration?: string;
  logger?: HostGoalBudgetStoreLogger;
}

export interface HostGoalBudgetStore {
  readonly hostGeneration: string;
  /** Records for the requested intents; an empty request returns the whole ledger. */
  read(intentIds?: readonly string[]): ZaicodeHostGoalBudgetRecord[];
  /**
   * Commit one campaign's accounting. `null` clears it, which is only permitted
   * with `allowReset` (the operator's fresh submission).
   */
  write(
    intentId: string,
    record: ZaicodeHostGoalBudgetRecord | null,
    options?: { allowReset?: boolean },
  ): ZaicodeHostGoalBudgetWriteResult;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(Math.min(value, Number.MAX_SAFE_INTEGER));
}

export function isHostGoalBudgetStoreError(value: unknown): value is HostGoalBudgetStoreError {
  return value instanceof HostGoalBudgetStoreError;
}

export function createHostGoalBudgetStore(
  options: HostGoalBudgetStoreOptions,
): HostGoalBudgetStore {
  const now = options.now ?? Date.now;
  const hostGeneration = options.hostGeneration ?? randomUUID();
  const logger = options.logger;
  const records = new Map<string, ZaicodeHostGoalBudgetRecord>();
  let loaded = false;
  let unavailable = false;

  /**
   * Every record is written. There is deliberately NO retention cap: dropping a
   * campaign's record is exactly the budget rewind this store exists to prevent,
   * and the ledger grows one small row per goal rather than per event.
   */
  const writeFile = (): void => {
    const file: ZaicodeHostGoalBudgetFile = {
      schemaVersion: 1,
      hostGeneration,
      records: [...records.values()],
    };
    const temporary = `${options.filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(options.filePath), { recursive: true });
      const handle = openSync(temporary, "w");
      try {
        writeSync(handle, `${JSON.stringify(file, null, 2)}\n`, null, "utf8");
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, options.filePath);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // a torn temp file is not authoritative state
      }
      logger?.warn("[zaicode] host goal budget state could not be committed", {
        filePath: options.filePath,
        error: errorText(error),
      });
      throw new HostGoalBudgetStoreError(
        "BUDGET_STATE_UNAVAILABLE",
        `host goal budget state could not be committed: ${errorText(error)}`,
      );
    }
  };

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    let raw: string;
    try {
      raw = readFileSync(options.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      unavailable = true;
      logger?.warn("[zaicode] host goal budget state could not be read", {
        filePath: options.filePath,
        error: errorText(error),
      });
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      unavailable = true;
      logger?.warn("[zaicode] host goal budget state is not JSON; budget accounting is refused", {
        filePath: options.filePath,
        error: errorText(error),
      });
      return;
    }
    const parsed = zaicodeHostGoalBudgetFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      unavailable = true;
      logger?.warn(
        "[zaicode] host goal budget state failed validation; budget accounting is refused",
        { filePath: options.filePath, issues: parsed.error.issues.length },
      );
      return;
    }
    for (const record of parsed.data.records) records.set(record.intentId, record);
  };

  const requireUsable = (): void => {
    load();
    if (unavailable) {
      // No readable durable state means no campaign envelope can be trusted.
      throw new HostGoalBudgetStoreError(
        "BUDGET_STATE_UNAVAILABLE",
        "host goal budget state is unavailable; no campaign budget can be certified",
      );
    }
  };

  return {
    hostGeneration,

    read(intentIds) {
      // Fail closed: an unreadable ledger must not read as "this campaign never
      // spent anything", which is exactly how a corrupt file would hand out a
      // fresh multiday envelope.
      requireUsable();
      const ids = intentIds ?? [];
      if (ids.length === 0) return [...records.values()];
      const wanted = new Set(ids);
      return [...records.values()].filter((record) => wanted.has(record.intentId));
    },

    write(intentId, record, writeOptions) {
      requireUsable();
      const allowReset = writeOptions?.allowReset === true;
      const at = now();
      if (!record) {
        if (!allowReset) {
          throw new HostGoalBudgetStoreError(
            "BUDGET_SPEND_REGRESSION_REFUSED",
            "clearing a campaign budget requires an explicit operator reset",
          );
        }
        // A reset is scoped to the campaign it names; clearing everything would
        // let one renderer forget every campaign it did not mention.
        const removed = records.delete(intentId);
        if (removed) writeFile();
        return { record: null, keptDurable: false };
      }

      const existing = records.get(intentId);
      if (existing && !allowReset) {
        if (record.continuations < existing.continuations) {
          throw new HostGoalBudgetStoreError(
            "BUDGET_SPEND_REGRESSION_REFUSED",
            `spent continuations may not decrease (${existing.continuations} -> ${record.continuations}) without an operator reset`,
          );
        }
        if (record.startedAtMs > existing.startedAtMs && existing.startedAtMs > 0) {
          logger?.warn("[zaicode] host goal budget campaign start was rewritten forward", {
            intentId,
            durable: existing.startedAtMs,
            requested: record.startedAtMs,
          });
        }
      }

      const starts = [existing?.startedAtMs ?? 0, record.startedAtMs].filter((value) => value > 0);
      const next: ZaicodeHostGoalBudgetRecord = {
        intentId,
        continuations: sanitizeCount(record.continuations),
        // The earliest observed start is the campaign start: a later timestamp
        // would shorten the elapsed envelope and renew it for free.
        startedAtMs: allowReset
          ? sanitizeCount(record.startedAtMs)
          : starts.length > 0
            ? Math.min(...starts)
            : sanitizeCount(record.startedAtMs),
        activeExecutionMs: Math.max(
          existing?.activeExecutionMs ?? 0,
          sanitizeCount(record.activeExecutionMs),
        ),
        providerWaitMs: Math.max(existing?.providerWaitMs ?? 0, sanitizeCount(record.providerWaitMs)),
        tokensUsed: Math.max(existing?.tokensUsed ?? 0, sanitizeCount(record.tokensUsed)),
        noProgressCount: allowReset
          ? sanitizeCount(record.noProgressCount)
          : Math.max(existing?.noProgressCount ?? 0, sanitizeCount(record.noProgressCount)),
        updatedAt: at,
      };
      const keptDurable =
        next.continuations !== sanitizeCount(record.continuations) ||
        next.startedAtMs !== sanitizeCount(record.startedAtMs);
      records.set(intentId, next);
      writeFile();
      return { record: { ...next }, keptDurable };
    },
  };
}
