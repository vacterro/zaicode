import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  hashSourceFile,
  UnstableSourceFileError,
  workspaceSourceIdentityDigestCacheStats,
} from "../src/node/workspaceSourceDigestCache.js";

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function workspace(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "zcode-source-digest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The cache refuses files whose timestamps are inside the racy window. */
async function waitUntilNotRacy(path: string): Promise<void> {
  const info = await stat(path);
  const remaining = 2_050 - (Date.now() - Math.max(info.mtimeMs, info.ctimeMs));
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
}

test("stable file reuses its digest and validates the observation on a hit", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "stable.txt");
  writeFileSync(path, "stable content");
  await waitUntilNotRacy(path);

  const info = await stat(path);
  const before = workspaceSourceIdentityDigestCacheStats();
  assert.equal(await hashSourceFile(path, info), digest("stable content"));
  assert.equal(await hashSourceFile(path, info), digest("stable content"));
  const after = workspaceSourceIdentityDigestCacheStats();
  assert.equal(after.misses - before.misses, 1);
  assert.equal(after.hits - before.hits, 1);
});

test("T823: a second scan of more than 20000 files reads no bytes again", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "large-workspace.txt");
  writeFileSync(path, "scanned once");
  await waitUntilNotRacy(path);
  const info = await stat(path);
  // One real file under many spellings: the exact spelling is the cache key.
  const names = Array.from({ length: 20_500 }, (_, index) =>
    `${dir}/${Array.from({ length: 15 }, (__, bit) => ((index >> bit) & 1 ? "./" : "/")).join("")}large-workspace.txt`);
  const scan = async () => {
    const before = workspaceSourceIdentityDigestCacheStats();
    for (let at = 0; at < names.length; at += 64) {
      await Promise.all(names.slice(at, at + 64).map((name) => hashSourceFile(name, info)));
    }
    const after = workspaceSourceIdentityDigestCacheStats();
    return { misses: after.misses - before.misses, hits: after.hits - before.hits };
  };
  assert.deepEqual(await scan(), { misses: names.length, hits: 0 });
  assert.deepEqual(await scan(), { misses: 0, hits: names.length });
});

test("fresh verification ignores a cached digest", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "fresh.txt");
  writeFileSync(path, "fresh content");
  await waitUntilNotRacy(path);

  const info = await stat(path);
  assert.equal(await hashSourceFile(path, info, undefined, { fresh: true }), digest("fresh content"));
  const before = workspaceSourceIdentityDigestCacheStats();
  assert.equal(await hashSourceFile(path, info, undefined, { fresh: true }), digest("fresh content"));
  const after = workspaceSourceIdentityDigestCacheStats();
  assert.equal(after.misses - before.misses, 1);
  assert.equal(after.hits - before.hits, 0);
});

test("same-size rewrite with preserved mtime never returns the stale digest", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "rewrite.txt");
  writeFileSync(path, "AAAA");
  await waitUntilNotRacy(path);

  const oldInfo = await stat(path);
  assert.equal(await hashSourceFile(path, oldInfo), digest("AAAA"));

  writeFileSync(path, "BBBB");
  utimesSync(path, oldInfo.atime, oldInfo.mtime);

  // The caller still holds the pre-rewrite stat. The file now reports the same
  // size and mtime but a different change time, so the observation must miss.
  assert.equal(await hashSourceFile(path, oldInfo), digest("BBBB"));
});

test("replacement during observation is detected by identity, not by path", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "replaced.txt");
  const replacement = join(dir, "replacement.txt");
  writeFileSync(path, "original");
  await waitUntilNotRacy(path);

  const oldInfo = await stat(path);
  assert.equal(await hashSourceFile(path, oldInfo), digest("original"));

  writeFileSync(replacement, "replacement");
  unlinkSync(path);
  renameSync(replacement, path);

  assert.equal(await hashSourceFile(path, oldInfo), digest("replacement"));
});

test("a file rewritten while it is being hashed is never cached under the old identity", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "unstable.bin");
  const size = 8 * 1024 * 1024;
  const initial = Buffer.alloc(size, 0x61);
  const rewritten = Buffer.alloc(size, 0x62);
  writeFileSync(path, initial);
  await waitUntilNotRacy(path);
  const oldInfo = await stat(path);

  let writing = true;
  const writer = (async () => {
    while (writing) {
      writeFileSync(path, rewritten);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  })();
  let outcome: string | UnstableSourceFileError;
  try {
    outcome = await hashSourceFile(path, oldInfo);
  } catch (error) {
    assert.ok(error instanceof UnstableSourceFileError, String(error));
    outcome = error;
  } finally {
    writing = false;
    await writer;
  }

  // Whether the first observation retried to completion or reported instability,
  // the settled file must be read fresh and the old identity must not serve it.
  const settled = await stat(path);
  const settledDigest = await hashSourceFile(path, settled, undefined, { fresh: true });
  assert.equal(settledDigest, await hashSourceFile(path, oldInfo));
  if (typeof outcome === "string") {
    assert.equal(outcome, settledDigest);
  }
});

test("cancellation during hashing rejects without leaving a digest", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "cancelled.bin");
  writeFileSync(path, Buffer.alloc(32 * 1024 * 1024, 0x63));
  const info = await stat(path);
  const controller = new AbortController();
  const pending = hashSourceFile(path, info, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, (error: unknown) => {
    const named = error as { name?: string; code?: string };
    return named.name === "AbortError" || named.code === "ABORT_ERR";
  });
});

test("concurrent readers agree and do not corrupt the entry", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "concurrent.txt");
  const body = "concurrent content ".repeat(40_000);
  writeFileSync(path, body);
  const info = await stat(path);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => hashSourceFile(path, info)),
  );
  assert.deepEqual(new Set(results), new Set([digest(body)]));
});

test("unsupported timestamps are treated as racy and never cached", async (t) => {
  const dir = workspace(t);
  const path = join(dir, "unreliable.txt");
  writeFileSync(path, "unreliable metadata");
  const real = await stat(path);
  const fake = {
    ...real,
    dev: real.dev,
    ino: real.ino,
    size: real.size,
    mtimeMs: 0,
    ctimeMs: 0,
  } as typeof real;

  const before = workspaceSourceIdentityDigestCacheStats();
  assert.equal(await hashSourceFile(path, fake), digest("unreliable metadata"));
  assert.equal(await hashSourceFile(path, fake), digest("unreliable metadata"));
  const after = workspaceSourceIdentityDigestCacheStats();
  assert.equal(after.misses - before.misses, 2);
  assert.equal(after.hits - before.hits, 0);
});

test("distinct case-only paths keep distinct digests where the volume supports them", async (t) => {
  const dir = workspace(t);
  const upper = join(dir, "Case.txt");
  const lower = join(dir, "case.txt");
  writeFileSync(upper, "upper");
  let distinct = true;
  try {
    writeFileSync(lower, "lower");
    distinct = readFileSync(upper, "utf8") === "upper" && readFileSync(lower, "utf8") === "lower";
  } catch {
    distinct = false;
  }
  if (!distinct) {
    t.skip("volume is case-insensitive; two case-only files cannot coexist");
    return;
  }
  const upperInfo = statSync(upper);
  const lowerInfo = statSync(lower);
  assert.equal(await hashSourceFile(upper, upperInfo), digest("upper"));
  assert.equal(await hashSourceFile(lower, lowerInfo), digest("lower"));
});
