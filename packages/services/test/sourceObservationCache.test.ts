import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  type ObservedSourceIdentity,
  SourceObservationCache,
} from "../src/zaicode/sourceObservationCache.js";

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-source-observation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function authoritative(identity: string): ObservedSourceIdentity {
  return { identity, authoritative: true, limitations: [] };
}

test("an unchanged authoritative workspace is observed once per bounded age", async () => {
  let now = 1_000_000;
  let collections = 0;
  const cache = new SourceObservationCache(
    async () => {
      collections += 1;
      return authoritative("content:stable");
    },
    { now: () => now, authoritativeMaxAgeMs: 1_000 },
  );

  assert.equal((await cache.observe("/repo/a")).identity, "content:stable");
  for (let tick = 1; tick <= 20; tick += 1) {
    now += 40;
    assert.equal((await cache.observe("/repo/a")).identity, "content:stable");
  }
  assert.equal(collections, 1, "twenty heartbeat ticks must not rescan");
  assert.equal(cache.stats().cacheHits, 20);

  now += 1_001;
  assert.equal((await cache.observe("/repo/a")).identity, "content:stable");
  assert.equal(collections, 2, "the bounded reconciliation must still run");
});

test("fresh verification bypasses the cached observation", async () => {
  let collections = 0;
  const freshes: boolean[] = [];
  const cache = new SourceObservationCache(
    async (_path, _signal, fresh) => {
      collections += 1;
      freshes.push(fresh);
      return authoritative("content:stable");
    },
    { authoritativeMaxAgeMs: 60_000 },
  );
  await cache.observe("/repo/a");
  await cache.observe("/repo/a", { fresh: true });
  assert.equal(collections, 2);
  assert.deepEqual(freshes, [false, true]);
});

test("a known source mutation invalidates only its workspace", async () => {
  let collectionsA = 0;
  let collectionsB = 0;
  const cache = new SourceObservationCache(async (path) => {
    if (path === "/repo/a") collectionsA += 1;
    else collectionsB += 1;
    return authoritative(`content:${path}`);
  });
  await cache.observe("/repo/a");
  await cache.observe("/repo/b");
  cache.invalidate("/repo/a");
  await cache.observe("/repo/a");
  await cache.observe("/repo/b");
  assert.equal(collectionsA, 2);
  assert.equal(collectionsB, 1, "a sibling must stay cached");
});

test("concurrent callers share one collection", async () => {
  let collections = 0;
  let release!: (value: ObservedSourceIdentity) => void;
  const cache = new SourceObservationCache(async () => {
    collections += 1;
    return new Promise<ObservedSourceIdentity>((resolve) => {
      release = resolve;
    });
  });
  const pending = Array.from({ length: 8 }, () => cache.observe("/repo/a"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  release(authoritative("content:one"));
  const results = await Promise.all(pending);
  assert.equal(collections, 1);
  assert.deepEqual(new Set(results.map((entry) => entry.identity)), new Set(["content:one"]));
});

test("a cancelled waiter does not cancel a collection another caller needs", async () => {
  let collections = 0;
  let internalSignal: AbortSignal | undefined;
  let release!: (value: ObservedSourceIdentity) => void;
  const cache = new SourceObservationCache(async (_path, signal) => {
    collections += 1;
    internalSignal = signal;
    return new Promise<ObservedSourceIdentity>((resolve) => {
      release = resolve;
    });
  });
  const owner = cache.observe("/repo/a");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const controller = new AbortController();
  const waiter = cache.observe("/repo/a", { signal: controller.signal });
  controller.abort(new Error("waiter went away"));
  await assert.rejects(waiter);
  assert.equal(internalSignal?.aborted, false);
  release(authoritative("content:one"));
  assert.equal((await owner).identity, "content:one");
  assert.equal(collections, 1);
});

test("cancelling the last waiter cancels the collection", async () => {
  let observedAbort = false;
  const cache = new SourceObservationCache(async (_path, signal) => {
    return new Promise<ObservedSourceIdentity>((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        observedAbort = true;
        reject(new Error("collector aborted"));
      }, { once: true });
    });
  });
  const controller = new AbortController();
  const pending = cache.observe("/repo/a", { signal: controller.signal });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort(new Error("no consumers left"));
  await assert.rejects(pending);
  assert.equal(observedAbort, true);
});

