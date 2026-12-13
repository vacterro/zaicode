import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * T-819 (SRC-623 §7): Cross-process SAIPEN status projection cache & single-flight lock.
 *
 * Desktop Main (UI projection) and Host (authority checks) run in separate OS processes
 * and previously launched independent `saipen status --json` subprocesses for the exact
 * same unchanged `.saipen/` file stamp.
 *
 * Security / authority invariant:
 *   - Read-only UI projections (`allowProjection: true`) may reuse same-stamp entries
 *     written by either Host (`kind: "authority"`) or another projection (`kind: "projection"`),
 *     and may join an in-flight read via `<hash>.lock`.
 *   - Authority admission (`allowProjection: false`) NEVER reads from this cache. It only
 *     publishes its own verified fresh read (`kind: "authority"`) one-way for projections
 *     and holds `<hash>.lock` while running so concurrent UI projections join instead of
 *     spawning a duplicate `saipen status --json`.
 */

export const SAIPEN_STATUS_CACHE_DIR_ENV = "ZAICODE_SAIPEN_STATUS_CACHE_DIR";
export const SAIPEN_STATUS_FLIGHT_STALE_MS = 120_000;

export type CrossProcessStatusKind = "authority" | "projection";

export interface CrossProcessStatusRecord {
  schema: 1;
  key: string;
  stamp: string;
  at: number;
  pid: number;
  kind: CrossProcessStatusKind;
  output: string;
}

interface FlightLockRecord {
  pid: number;
  stamp: string;
  startedAt: number;
}

export interface CrossProcessFlightHandle {
  acquired: boolean;
  ownerPid?: number;
  ownerStamp?: string;
  release: () => void;
}

export interface CrossProcessStoreOptions {
  dir?: string;
  staleLockMs?: number;
  isPidAlive?: (pid: number) => boolean;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

export class CrossProcessStatusStore {
  private readonly dir: string;
  private readonly staleLockMs: number;
  private readonly isPidAlive: (pid: number) => boolean;

  constructor(options: CrossProcessStoreOptions = {}) {
    this.dir =
      options.dir ??
      process.env[SAIPEN_STATUS_CACHE_DIR_ENV]?.trim() ??
      join(tmpdir(), "zaicode-saipen-status-share-v1");
    this.staleLockMs = options.staleLockMs ?? SAIPEN_STATUS_FLIGHT_STALE_MS;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  }

  private hash(key: string): string {
    return createHash("sha256").update(key).digest("hex").slice(0, 32);
  }

  private cachePath(key: string): string {
    return join(this.dir, `${this.hash(key)}.json`);
  }

  private lockPath(key: string): string {
    return join(this.dir, `${this.hash(key)}.lock`);
  }

  private ensureDir(): boolean {
    try {
      mkdirSync(this.dir, { recursive: true });
      return true;
    } catch {
      return false;
    }
  }

