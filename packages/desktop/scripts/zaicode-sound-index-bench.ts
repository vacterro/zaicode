/**
 * Sound library benchmark on the real code path: `listZaicodeCustomSounds` with the desktop host's settings
 * (cache file, 24 header reads before the list returns), each run in its own Node process so no measurement
 * is answered from the memory of an earlier one.
 *
 *   node --import tsx scripts/zaicode-sound-index-bench.ts --out bench.json
 *        [--counts 0,100,1000,1311,5000] [--warm 7] [--base <folder on the disk to test>]...
 *        [--library <existing sound folder, read only>]
 *
 * Per library it records: the cold list (no cache) and when the background index completes, the header reads,
 * CPU, peak memory and the longest event-loop stall while indexing, the first custom sound read back ready to
 * play, and the warm list after a full process restart (p50/p95/max over `--warm` restarts).
 *
 * Synthetic libraries are written under `--base` and removed afterwards. `--library` is only read: its files
 * are never written, moved or deleted, and its cache file lives in the operating system's temp folder.
 * The operating system's file cache is not flushed (that needs administrator rights), so a "cold" run is cold
 * for ZAICODE's own cache, not for Windows'.
 */
import { execFileSync } from "node:child_process";
import { cpus, totalmem, tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const HOST_BUDGET = 24;
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const flags = (name: string): string[] => args.flatMap((value, at) => (args[at - 1] === name ? [value] : []));

interface RunResult {
  listMs: number;
  processToListMs: number;
  indexedMs: number | null;
  listed: number;
  knownAtList: number;
  headerReads: number;
  firstPlayableMs: number | null;
  cpuMs: number;
  maxRssMb: number;
  eventLoopMaxMs: number;
}

async function child(): Promise<void> {
  const dir = flag("--dir")!;
  const cachePath = flag("--cache")!;
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  const m = await import("../src/main/zaicodeCustomization.js");
  const info = { ...m.zaicodeCustomizationInfo(dir, "env-dir"), soundsDir: dir };
  const cpu = process.cpuUsage();
  const t0 = performance.now();
  let indexedAt: number | null = null;
  const indexed = new Promise<void>((resolve) => {
    void m
      .listZaicodeCustomSounds(info, { cachePath, maxUncachedHeaderReads: HOST_BUDGET, onBackgroundIndexed: () => ((indexedAt = performance.now()), resolve()) })
      .then((list) => {
        listed = list;
        if (list.sounds.every((sound) => sound.seconds >= 0)) resolve();
      });
  });
  let listed: Awaited<ReturnType<typeof m.listZaicodeCustomSounds>> | undefined;
  while (!listed) await new Promise((resolve) => setImmediate(resolve));
  const listAt = performance.now();
  let firstPlayableMs: number | null = null;
  const first = listed.sounds[0];
  if (first) {
    const read = await m.readZaicodeCustomSound(info, first.path);
    if (read.ok) firstPlayableMs = performance.now() - t0;
  }
  await indexed;
  const used = process.cpuUsage(cpu);
  const result: RunResult = {
    listMs: listAt - t0,
    processToListMs: listAt,
    indexedMs: indexedAt === null ? null : indexedAt - t0,
    listed: listed.sounds.length,
    knownAtList: listed.sounds.filter((sound) => sound.seconds >= 0).length,
    headerReads: m.zaicodeSoundLengthCache(cachePath).headerReads,
    firstPlayableMs,
    cpuMs: (used.user + used.system) / 1000,
    maxRssMb: process.resourceUsage().maxRSS / 1024,
    eventLoopMaxMs: loop.max / 1e6,
  };
  await m.stopZaicodeSoundIndexing();
  process.stdout.write(`\n${JSON.stringify(result)}\n`);
}

function wav(samples: number): Buffer {
  const bytes = samples * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(22050, 24);
  buf.writeUInt32LE(44100, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(bytes, 40);
  return buf;
}

function run(dir: string, cachePath: string): RunResult {
  const out = execFileSync(process.execPath, ["--import", "tsx", "--disable-warning=DEP0205", fileURLToPath(import.meta.url), "--child", "--dir", dir, "--cache", cachePath], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(out.trim().split("\n").at(-1)!) as RunResult;
}

const quantile = (values: number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? 0;
};
const round = (value: number): number => Math.round(value * 10) / 10;

function measure(label: string, dir: string, warmRuns: number) {
  const cacheRoot = mkdtempSync(join(tmpdir(), "zaicode-soundbench-cache-"));
  try {
    const cachePath = join(cacheRoot, "zaicode-sound-lengths.json");
    const cold = run(dir, cachePath);
    const warm = Array.from({ length: warmRuns }, () => run(dir, cachePath));
    const warmList = warm.map((r) => r.listMs);
    return {
      label,
      files: cold.listed,
      cold: { listMs: round(cold.listMs), knownAtList: cold.knownAtList, indexedMs: cold.indexedMs === null ? null : round(cold.indexedMs), headerReads: cold.headerReads, firstPlayableMs: cold.firstPlayableMs === null ? null : round(cold.firstPlayableMs), cpuMs: round(cold.cpuMs), maxRssMb: round(cold.maxRssMb), eventLoopMaxMs: round(cold.eventLoopMaxMs), processToListMs: round(cold.processToListMs) },
      warm: { runs: warmRuns, p50Ms: round(quantile(warmList, 0.5)), p95Ms: round(quantile(warmList, 0.95)), maxMs: round(Math.max(...warmList)), headerReadsMax: Math.max(...warm.map((r) => r.headerReads)), allKnown: warm.every((r) => r.knownAtList === r.listed), eventLoopMaxMs: round(Math.max(...warm.map((r) => r.eventLoopMaxMs))) },
    };
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
}

function diskOf(path: string): string {
  const letter = /^([A-Za-z]):/.exec(path)?.[1];
  if (!letter || process.platform !== "win32") return "unknown";
  try {
    return execFileSync("powershell.exe", ["-NoProfile", "-Command", `$d=(Get-Partition -DriveLetter ${letter}).DiskNumber; $p=Get-PhysicalDisk | Where-Object DeviceId -eq $d; '{0} {1} {2}' -f $p.FriendlyName,$p.MediaType,$p.BusType`], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

async function main(): Promise<void> {
  const counts = (flag("--counts") ?? "0,100,1000,1311,5000").split(",").map(Number);
  const warmRuns = Number(flag("--warm") ?? 7);
  const bases = flags("--base");
  if (bases.length === 0) bases.push(tmpdir());
  const rows: unknown[] = [];
  for (const base of bases) {
    const disk = diskOf(base);
    for (const count of counts) {
      const dir = mkdtempSync(join(base, "zaicode-soundbench-"));
      try {
        for (let i = 0; i < count; i++) {
          const sub = join(dir, `pack-${Math.floor(i / 200)}`);
          if (i % 200 === 0) mkdirSync(sub, { recursive: true });
          // 0.5 s to 2.5 s mono 22 kHz: 22 KB to 110 KB, the size of short cue sounds.
          writeFileSync(join(sub, `cue-${i}.wav`), wav(11025 + ((i * 7919) % 44100)));
        }
        rows.push({ disk, base, ...measure(`synthetic-${count}`, dir, warmRuns) });
        process.stderr.write(`done ${disk} ${count}\n`);
      } finally {
        if (/zaicode-soundbench-[A-Za-z0-9]{6}$/.test(dir)) rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  const library = flag("--library");
  if (library) rows.push({ disk: diskOf(library), base: library, ...measure("operator-library (read only)", library, warmRuns) });
  const report = {
    schema: "zaicode-sound-index-bench/1",
    when: new Date().toISOString(),
    node: process.version,
    cpu: `${cpus()[0]?.model ?? "?"} x${cpus().length}`,
    memoryGb: round(totalmem() / 1024 ** 3),
    hostBudget: HOST_BUDGET,
    conditions: "each run is a fresh Node process on the desktop main code path; Windows file cache not flushed; no Electron renderer",
    rows,
  };
  const out = flag("--out");
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (args.includes("--child")) await child();
else await main();
