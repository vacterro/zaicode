import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

/**
 * Durations of the operator's sound files, kept across restarts so a big sound folder opens in milliseconds.
 *
 * One cache per cache file. A key is `path|mtime|bytes`, so a changed file is a new key and never reuses an old
 * length. The file is written whole to a temporary name and renamed over the old one, so a crash leaves either
 * the old cache or the new one, never half of it. Files the background queue has not measured yet stay queued
 * while another scan runs; nothing asked for is dropped. Sound files are only read, never written or moved.
 */
export const ZAICODE_SOUND_LENGTH_CACHE_SCHEMA = "zaicode-sound-lengths/2";
export const ZAICODE_SOUND_LENGTH_CACHE_MAX_ENTRIES = 20_000;
const TEMP_LEFTOVER_AGE_MS = 60_000;

export interface ZaicodeSoundFileFacts {
  fullPath: string;
  bytes: number;
  mtimeMs: number;
}

export type ZaicodeSoundHeaderReader = (file: ZaicodeSoundFileFacts) => Promise<number>;

export interface ZaicodeSoundLengthCacheOptions {
  maxEntries?: number;
  /** Files measured together in the background before a pause. */
  batch?: number;
  /** Pause between background batches so indexing never holds the main process. */
  pauseMs?: number;
}

export function zaicodeSoundLengthKey(file: ZaicodeSoundFileFacts): string {
  return `${file.fullPath}|${file.mtimeMs}|${file.bytes}`;
}

function pathOfKey(key: string): string {
  return key.slice(0, key.lastIndexOf("|", key.lastIndexOf("|") - 1));
}

export class ZaicodeSoundLengthCache {
  /** Insertion order is recency: a hit moves its key to the end, eviction takes from the front. */
  private readonly entries = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<number>>();
  private readonly pending = new Map<string, ZaicodeSoundFileFacts>();
  private readonly drained = new Set<() => void>();
  private loading: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private worker: Promise<void> | null = null;
  private stopped = false;
  private dirty = false;
  private writes = 0;
  /** Header reads this cache started, for tests and diagnostics. */
  headerReads = 0;

