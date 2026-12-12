import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, utimes } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { shareProcessTableReader } from "../src/process/sharedProcessTable.js";
import {
  createProcessResourceSampler,
  createProcessResourceTableReader,
} from "../src/process/processResourceSampler.js";

// SRC-610:R014 (audit H8): one machine process table serves every Host.

interface Row { pid: number; ppid: number; rssKb: number; cpuTimeMs: number; command: string }
const TABLE: Row[] = [{ pid: 10, ppid: 1, rssKb: 100, cpuTimeMs: 500, command: "app-server.exe" }];

async function withDir(run: (path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "zaicode-src610-proc-"));
  try { await run(join(dir, "table.json")); } finally { await rm(dir, { recursive: true, force: true }); }
}

test("SRC-610:R014 Hosts asked at the same moment share one table read", async () => {
  await withDir(async (path) => {
    let reads = 0;
    const slowRead = async () => {
      reads += 1;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return TABLE.map((row) => ({ ...row }));
    };
    const hosts = Array.from({ length: 4 }, () => shareProcessTableReader(slowRead, { path, pollMs: 10 }));
    const results = await Promise.all(hosts.map((read) => read()));
    assert.equal(reads, 1, "four Hosts, one PowerShell");
    for (const rows of results) {
      assert.deepEqual(rows?.map((row) => row.pid), [10]);
      assert.equal(typeof rows?.sampledAt, "number");
    }
    assert.equal(new Set(results.map((rows) => rows?.sampledAt)).size, 1, "every Host sees the same sample time");
  });
});

test("SRC-610:R014 a table younger than the TTL is reused; an older one is read again", async () => {
  await withDir(async (path) => {
    let clock = 1_000_000;
    let reads = 0;
    const read = shareProcessTableReader(async () => { reads += 1; return TABLE.map((row) => ({ ...row })); }, {
      path, ttlMs: 5_000, now: () => clock,
    });
    await read();
    clock += 4_000;
    await read();
    assert.equal(reads, 1);
    clock += 2_000;
    const again = await read();
    assert.equal(reads, 2);
    assert.equal(again?.sampledAt, clock);
  });
});

test("SRC-610:R014 a lock left by a dead Host does not block sampling", async () => {
  await withDir(async (path) => {
    await writeFile(`${path}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, old, old);
    let reads = 0;
    const read = shareProcessTableReader(async () => { reads += 1; return TABLE; }, { path, waitMs: 50, pollMs: 10 });
    const rows = await read();
    assert.equal(reads, 1);
    assert.deepEqual(rows?.map((row) => row.pid), [10]);
  });
});

test("SRC-610:R014 the sampler divides CPU by the table's own sample time", async () => {
  const tables = [
    Object.assign([{ pid: 10, ppid: 1, rssKb: 1, cpuTimeMs: 1_000, command: "x" }], { sampledAt: 10_000 }),
    Object.assign([{ pid: 10, ppid: 1, rssKb: 1, cpuTimeMs: 1_500, command: "x" }], { sampledAt: 11_000 }),
  ];
  const sampler = createProcessResourceSampler({
    readTable: async () => tables.shift(),
    now: () => 99_999,
    logicalCpuCount: 1,
  });
  await sampler.sample();
  const second = await sampler.sample();
  assert.equal(second?.get(10)?.cpuPercent, 50, "500 ms CPU over the 1 s between the two reads");
  assert.equal(second?.get(10)?.cpuSampled, true);
});

test("SRC-610:R014 the Host reader shares through a temp file; failures fall back to a direct read", async () => {
  const host = readFileSync(new URL("../../desktop/src/host/hostResourceUsage.ts", import.meta.url), "utf8");
  assert.match(host, /share: \{ path: join\(tmpdir\(\), "zaicode-process-table-v1\.json"\) \}/);
  let execs = 0;
  await withDir(async (path) => {
    const reader = createProcessResourceTableReader({
      platform: "win32",
      execFile: async () => { execs += 1; return { stdout: "10 1 4096 50000 1700000000000 app-server.exe\n" }; },
      share: { path },
    });
    const [a, b] = await Promise.all([reader(), reader()]);
    assert.equal(execs, 1);
    assert.equal(a?.[0]?.pid, 10);
    assert.equal(b?.[0]?.pid, 10);
  });
});