  private readRawRecord(key: string): CrossProcessStatusRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath(key), "utf8")) as Partial<CrossProcessStatusRecord>;
      if (
        parsed.schema !== 1 ||
        parsed.key !== key ||
        typeof parsed.stamp !== "string" ||
        typeof parsed.at !== "number" ||
        typeof parsed.output !== "string" ||
        (parsed.kind !== "authority" && parsed.kind !== "projection")
      ) {
        return null;
      }
      return parsed as CrossProcessStatusRecord;
    } catch {
      return null;
    }
  }

  /** True if a fresh cached projection entry exists on disk (used for authority-bypass telemetry). */
  hasFreshProjection(key: string, stamp: string, now: number, ttlMs: number): boolean {
    const record = this.readRawRecord(key);
    return Boolean(
      record &&
        record.kind === "projection" &&
        record.stamp === stamp &&
        now >= record.at &&
        now - record.at < ttlMs,
    );
  }

  /**
   * Read a cached same-stamp entry.
   * When `allowProjection` is false (authority admission), ALWAYS returns null.
   */
  read(
    key: string,
    stamp: string,
    options: { now: number; ttlMs: number; allowProjection: boolean },
  ): { output: string; kind: CrossProcessStatusKind } | null {
    if (!options.allowProjection) return null;
    const record = this.readRawRecord(key);
    if (!record || record.stamp !== stamp) return null;
    if (options.now < record.at || options.now - record.at >= options.ttlMs) return null;
    return { output: record.output, kind: record.kind };
  }

  write(
    key: string,
    stamp: string,
    output: string,
    kind: CrossProcessStatusKind,
    now: number,
  ): void {
    if (!this.ensureDir()) return;
    const target = this.cachePath(key);
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const record: CrossProcessStatusRecord = {
      schema: 1,
      key,
      stamp,
      at: now,
      pid: process.pid,
      kind,
      output,
    };
    try {
      writeFileSync(tmp, JSON.stringify(record), "utf8");
      renameSync(tmp, target);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        // best effort
      }
    }
  }

  private readLock(path: string): FlightLockRecord | null {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FlightLockRecord>;
      if (
        typeof parsed.pid !== "number" ||
        typeof parsed.stamp !== "string" ||
        typeof parsed.startedAt !== "number"
      ) {
        return null;
      }
      return parsed as FlightLockRecord;
    } catch {
      return null;
    }
  }

  acquireFlight(key: string, stamp: string, now: number): CrossProcessFlightHandle {
    const noop = () => undefined;
    if (!this.ensureDir()) return { acquired: true, release: noop };
    const path = this.lockPath(key);
    const payload = JSON.stringify({ pid: process.pid, stamp, startedAt: now });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(path, "wx");
        try {
          writeFileSync(fd, payload, "utf8");
        } finally {
          closeSync(fd);
        }
        return {
          acquired: true,
          release: () => {
            try {
              const current = this.readLock(path);
              if (!current || current.pid === process.pid) unlinkSync(path);
            } catch {
              // best effort
            }
          },
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code !== "EEXIST") return { acquired: true, release: noop };
        const existing = this.readLock(path);
        const stale =
          !existing ||
          now - existing.startedAt > this.staleLockMs ||
          !this.isPidAlive(existing.pid);
        if (stale && attempt === 0) {
          try {
            unlinkSync(path);
          } catch {
            // lost race to clean stale lock
          }
          continue;
        }
        return {
          acquired: false,
          ownerPid: existing?.pid,
          ownerStamp: existing?.stamp,
          release: noop,
        };
      }
    }
    return { acquired: false, release: noop };
  }

  async waitForFlight(
    key: string,
    stamp: string,
    options: {
      now: () => number;
      ttlMs: number;
      pollMs?: number;
      maxWaitMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ joined: true; output: string; kind: CrossProcessStatusKind } | { joined: false }> {
    const pollMs = options.pollMs ?? 100;
    const maxWaitMs = options.maxWaitMs ?? 95_000;
    const startedAt = options.now();
    const lockFile = this.lockPath(key);

    while (options.now() - startedAt < maxWaitMs) {
      if (options.signal?.aborted) return { joined: false };
      const cached = this.read(key, stamp, {
        now: options.now(),
        ttlMs: options.ttlMs,
        allowProjection: true,
      });
      if (cached) return { joined: true, output: cached.output, kind: cached.kind };

      const lock = this.readLock(lockFile);
      if (!lock) {
        // Lock released — recheck cache once before falling back.
        const finalCheck = this.read(key, stamp, {
          now: options.now(),
          ttlMs: options.ttlMs,
          allowProjection: true,
        });
        return finalCheck
          ? { joined: true, output: finalCheck.output, kind: finalCheck.kind }
          : { joined: false };
      }
      if (
        options.now() - lock.startedAt > this.staleLockMs ||
        !this.isPidAlive(lock.pid)
      ) {
        try {
          unlinkSync(lockFile);
        } catch {
          // ignore
        }
        return { joined: false };
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollMs);
        if (options.signal) {
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    }
    return { joined: false };
  }
}
