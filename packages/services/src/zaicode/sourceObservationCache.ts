import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * T-723 §4/§5 (SAIHANDOFF-14): a stable Director WATCHING campaign used to run
 * a complete Git discovery + content scan of every project on every heartbeat
 * tick. The per-file digest cache made the bytes cheap, but repository
 * discovery, Git subprocesses and the stat pass still cost seconds per tick.
 *
 * This cache separates a cheap scheduler observation from a consequential
 * verification:
 *
 * - an authoritative observation is reused for `authoritativeMaxAgeMs`; an
 *   explicit invalidation (an executor handback is a source mutation) drops it
 *   immediately, so the bounded age only covers edits nobody reported;
 * - a partial observation is reused only while cheap probes derived from its
 *   own limitations look unchanged, and is rescanned as soon as one changes --
 *   this keeps the partial -> authoritative recovery contract without one full
 *   scan per tick;
 * - `fresh: true` bypasses cached bytes. Requests waiting at scan start can
 *   share that scan. Later fresh requests need a new start boundary.
 */

export interface ObservedSourceIdentity {
  /** Final value callers compare; `partial:` prefix when not authoritative. */
  identity: string;
  authoritative: boolean;
  limitations: readonly string[];
}

export interface SourceObservation extends ObservedSourceIdentity {
  observedAt: number;
  probedAt?: number;
}

export interface SourceObservationRequest {
  fresh?: boolean;
  signal?: AbortSignal;
}

export interface SourceObservationCacheStats {
  /** Collections actually started, including ones invalidated while running. */
  collections: number;
  cacheHits: number;
  probeHits: number;
  probeMisses: number;
  invalidations: number;
  coalescedRequests: number;
}

export type SourceIdentityCollector = (
  workspacePath: string,
  signal: AbortSignal | undefined,
  fresh: boolean,
) => Promise<ObservedSourceIdentity>;

export interface SourceObservationCacheOptions {
  now?: () => number;
  /** Edits nobody reported are reconciled after this age. */
  authoritativeMaxAgeMs?: number;
  /** A partial observation is probed this often before another probe cycle. */
  partialMaxAgeMs?: number;
  /** No probe path can be derived (a cap, not a named path). */
  unprobeablePartialMaxAgeMs?: number;
  maxProbes?: number;
  /** After this many unchanged probe cycles, collect again regardless. */
  maxProbeExtensions?: number;
  maxEntries?: number;
  maxConcurrentCollections?: number;
  fingerprintLimitations?: (paths: readonly string[], root: string) => Promise<string>;
}

const DEFAULT_AUTHORITATIVE_MAX_AGE_MS = 10 * 60_000;
const DEFAULT_PARTIAL_MAX_AGE_MS = 60_000;
const DEFAULT_UNPROBEABLE_PARTIAL_MAX_AGE_MS = 5 * 60_000;
const DEFAULT_MAX_PROBES = 32;
const DEFAULT_MAX_PROBE_EXTENSIONS = 10;

interface CacheEntry {
  observation: SourceObservation;
  expiresAt: number;
  probePaths: readonly string[];
  probeSignature: string;
  probeExtensions: number;
  probing?: Promise<string>;
}

interface Collection {
  controller: AbortController;
  waiters: Set<CollectionWaiter>;
  fresh: boolean;
}

interface CollectionWaiter {
  resolve(observation: SourceObservation): void;
  reject(error: unknown): void;
}

interface WorkspaceSlot {
  key: string;
  path: string;
  generation: AbortController;
  readers: number;
  active?: Collection;
  pending?: Collection;
}

export class SourceObservationInvalidatedError extends Error {
  constructor() {
    super("Source observation was invalidated");
    this.name = "SourceObservationInvalidatedError";
  }
}

function probePathsFor(
  workspacePath: string,
  limitations: readonly string[],
  maxProbes: number,
): string[] {
  const paths = new Set<string>();
  for (const limitation of limitations) {
    const colon = limitation.indexOf(":");
    if (colon < 0) continue;
    const rest = limitation.slice(colon + 1);
    // `file-cap-reached:<repository>:<count>` names the repository first.
    const candidate = limitation.startsWith("file-cap-reached:") ? rest.replace(/:\d+$/, "") : rest;
    if (!candidate || candidate === "." || candidate.includes("\0")) continue;
    const absolute = resolve(workspacePath, candidate);
    if (!isWithin(workspacePath, absolute)) continue;
    paths.add(absolute);
    if (paths.size >= maxProbes) break;
  }
  return [...paths];
}

function isWithin(root: string, candidate: string): boolean {
  const inside = relative(root, candidate);
  return !isAbsolute(inside) && inside !== ".." && !inside.startsWith(`..${sep}`);
}

