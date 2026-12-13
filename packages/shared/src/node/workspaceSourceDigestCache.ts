import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";

/**
 * T-723 §9: an unchanged workspace was re-read byte by byte on every identity
 * observation -- the Host alone repeated one workspace's partial scan 272 times.
 *
 * A digest is reused ONLY when the file's own stat identity is unchanged: same
 * device, inode, size, mtime and ctime. A file hashed within the filesystem's
 * timestamp granularity is never stored (Git's "racily clean" case), because a
 * rewrite in that window can keep every stat field identical while the bytes
 * differ.
 *
 * SAIHANDOFF-14 §2: the caller's stat alone is not a stable observation. The
 * file can change between that stat and the read, or while it is being read.
 * Every digest is therefore validated by a SECOND stat after the bytes were
 * consumed; a mismatch discards the digest and re-reads from the newer
 * identity. A file that never settles (bounded attempts) raises
 * `UnstableSourceFileError`, which callers record as explicit incomplete
 * evidence instead of caching a digest against an obsolete identity. `fresh`
 * bypasses the cache for consequential verification.
 */

const STREAM_FILE_BYTES = 256 * 1024;
/**
 * Must hold one whole scan (`DEFAULT_MAX_FILES`). Scans visit files in a fixed
 * order, so a smaller LRU evicts every entry just before it is needed again and
 * each scan re-reads the complete workspace.
 * An entry takes about 440 bytes of heap: 9 MB for 20000 files, 42 MB when full.
 */
export const MAX_CACHED_SOURCE_DIGESTS = 100_000;
const RACY_TIMESTAMP_WINDOW_MS = 2_000;
const MAX_STABLE_READ_ATTEMPTS = 3;

interface SourceDigestIdentity {
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface SourceDigestEntry extends SourceDigestIdentity {
  digest: string;
}

/**
 * The bytes did not belong to one stable file identity. The caller must treat
 * its observation as incomplete; returning a digest here would authorize an
 * identity for content that was never read as a whole.
 */
export class UnstableSourceFileError extends Error {
  readonly code = "EUNSTABLE";
  constructor(
    readonly path: string,
    readonly attempts: number,
  ) {
    super(`source file changed while it was being read: ${path}`);
    this.name = "UnstableSourceFileError";
  }
}

export interface HashSourceFileOptions {
  /** Hash and validate the bytes now, ignoring any cached digest. */
  fresh?: boolean;
  work?: SourceHashWork;
}

export interface SourceHashWork {
  statOperations: number;
  bytesHashed: number;
  bytesReused: number;
}

const sourceDigestCache = new Map<string, SourceDigestEntry>();
let sourceDigestCacheHits = 0;
let sourceDigestCacheMisses = 0;
let sourceDigestCacheEvictions = 0;
let sourceBytesReused = 0;
let sourceBytesRead = 0;

function identityOf(info: Stats): SourceDigestIdentity {
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
  };
}

function sameIdentity(left: SourceDigestIdentity, right: SourceDigestIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

/**
 * True when the metadata cannot prove that a rewrite would change the identity.
 * A missing/non-finite/zero timestamp means the filesystem does not expose the
 * field we rely on, so the file is treated like a freshly written one.
 */
function isRacy(info: Stats, now: number): boolean {
  if (!Number.isFinite(info.mtimeMs) || !Number.isFinite(info.ctimeMs)) return true;
  if (info.mtimeMs <= 0 || info.ctimeMs <= 0) return true;
  return now - Math.max(info.mtimeMs, info.ctimeMs) <= RACY_TIMESTAMP_WINDOW_MS;
}

/** Diagnostics: reuse, rereads, evictions and the bytes each path avoided. */
export function workspaceSourceIdentityDigestCacheStats(): {
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  bytesReused: number;
  bytesRead: number;
} {
  return {
    entries: sourceDigestCache.size,
    hits: sourceDigestCacheHits,
    misses: sourceDigestCacheMisses,
    evictions: sourceDigestCacheEvictions,
    bytesReused: sourceBytesReused,
    bytesRead: sourceBytesRead,
  };
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

async function hashBytes(
  path: string,
  info: Stats,
  signal?: AbortSignal,
  work?: SourceHashWork,
): Promise<string> {
  if (info.size <= STREAM_FILE_BYTES) {
    const bytes = await readFile(path, { signal });
    sourceBytesRead += bytes.length;
    if (work) work.bytesHashed += bytes.length;
    return sha256Hex(bytes);
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk);
    sourceBytesRead += chunk.length;
    if (work) work.bytesHashed += chunk.length;
  }
  return hash.digest("hex");
}

function remember(key: string, info: Stats, digest: string): void {
  if (sourceDigestCache.size >= MAX_CACHED_SOURCE_DIGESTS) {
    const oldest = sourceDigestCache.keys().next();
    if (!oldest.done) {
      sourceDigestCache.delete(oldest.value);
      sourceDigestCacheEvictions += 1;
    }
  }
  sourceDigestCache.set(key, { ...identityOf(info), digest });
}

/** Hash one source file, reusing a digest only for a stable stat identity. */
export async function hashSourceFile(
  path: string,
  info: Stats,
  signal?: AbortSignal,
  options: HashSourceFileOptions = {},
): Promise<string> {
  // The exact spelling is the key. Windows normally folds case, but a volume
  // with case-sensitive directories can hold two real files whose names differ
  // only by case; lowercasing would let them share (and overwrite) one digest.
  const key = path;
  let current = info;
  if (!options.fresh && !isRacy(info, Date.now())) {
    const cached = sourceDigestCache.get(key);
    if (cached && sameIdentity(cached, identityOf(info))) {
      // The caller's stat may already be older than the cache entry's bytes. A
      // hit is only returned after the file is re-observed at the same identity;
      // otherwise this call falls through and re-reads the changed file.
      if (options.work) options.work.statOperations++;
      const observed = await stat(path);
      signal?.throwIfAborted();
      if (sameIdentity(info, identityOf(observed))) {
        sourceDigestCacheHits += 1;
        sourceBytesReused += cached.size;
        if (options.work) options.work.bytesReused += cached.size;
        // Refresh recency: insertion-order eviction must discard the least
        // recently USED workspace, not the one that was scanned longest ago.
        sourceDigestCache.delete(key);
        sourceDigestCache.set(key, cached);
        return cached.digest;
      }
      current = observed;
    }
  }
  sourceDigestCacheMisses += 1;
  for (let attempt = 1; attempt <= MAX_STABLE_READ_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted();
    const digest = await hashBytes(path, current, signal, options.work);
    signal?.throwIfAborted();
    // Re-open the metadata: a replace during the read has a different inode, a
    // rewrite has a different size/mtime/ctime. Only a matching pair proves the
    // digest describes the bytes of the identity we are about to store.
    if (options.work) options.work.statOperations++;
    const after = await stat(path);
    signal?.throwIfAborted();
    if (sameIdentity(current, identityOf(after))) {
      if (!options.fresh && !isRacy(after, Date.now())) remember(key, after, digest);
      return digest;
    }
    current = after;
  }
  throw new UnstableSourceFileError(path, MAX_STABLE_READ_ATTEMPTS);
}