  constructor(
    readonly cachePath: string | undefined,
    private readonly readHeader: ZaicodeSoundHeaderReader,
    private readonly options: ZaicodeSoundLengthCacheOptions = {},
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get queued(): number {
    return this.pending.size;
  }

  /** Reads the cache file once. A missing, foreign or corrupt file starts empty; the next write replaces it. */
  load(): Promise<void> {
    this.loading ??= this.readCacheFile();
    return this.loading;
  }

  private async readCacheFile(): Promise<void> {
    if (!this.cachePath) return;
    await this.removeTempLeftovers();
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.cachePath, "utf8"));
    } catch {
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const record = raw as Record<string, unknown>;
    // Schema 2 wraps the entries; the first version was the bare key -> seconds object.
    const source = record["schema"] === ZAICODE_SOUND_LENGTH_CACHE_SCHEMA ? record["entries"] : "schema" in record ? null : record;
    if (!source || typeof source !== "object" || Array.isArray(source)) return;
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && key.split("|").length >= 3) this.entries.set(key, value);
    }
    this.evict();
  }

  /** Temporary files a killed process left behind, never one a running write still owns. */
  private async removeTempLeftovers(): Promise<void> {
    const path = this.cachePath;
    if (!path) return;
    const prefix = `${basename(path)}.`;
    const names = await readdir(dirname(path)).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith(prefix) || !/\.\d+\.\d+\.tmp$/.test(name)) continue;
      const full = join(dirname(path), name);
      const facts = await lstat(full).catch(() => null);
      if (facts?.isFile() && Date.now() - facts.mtimeMs > TEMP_LEFTOVER_AGE_MS) await unlink(full).catch(() => undefined);
    }
  }

  get(file: ZaicodeSoundFileFacts): number | undefined {
    const key = zaicodeSoundLengthKey(file);
    const known = this.entries.get(key);
    if (known !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, known);
    }
    return known;
  }

  /** Measures one file now. Two scans asking for the same file share one read. */
  measure(file: ZaicodeSoundFileFacts): Promise<number> {
    const key = zaicodeSoundLengthKey(file);
    const known = this.entries.get(key);
    if (known !== undefined) return Promise.resolve(known);
    const running = this.inFlight.get(key);
    if (running) return running;
    this.headerReads += 1;
    const read = this.readHeader(file)
      .catch(() => -1)
      .then((seconds) => {
        this.entries.set(key, seconds);
        this.dirty = true;
        this.evict();
        return seconds;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, read);
    return read;
  }

  /** Queues files for background measuring; `whenDrained` runs once the queue is empty and the cache is written. */
  enqueue(files: readonly ZaicodeSoundFileFacts[], whenDrained?: () => void): void {
    if (this.stopped) return;
    for (const file of files) {
      const key = zaicodeSoundLengthKey(file);
      if (!this.entries.has(key)) this.pending.set(key, file);
    }
    if (whenDrained) this.drained.add(whenDrained);
    if (this.pending.size === 0 && !this.worker) {
      this.notifyDrained();
      return;
    }
    this.startWorker();
  }

  private startWorker(): void {
    if (this.worker || this.stopped || this.pending.size === 0) return;
    this.worker = this.drain().finally(() => {
      this.worker = null;
      // Files queued while the last write ran get their own pass.
      this.startWorker();
    });
  }

  private async drain(): Promise<void> {
    const batch = Math.max(1, this.options.batch ?? 16);
    const pauseMs = this.options.pauseMs ?? 15;
    while (this.pending.size > 0 && !this.stopped) {
      const take = [...this.pending.entries()].slice(0, batch);
      for (const [key] of take) this.pending.delete(key);
      await Promise.all(take.map(([, file]) => this.measureIfUnchanged(file)));
      if (this.pending.size > 0 && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    await this.persist();
    if (!this.stopped && this.pending.size === 0) this.notifyDrained();
  }

  /** A file that changed, moved or went away since the scan is left for the next scan to see as it is now. */
  private async measureIfUnchanged(file: ZaicodeSoundFileFacts): Promise<void> {
    const facts = await lstat(file.fullPath).catch(() => null);
    if (!facts?.isFile() || facts.size !== file.bytes || facts.mtimeMs !== file.mtimeMs) return;
    await this.measure(file);
  }

  private notifyDrained(): void {
    const callbacks = [...this.drained];
    this.drained.clear();
    for (const callback of callbacks) callback();
  }

  /** After a complete scan of `root`: forget files under it the scan did not find (deleted, renamed, changed). */
  prune(root: string, live: readonly ZaicodeSoundFileFacts[]): void {
    const keep = new Set(live.map(zaicodeSoundLengthKey));
    const under = root.endsWith(sep) ? root : root + sep;
    // Deleting the current key while iterating a Map is defined behaviour.
    for (const key of this.entries.keys()) {
      if (!keep.has(key) && pathOfKey(key).startsWith(under)) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
    for (const key of this.pending.keys()) if (!keep.has(key) && pathOfKey(key).startsWith(under)) this.pending.delete(key);
  }

  private evict(): void {
    const max = this.options.maxEntries ?? ZAICODE_SOUND_LENGTH_CACHE_MAX_ENTRIES;
    while (this.entries.size > max) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
      this.dirty = true;
    }
  }

  /** Writes the cache when it changed. Writes never overlap; each replaces the file in one rename. */
  persist(): Promise<void> {
    const path = this.cachePath;
    if (!path) return Promise.resolve();
    this.writing = this.writing.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      const temporary = `${path}.${process.pid}.${(this.writes += 1)}.tmp`;
      try {
        await mkdir(dirname(path), { recursive: true });
        const entries: Record<string, number> = {};
        for (const [key, seconds] of this.entries) entries[key] = seconds;
        await writeFile(temporary, JSON.stringify({ schema: ZAICODE_SOUND_LENGTH_CACHE_SCHEMA, entries }), "utf8");
        await rename(temporary, path);
      } catch {
        // A cache that cannot be written only costs a rescan next start.
        this.dirty = true;
        await unlink(temporary).catch(() => undefined);
      }
    });
    return this.writing;
  }

  /** Shutdown: no new background reads; what was measured is written. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.pending.clear();
    this.drained.clear();
    await this.worker;
    await this.persist();
  }
}