async function probeSignature(paths: readonly string[], root: string): Promise<string> {
  if (paths.length === 0) return "";
  const actualRoot = await realpath(root).catch(() => undefined);
  if (!actualRoot) return "root-unavailable";
  const parts = await Promise.all(
    paths.map(async (path) => {
      try {
        const actualPath = await realpath(path);
        if (!isWithin(actualRoot, actualPath)) return `${path}\0outside-workspace`;
        const info = await stat(actualPath);
        return `${path}\0${String(info.dev)}\0${String(info.ino)}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}`;
      } catch (error) {
        return `${path}\0${(error as NodeJS.ErrnoException).code ?? "error"}`;
      }
    }),
  );
  return parts.join("\n");
}

function observationKey(path: string): string {
  const key = resolve(path);
  return process.platform === "win32" ? key.replace(/^[a-z]:/i, (drive) => drive.toUpperCase()) : key;
}

async function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    const value = await Promise.race([work, cancelled.promise]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class SourceObservationCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly slots = new Map<string, WorkspaceSlot>();
  private readonly ready = new Set<WorkspaceSlot>();
  private running = 0;
  private dispatchScheduled = false;
  private readonly now: () => number;
  private readonly authoritativeMaxAgeMs: number;
  private readonly partialMaxAgeMs: number;
  private readonly unprobeablePartialMaxAgeMs: number;
  private readonly maxProbes: number;
  private readonly maxProbeExtensions: number;
  private readonly maxEntries: number;
  private readonly maxConcurrentCollections: number;
  private readonly fingerprintLimitations: (paths: readonly string[], root: string) => Promise<string>;
  private readonly counters = { collections: 0, cacheHits: 0, probeHits: 0, probeMisses: 0, invalidations: 0, coalescedRequests: 0 };

  constructor(
    private readonly collect: SourceIdentityCollector,
    options: SourceObservationCacheOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.authoritativeMaxAgeMs = options.authoritativeMaxAgeMs ?? DEFAULT_AUTHORITATIVE_MAX_AGE_MS;
    this.partialMaxAgeMs = options.partialMaxAgeMs ?? DEFAULT_PARTIAL_MAX_AGE_MS;
    this.unprobeablePartialMaxAgeMs =
      options.unprobeablePartialMaxAgeMs ?? DEFAULT_UNPROBEABLE_PARTIAL_MAX_AGE_MS;
    this.maxProbes = options.maxProbes ?? DEFAULT_MAX_PROBES;
    this.maxProbeExtensions = options.maxProbeExtensions ?? DEFAULT_MAX_PROBE_EXTENSIONS;
    this.maxEntries = Math.max(1, options.maxEntries ?? 128);
    this.maxConcurrentCollections = Math.max(1, options.maxConcurrentCollections ?? 4);
    this.fingerprintLimitations = options.fingerprintLimitations ?? probeSignature;
  }

  stats(): SourceObservationCacheStats {
    return { ...this.counters };
  }

  async observe(workspacePath: string, request: SourceObservationRequest = {}): Promise<SourceObservation> {
    request.signal?.throwIfAborted();
    const key = observationKey(workspacePath);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { key, path: workspacePath, generation: new AbortController(), readers: 0 };
      this.slots.set(key, slot);
    }
    const signal = request.signal
      ? AbortSignal.any([slot.generation.signal, request.signal])
      : slot.generation.signal;
    slot.readers++;
    try {
      const cached = request.fresh ? undefined : await this.readCached(slot, signal);
      signal.throwIfAborted();
      const observation = cached ?? await this.join(slot, signal, request.fresh === true);
      signal.throwIfAborted();
      return { ...observation };
    } finally {
      slot.readers--;
      this.forgetIdle(slot);
    }
  }

  invalidate(workspacePath?: string): void {
    this.counters.invalidations += 1;
    const slots = workspacePath === undefined
      ? this.slots.values()
      : [this.slots.get(observationKey(workspacePath))];
    for (const slot of slots) {
      if (!slot) continue;
      const error = new SourceObservationInvalidatedError();
      const previous = slot.generation;
      slot.generation = new AbortController();
      this.entries.delete(slot.key);
      this.ready.delete(slot);
      const pending = slot.pending;
      slot.pending = undefined;
      previous.abort(error);
      slot.active?.controller.abort(error);
      pending?.controller.abort(error);
      this.forgetIdle(slot);
    }
  }

  private forgetIdle(slot: WorkspaceSlot): void {
    if (!slot.active && !slot.pending && slot.readers === 0 && !this.entries.has(slot.key)) {
      this.slots.delete(slot.key);
    }
  }

  private async readCached(slot: WorkspaceSlot, signal: AbortSignal): Promise<SourceObservation | undefined> {
    const entry = this.entries.get(slot.key);
    if (!entry) return undefined;
    if (this.now() < entry.expiresAt) {
      this.counters.cacheHits++;
      this.touch(slot, entry);
      return entry.observation;
    }
    if (entry.probePaths.length === 0 || entry.probeExtensions >= this.maxProbeExtensions) return undefined;
    const probe = entry.probing ??= this.fingerprintLimitations(entry.probePaths, slot.path).finally(() => {
      entry.probing = undefined;
    });
    const signature = await waitFor(probe, signal);
    signal.throwIfAborted();
    if (this.entries.get(slot.key) !== entry) return undefined;
    if (signature !== entry.probeSignature) {
      this.counters.probeMisses++;
      return undefined;
    }
    const now = this.now();
    if (now >= entry.expiresAt) {
      entry.probeExtensions++;
      entry.observation = { ...entry.observation, probedAt: now };
      entry.expiresAt = now + this.partialMaxAgeMs;
    }
    this.counters.probeHits++;
    this.touch(slot, entry);
    return entry.observation;
  }

  private async join(
    slot: WorkspaceSlot,
    signal: AbortSignal,
    fresh: boolean,
  ): Promise<SourceObservation> {
    // 扫描途中到达的 fresh 请求可能已观察到外部改动，必须等待下一次扫描。
    const active = !fresh && !slot.active?.controller.signal.aborted ? slot.active : undefined;
    const existing = active ?? slot.pending;
    const task = existing ?? {
      controller: new AbortController(),
      waiters: new Set<CollectionWaiter>(),
      fresh,
    };
    if (existing) this.counters.coalescedRequests++;
    if (!active) {
      task.fresh ||= fresh;
      slot.pending = task;
      if (!slot.active) this.ready.add(slot);
      this.scheduleDispatch();
    }
    return new Promise<SourceObservation>((resolve, reject) => {
      const finish = () => {
        signal.removeEventListener("abort", abort);
        task.waiters.delete(waiter);
      };
      const abort = () => {
        finish();
        reject(signal.reason);
        if (task.waiters.size !== 0) return;
        task.controller.abort(signal.reason);
        if (slot.pending === task) {
          slot.pending = undefined;
          this.ready.delete(slot);
        }
      };
      const waiter: CollectionWaiter = {
        resolve(observation) {
          finish();
          resolve(observation);
        },
        reject(error) {
          finish();
          reject(error);
        },
      };
      task.waiters.add(waiter);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private scheduleDispatch(): void {
    if (this.dispatchScheduled || this.ready.size === 0 || this.running >= this.maxConcurrentCollections) return;
    this.dispatchScheduled = true;
    queueMicrotask(() => {
      this.dispatchScheduled = false;
      for (const slot of this.ready) {
        if (this.running >= this.maxConcurrentCollections) break;
        this.ready.delete(slot);
        const task = slot.pending;
        if (!task) continue;
        slot.pending = undefined;
        slot.active = task;
        this.running++;
        const generation = slot.generation.signal;
        void this.collectAndStore(slot, task, generation).then((observation) => {
          for (const waiter of task.waiters) waiter.resolve(observation);
          this.release(slot);
        }, (error: unknown) => {
          for (const waiter of task.waiters) waiter.reject(error);
          this.release(slot);
        });
      }
    });
  }

  private release(slot: WorkspaceSlot): void {
    slot.active = undefined;
    this.running--;
    if (slot.pending) this.ready.add(slot);
    this.forgetIdle(slot);
    this.scheduleDispatch();
  }

  private touch(slot: WorkspaceSlot, entry: CacheEntry): void {
    this.entries.delete(slot.key);
    this.entries.set(slot.key, entry);
    if (this.entries.size <= this.maxEntries) return;
    const oldest = this.entries.keys().next().value;
    if (oldest === undefined) return;
    this.entries.delete(oldest);
    const oldSlot = this.slots.get(oldest);
    if (oldSlot) this.forgetIdle(oldSlot);
  }

  private async collectAndStore(
    slot: WorkspaceSlot,
    task: Collection,
    generation: AbortSignal,
  ): Promise<SourceObservation> {
    const signal = task.controller.signal;
    signal.throwIfAborted();
    this.counters.collections += 1;
    const content = await this.collect(slot.path, signal, task.fresh);
    signal.throwIfAborted();
    const observedAt = this.now();
    const probePaths = content.authoritative
      ? []
      : probePathsFor(slot.path, content.limitations, this.maxProbes);
    const signature = probePaths.length ? await this.fingerprintLimitations(probePaths, slot.path) : "";
    const observation = { ...content, observedAt, ...(probePaths.length ? { probedAt: this.now() } : {}) };
    const maxAge = content.authoritative
      ? this.authoritativeMaxAgeMs
      : probePaths.length > 0
        ? this.partialMaxAgeMs
        : this.unprobeablePartialMaxAgeMs;
    // 提交前再次校验，避免等待限制探测时更早的扫描重新写回缓存。
    generation.throwIfAborted();
    signal.throwIfAborted();
    this.touch(slot, {
      observation,
      expiresAt: observedAt + maxAge,
      probePaths,
      probeSignature: signature,
      probeExtensions: 0,
    });
    return observation;
  }
}