test("a partial observation probes its limitation and recovers when it changes", async (t) => {
  const dir = workspace(t);
  const limitationPath = join(dir, "blocked", "file.ts");
  mkdirSync(join(dir, "blocked"), { recursive: true });
  writeFileSync(limitationPath, "one");

  let now = 1_000_000;
  let authoritativeNow = false;
  let collections = 0;
  const cache = new SourceObservationCache(
    async () => {
      collections += 1;
      return authoritativeNow
        ? authoritative("content:recovered")
        : {
            identity: "partial:content:blocked",
            authoritative: false,
            limitations: ["unreadable-source:blocked/file.ts"],
          };
    },
    { now: () => now, partialMaxAgeMs: 100, maxProbeExtensions: 100 },
  );

  const firstObservation = await cache.observe(dir);
  assert.equal(firstObservation.identity, "partial:content:blocked");
  for (let tick = 1; tick <= 10; tick += 1) {
    now += 101;
    const reused = await cache.observe(dir);
    assert.equal(reused.identity, "partial:content:blocked");
    assert.equal(reused.observedAt, firstObservation.observedAt);
    assert.equal(reused.probedAt, now);
  }
  assert.equal(collections, 1, "an unchanged limitation must not rescan every tick");
  assert.equal(cache.stats().probeHits, 10);

  writeFileSync(limitationPath, "changed");
  authoritativeNow = true;
  now += 101;
  assert.equal((await cache.observe(dir)).identity, "content:recovered");
  assert.equal(collections, 2, "correcting the limitation must recover immediately");
});

test("an unprobeable partial observation is reconciled by a bounded age", async () => {
  let now = 1_000_000;
  let collections = 0;
  const cache = new SourceObservationCache(
    async () => {
      collections += 1;
      return {
        identity: "partial:content:capped",
        authoritative: false,
        limitations: ["discovery-directory-cap-reached"],
      };
    },
    { now: () => now, unprobeablePartialMaxAgeMs: 1_000 },
  );
  await cache.observe("/repo/a");
  now += 500;
  await cache.observe("/repo/a");
  assert.equal(collections, 1);
  now += 501;
  await cache.observe("/repo/a");
  assert.equal(collections, 2);
});

