import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  listZaicodeCustomSounds,
  stopZaicodeSoundIndexing,
  zaicodeCustomizationInfo,
  zaicodeSoundLengthCache,
} from "../src/main/zaicodeCustomization.js";
import { ZAICODE_SOUND_LENGTH_CACHE_SCHEMA, ZaicodeSoundLengthCache, zaicodeSoundLengthKey } from "../src/main/zaicodeSoundLengthCache.js";

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const moduleUrl = pathToFileURL(join(desktopRoot, "src", "main", "zaicodeCustomization.ts")).href;

function wav(samples: number): Buffer {
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(22050, 24);
  buf.writeUInt32LE(44100, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function fixture(count: number): { root: string; info: ReturnType<typeof zaicodeCustomizationInfo>; cachePath: string } {
  const root = mkdtempSync(join(tmpdir(), "zaicode-length-cache-"));
  const info = zaicodeCustomizationInfo(root, "env-dir");
  mkdirSync(info.soundsDir, { recursive: true });
  for (let i = 0; i < count; i++) writeFileSync(join(info.soundsDir, `tone-${String(i).padStart(3, "0")}.wav`), wav(2205 + i));
  return { root, info, cachePath: join(root, "cache", "zaicode-sound-lengths.json") };
}

function cacheFile(path: string): { schema?: unknown; entries?: Record<string, number> } {
  return JSON.parse(readFileSync(path, "utf8")) as { schema?: unknown; entries?: Record<string, number> };
}

function listed(info: ReturnType<typeof zaicodeCustomizationInfo>, options: Parameters<typeof listZaicodeCustomSounds>[1]) {
  return new Promise<{ first: Awaited<ReturnType<typeof listZaicodeCustomSounds>> }>((resolve, reject) => {
    let first: Awaited<ReturnType<typeof listZaicodeCustomSounds>> | undefined;
    let done = false;
    listZaicodeCustomSounds(info, { ...options, onBackgroundIndexed: () => (first ? resolve({ first }) : (done = true)) }).then((result) => {
      first = result;
      if (done || result.sounds.every((sound) => sound.seconds >= 0)) resolve({ first });
    }, reject);
  });
}

/** Runs one list call in a separate Node process: nothing in this process's memory can answer for it. */
function freshProcess(root: string, cachePath: string, budget: number): { listed: number; known: number; reads: number } {
  const script = join(root, "fresh-process.mjs");
  writeFileSync(
    script,
    `const m = await import(${JSON.stringify(moduleUrl)});
const info = m.zaicodeCustomizationInfo(${JSON.stringify(root)}, "env-dir");
const result = await m.listZaicodeCustomSounds(info, { cachePath: ${JSON.stringify(cachePath)}, maxUncachedHeaderReads: ${budget} });
const reads = m.zaicodeSoundLengthCache(${JSON.stringify(cachePath)}).headerReads;
await m.stopZaicodeSoundIndexing();
process.stdout.write(JSON.stringify({ listed: result.sounds.length, known: result.sounds.filter((s) => s.seconds > 0).length, reads }));
`,
  );
  const out = execFileSync(process.execPath, ["--import", "tsx", "--disable-warning=DEP0205", script], { cwd: desktopRoot, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").at(-1)!) as { listed: number; known: number; reads: number };
}

test("a cold list reads exactly the configured number of headers before it returns", async () => {
  const { root, info, cachePath } = fixture(40);
  try {
    const { first } = await listed(info, { cachePath, maxUncachedHeaderReads: 8 });
    assert.equal(first.sounds.length, 40);
    assert.equal(first.sounds.filter((sound) => sound.seconds >= 0).length, 8, "a budget of eight is eight, not a batch of sixteen");
    assert.equal(zaicodeSoundLengthCache(cachePath).headerReads, 40, "every file read once in all, foreground and background");
  } finally {
    await stopZaicodeSoundIndexing();
    rmSync(root, { recursive: true, force: true });
  }
});

test("lengths survive a restart: a separate process answers from the cache file without reading a header", async () => {
  const { root, info, cachePath } = fixture(30);
  try {
    await listed(info, { cachePath, maxUncachedHeaderReads: 4 });
    await stopZaicodeSoundIndexing();
    const saved = cacheFile(cachePath);
    assert.equal(saved.schema, ZAICODE_SOUND_LENGTH_CACHE_SCHEMA);
    assert.equal(Object.keys(saved.entries ?? {}).length, 30);
    const warm = freshProcess(root, cachePath, 0);
    assert.deepEqual(warm, { listed: 30, known: 30, reads: 0 });
  } finally {
    await stopZaicodeSoundIndexing();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a corrupt or half-written cache file starts empty and is replaced by a whole one", async () => {
  const { root, info, cachePath } = fixture(5);
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, '{"schema":"zaicode-sound-lengths/2","entries":{"C:\\\\x.wav|1|2');
    const { first } = await listed(info, { cachePath });
    assert.equal(first.sounds.every((sound) => sound.seconds > 0), true);
    await stopZaicodeSoundIndexing();
    assert.equal(Object.keys(cacheFile(cachePath).entries ?? {}).length, 5);
    assert.deepEqual(readdirSync(dirname(cachePath)).filter((name) => name.endsWith(".tmp")), [], "no temporary file left");
  } finally {
    await stopZaicodeSoundIndexing();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a second scan while the first one indexes is queued, not dropped", { timeout: 20_000 }, async () => {
  const one = fixture(30);
  const two = fixture(30);
  const cachePath = join(one.root, "shared-cache.json");
  try {
    const first = listed(one.info, { cachePath, maxUncachedHeaderReads: 0 });
    const second = listed(two.info, { cachePath, maxUncachedHeaderReads: 0 });
    await Promise.all([first, second]);
    await stopZaicodeSoundIndexing();
    assert.equal(Object.keys(cacheFile(cachePath).entries ?? {}).length, 60, "both folders measured");
  } finally {
    await stopZaicodeSoundIndexing();
    rmSync(one.root, { recursive: true, force: true });
    rmSync(two.root, { recursive: true, force: true });
  }
});

test("renamed, deleted and changed files leave no stale length behind", async () => {
  const { root, info, cachePath } = fixture(6);
  try {
    await listed(info, { cachePath });
    renameSync(join(info.soundsDir, "tone-000.wav"), join(info.soundsDir, "renamed.wav"));
    rmSync(join(info.soundsDir, "tone-001.wav"));
    writeFileSync(join(info.soundsDir, "tone-002.wav"), wav(9999));
    const { first } = await listed(info, { cachePath });
    await stopZaicodeSoundIndexing();
    const keys = Object.keys(cacheFile(cachePath).entries ?? {});
    assert.equal(keys.length, 5);
    assert.equal(keys.some((key) => key.includes("tone-000.wav") || key.includes("tone-001.wav")), false);
    const changed = first.sounds.find((sound) => sound.path === "tone-002.wav")?.seconds ?? 0;
    assert.ok(Math.abs(changed - 9999 / 22050) < 0.001, `changed file measured again (${changed})`);
  } finally {
    await stopZaicodeSoundIndexing();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file that changes between the scan and its background read is not cached under the old identity", async () => {
  const { root, info, cachePath } = fixture(3);
  try {
    const file = join(info.soundsDir, "tone-002.wav");
    let reads = 0;
    const cache = new ZaicodeSoundLengthCache(cachePath, async () => {
      reads += 1;
      return 1;
    });
    const facts = { fullPath: file, bytes: wav(2207).length, mtimeMs: 1 };
    utimesSync(file, new Date(), new Date(5_000));
    await new Promise<void>((resolve) => cache.enqueue([facts], resolve));
    assert.equal(reads, 0, "the stale identity was not read");
    assert.equal(cache.get(facts), undefined);
    assert.equal(existsSync(cachePath), false, "nothing to write");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the cache stays bounded and drops the least recently used lengths first", async () => {
  const cache = new ZaicodeSoundLengthCache(undefined, async (file) => file.bytes, { maxEntries: 3 });
  const facts = (n: number) => ({ fullPath: `C:\\s\\${n}.wav`, bytes: n, mtimeMs: 1 });
  for (const n of [1, 2, 3]) await cache.measure(facts(n));
  assert.equal(cache.get(facts(1)), 1, "touching 1 makes 2 the oldest");
  await cache.measure(facts(4));
  assert.equal(cache.size, 3);
  assert.equal(cache.get(facts(2)), undefined);
  assert.equal(cache.get(facts(1)), 1);
});

test("two scans asking for one file share a single header read", async () => {
  let reads = 0;
  const cache = new ZaicodeSoundLengthCache(undefined, async () => {
    reads += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return 2;
  });
  const file = { fullPath: "C:\\s\\a.wav", bytes: 10, mtimeMs: 1 };
  assert.deepEqual(await Promise.all([cache.measure(file), cache.measure(file)]), [2, 2]);
  assert.equal(reads, 1);
});

test("stop ends background reading and writes what was measured", async () => {
  const { root, info, cachePath } = fixture(40);
  try {
    let reads = 0;
    const facts = readdirSync(info.soundsDir).map((name) => {
      const fullPath = join(info.soundsDir, name);
      utimesSync(fullPath, new Date(), new Date(1_000_000));
      return { fullPath, bytes: readFileSync(fullPath).length, mtimeMs: 1_000_000 };
    });
    const cache = new ZaicodeSoundLengthCache(
      cachePath,
      async () => {
        reads += 1;
        return 1;
      },
      { batch: 4, pauseMs: 30 },
    );
    cache.enqueue(facts);
    await new Promise((resolve) => setTimeout(resolve, 45));
    await cache.stop();
    const after = reads;
    assert.ok(after > 0 && after < 40, `stopped part-way (read ${after})`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(reads, after, "no read after stop");
    assert.equal(Object.keys(cacheFile(cachePath).entries ?? {}).length, after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a first-version cache file is still read, and a killed write's old temporary file is removed", async () => {
  const { root, cachePath } = fixture(0);
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const key = zaicodeSoundLengthKey({ fullPath: "C:\\s\\a.wav", bytes: 10, mtimeMs: 1 });
    writeFileSync(cachePath, JSON.stringify({ [key]: 1.5 }));
    const leftover = `${cachePath}.4242.1.tmp`;
    writeFileSync(leftover, "{");
    utimesSync(leftover, new Date(), new Date(Date.now() - 120_000));
    const fresh = `${cachePath}.4243.1.tmp`;
    writeFileSync(fresh, "{");
    const cache = new ZaicodeSoundLengthCache(cachePath, async () => -1);
    await cache.load();
    assert.equal(cache.get({ fullPath: "C:\\s\\a.wav", bytes: 10, mtimeMs: 1 }), 1.5);
    assert.equal(existsSync(leftover), false);
    assert.equal(existsSync(fresh), true, "a temporary file a running write may own is kept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
