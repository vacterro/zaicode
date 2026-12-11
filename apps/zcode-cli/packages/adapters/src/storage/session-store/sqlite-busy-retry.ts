import type { DatabaseSync } from "node:sqlite";

/**
 * T-669: bounded retry for SQLITE_BUSY / SQLITE_LOCKED.
 *
 * Several local or remote agents share one session database. `DatabaseSync`
 * opens with a busy timeout, which absorbs short contention, but a write that
 * arrives while another writer holds the lock past that timeout used to fail
 * outright — the "database is locked" the operator sees. SQLite's own answer to
 * this is to wait and retry; the store never did.
 *
 * The retry is bounded, jittered and only for lock contention: every other
 * error is rethrown on the first attempt, so a real defect never hides behind a
 * loop and a deadlock cannot spin forever.
 */

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/** Attempts include the first one; 6 attempts ≈ 1.5 s of total backoff. */
export const SQLITE_BUSY_MAX_ATTEMPTS = 6;
export const SQLITE_BUSY_BASE_DELAY_MS = 15;
export const SQLITE_BUSY_MAX_DELAY_MS = 400;

/** A lock conflict, not a defect: the caller may wait and try the same work again. */
export function isSqliteContentionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("errcode" in error)) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  if (typeof errcode !== "number") return false;
  const primary = errcode & 0xff;
  return primary === SQLITE_BUSY || primary === SQLITE_LOCKED;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // This store is synchronous by construction (node:sqlite DatabaseSync), so the
  // wait has to be too. Atomics.wait on a private buffer is the only synchronous
  // sleep that neither spins the CPU nor imports a dependency.
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

export interface SqliteBusyRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Deterministic tests inject a sleep; production uses the synchronous wait. */
  sleep?: (ms: number) => void;
}

function nextDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  // Jitter keeps two waiters from colliding again on the same wake-up.
  return Math.min(maxDelayMs, exponential + Math.floor(Math.random() * baseDelayMs));
}

/**
 * Run one synchronous unit of work, retrying only lock contention.
 *
 * The unit must be safe to re-run from its own start: a BUSY at BEGIN leaves no
 * partial work, which is why callers use this around a whole immediate
 * transaction rather than around an individual statement inside one.
 */
export function runWithSqliteBusyRetry<T>(
  operation: () => T,
  options: SqliteBusyRetryOptions = {},
): T {
  const maxAttempts = Math.max(1, options.maxAttempts ?? SQLITE_BUSY_MAX_ATTEMPTS);
  const baseDelayMs = options.baseDelayMs ?? SQLITE_BUSY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? SQLITE_BUSY_MAX_DELAY_MS;
  const sleep = options.sleep ?? sleepSync;
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      return operation();
    } catch (error) {
      if (attempt >= maxAttempts || !isSqliteContentionError(error)) throw error;
      sleep(nextDelay(attempt, baseDelayMs, maxDelayMs));
    }
  }
}

/**
 * Take the writer lock with retry. Everything after a successful BEGIN keeps the
 * caller's own transaction semantics untouched.
 */
export function beginImmediateWithRetry(
  db: Pick<DatabaseSync, "exec">,
  options: SqliteBusyRetryOptions = {},
): void {
  runWithSqliteBusyRetry(() => db.exec("BEGIN IMMEDIATE;"), options);
}