test("S01/S02/S07: invalidation rejects readers and retains a late collector until it exits", async () => {
  const releases: Array<(value: ObservedSourceIdentity) => void> = [];
  let collections = 0;
  const cache = new SourceObservationCache(async () => {
    collections += 1;
    return new Promise<ObservedSourceIdentity>((resolve) => {
      releases.push(resolve);
    });
  });
  const first = cache.observe("/repo/a");
  await new Promise<void>((resolve) => setImmediate(resolve));
  cache.invalidate("/repo/a");
  await assert.rejects(first, { name: "SourceObservationInvalidatedError" });
  const second = cache.observe("/repo/a");
  await Promise.resolve();
  assert.equal(collections, 1, "an invalidated physical collection still owns its slot");
  releases[0]!(authoritative("content:before-mutation"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(collections, 2, "the invalidated result must not satisfy the next observation");
  releases[1]!(authoritative("content:after-mutation"));
  assert.equal((await second).identity, "content:after-mutation");
  assert.equal((await cache.observe("/repo/a")).identity, "content:after-mutation");
  assert.equal(collections, 2);
});

test("S03/S04: invalidation fences an expired entry probe and the final cache commit", async (t) => {
  const dir = workspace(t);
  let now = 0;
  const probes: Array<(signature: string) => void> = [];
  const cache = new SourceObservationCache(async () => ({
    identity: "partial:a", authoritative: false, limitations: ["unreadable-source:file.ts"],
  }), {
    now: () => now,
    partialMaxAgeMs: 1,
    fingerprintLimitations: () => new Promise((resolve) => probes.push(resolve)),
  });
  const first = cache.observe(dir);
  await new Promise<void>((resolve) => setImmediate(resolve));
  probes[0]!("same");
  assert.equal((await first).observedAt, 0);
  now = 2;
  const expired = cache.observe(dir);
  probes[1]!("same");
  cache.invalidate(dir);
  await assert.rejects(expired, { name: "SourceObservationInvalidatedError" });

  const replacement = cache.observe(dir);
  await new Promise<void>((resolve) => setImmediate(resolve));
  probes[2]!("same");
  cache.invalidate(dir);
  await assert.rejects(replacement, { name: "SourceObservationInvalidatedError" });
  const fresh = cache.observe(dir, { fresh: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(probes.length, 4, "the invalidated commit did not reinsert the entry");
  probes[3]!("same");
  await fresh;
});

test("S05/S06/S08: scoped and global invalidation see fresh-only work", async () => {
  const releases: Array<(value: ObservedSourceIdentity) => void> = [];
  const cache = new SourceObservationCache(async () => new Promise((resolve) => releases.push(resolve)));
  const a = cache.observe("/repo/a", { fresh: true });
  const b = cache.observe("/repo/b", { fresh: true });
  await Promise.resolve();
  cache.invalidate("/repo/a");
  await assert.rejects(a, { name: "SourceObservationInvalidatedError" });
  releases[0]!(authoritative("content:old"));
  releases[1]!(authoritative("content:sibling"));
  assert.equal((await b).identity, "content:sibling");
  const orphan = cache.observe("/repo/c", { fresh: true });
  await Promise.resolve();
  cache.invalidate();
  await assert.rejects(orphan, { name: "SourceObservationInvalidatedError" });
  releases[2]!(authoritative("content:orphan"));
});

test("fresh waiters share only before the scan starts and cancel independently", async () => {
  const releases: Array<(value: ObservedSourceIdentity) => void> = [];
  const scans: AbortSignal[] = [];
  const cache = new SourceObservationCache(async (_path, signal) => {
    scans.push(signal!);
    return new Promise((resolve) => releases.push(resolve));
  });
  const controller = new AbortController();
  const first = cache.observe("/repo/a", { fresh: true, signal: controller.signal });
  const same = cache.observe("/repo/a", { fresh: true });
  await Promise.resolve();
  const after = cache.observe("/repo/a", { fresh: true });
  controller.abort(new Error("first waiter deadline"));
  await assert.rejects(first, /first waiter deadline/);
  assert.equal(scans.length, 1);
  assert.equal(scans[0]?.aborted, false);
  releases[0]!(authoritative("content:a"));
  assert.equal((await same).identity, "content:a");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(scans.length, 2);
  releases[1]!(authoritative("content:b"));
  assert.equal((await after).identity, "content:b");
});

test("cache recency bounds workspace state and lexical path aliases share entries", async () => {
  let scanned = 0;
  const cache = new SourceObservationCache(async () => authoritative(`scan-${++scanned}`), { maxEntries: 2 });
  assert.equal((await cache.observe("/repo/a")).identity, "scan-1");
  assert.equal((await cache.observe("/repo/b")).identity, "scan-2");
  assert.equal((await cache.observe("/repo/a/../a")).identity, "scan-1");
  await cache.observe("/repo/c");
  assert.equal((await cache.observe("/repo/a")).identity, "scan-1");
  assert.equal((await cache.observe("/repo/b")).identity, "scan-4");
  const cancelled = AbortSignal.abort(new Error("cancelled cached observation"));
  await assert.rejects(cache.observe("/repo/a", { signal: cancelled }), /cancelled cached observation/);
});

test("collection admission enforces its physical concurrency across workspaces", async () => {
  const releases: Array<(value: ObservedSourceIdentity) => void> = [];
  let running = 0;
  let peakRunning = 0;
  const cache = new SourceObservationCache(async () => {
    peakRunning = Math.max(peakRunning, ++running);
    try {
      return await new Promise((resolve) => releases.push(resolve));
    } finally {
      running--;
    }
  }, { maxConcurrentCollections: 2 });
  const pending = Array.from({ length: 5 }, (_, index) => cache.observe(`/repo/${index}`, { fresh: true }));
  for (let index = 0; index < pending.length; index++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    releases[index]!(authoritative(`content:${index}`));
  }
  assert.deepEqual((await Promise.all(pending)).map((item) => item.identity),
    ["content:0", "content:1", "content:2", "content:3", "content:4"]);
  assert.equal(peakRunning, 2);
});
