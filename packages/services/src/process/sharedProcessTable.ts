import { open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";

/**
 * SRC-610:R014 (performance audit H8): every Window Host read the whole
 * machine process table itself, through a fresh `powershell.exe` running
 * `Get-CimInstance Win32_Process` (0.67-0.78 CPU-s each). main asks every
 * Host at the same moment, so N Hosts paid for N identical tables.
 *
 * The table is machine-wide, so one read serves every Host: the first Host to
 * take the lock file reads and publishes `{ sampledAt, rows }`; the others wait
 * briefly for that file instead of starting their own PowerShell. A table
 * younger than the TTL is reused as is. Any failure falls back to reading
 * directly, exactly as before.
 */
export const SHARED_PROCESS_TABLE_TTL_MS = 5_000;
const SHARED_PROCESS_TABLE_WAIT_MS = 4_000;
const SHARED_PROCESS_TABLE_POLL_MS = 100;
const SHARED_PROCESS_TABLE_VERSION = 1;

/** Rows plus the moment they were read (the CPU delta divides by it). */
export type SharedProcessTable<Row> = Row[] & { sampledAt?: number };

export interface SharedProcessTableOptions {
  path: string;
  ttlMs?: number;
  waitMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export function shareProcessTableReader<Row>(
  read: (signal?: AbortSignal) => Promise<Row[] | undefined>,
  options: SharedProcessTableOptions,
): (signal?: AbortSignal) => Promise<SharedProcessTable<Row> | undefined> {
  const ttlMs = options.ttlMs ?? SHARED_PROCESS_TABLE_TTL_MS;
  const waitMs = options.waitMs ?? SHARED_PROCESS_TABLE_WAIT_MS;
  const pollMs = options.pollMs ?? SHARED_PROCESS_TABLE_POLL_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lockPath = `${options.path}.lock`;

  const readFresh = async (): Promise<SharedProcessTable<Row> | undefined> => {
    try {
      const parsed = JSON.parse(await readFile(options.path, "utf8")) as {
        version?: unknown;
        sampledAt?: unknown;
        rows?: unknown;
      };
      if (parsed.version !== SHARED_PROCESS_TABLE_VERSION) return undefined;
      if (typeof parsed.sampledAt !== "number" || !Array.isArray(parsed.rows)) return undefined;
      const age = now() - parsed.sampledAt;
      if (age < 0 || age > ttlMs) return undefined;
      return Object.assign(parsed.rows as Row[], { sampledAt: parsed.sampledAt });
    } catch {
      return undefined;
    }
  };

  const takeLock = async () => {
    try {
      return await open(lockPath, "wx");
    } catch {
      return undefined;
    }
  };

  const readAndPublish = async (signal?: AbortSignal): Promise<SharedProcessTable<Row> | undefined> => {
    const rows = await read(signal);
    if (!rows) return rows;
    const sampledAt = now();
    const temp = `${options.path}.${process.pid}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: SHARED_PROCESS_TABLE_VERSION, sampledAt, rows }), "utf8");
      await rename(temp, options.path);
    } catch {
      await rm(temp, { force: true }).catch(() => undefined);
    }
    return Object.assign(rows, { sampledAt });
  };

  return async (signal) => {
    signal?.throwIfAborted();
    const fresh = await readFresh();
    if (fresh) return fresh;

    let lock = await takeLock();
    if (!lock) {
      // Another Host is reading right now: its table is ours too.
      const deadline = now() + waitMs;
      while (now() < deadline) {
        await sleep(pollMs);
        signal?.throwIfAborted();
        const published = await readFresh();
        if (published) return published;
      }
      // A holder that died leaves its lock behind; it never blocks for longer than one wait.
      const lockAge = await stat(lockPath).then((info) => now() - info.mtimeMs).catch(() => Number.POSITIVE_INFINITY);
      if (lockAge > waitMs) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        lock = await takeLock();
      }
      if (!lock) return read(signal);
    }
    try {
      return await readAndPublish(signal);
    } finally {
      await lock.close().catch(() => undefined);
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  };
}
