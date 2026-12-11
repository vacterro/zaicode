import assert from "node:assert/strict";
import test from "node:test";
import { createProcessResourceTreeView, type ProcessResourceSampler } from "../src/process/processResourceTree.js";

const row = (pid: number, ppid: number, rssKb: number, cpuPercent: number) => ({
  pid,
  ppid,
  rssKb,
  cpuPercent,
  command: `p${pid}`,
});

test("R1 tree telemetry aggregates owned descendants without a second read", async () => {
  let reads = 0;
  const sampler: ProcessResourceSampler = {
    async sample() {
      reads += 1;
      return new Map(
        [
          [100, row(100, 1, 500, 2)],
          [101, row(101, 100, 300, 3.5)],
          [102, row(102, 101, 200, 1.5)],
          [200, row(200, 1, 900, 10)],
        ] as const,
      );
    },
  };
  const view = createProcessResourceTreeView(sampler, () => [100]);
  const result = await view.sample();
  assert.equal(reads, 1);
  assert.deepEqual(result?.get(100), { sampledPids: 3, rssKb: 1000, cpuPercent: 7, unknown: false });
  assert.equal(result?.has(200), false, "unrelated processes are not attributed");
});

test("R2 missing telemetry is unknown, not zero usage", async () => {
  const sampler: ProcessResourceSampler = { async sample() { return new Map(); } };
  const view = createProcessResourceTreeView(sampler, () => [404]);
  assert.deepEqual((await view.sample())?.get(404), {
    sampledPids: 0,
    rssKb: 0,
    cpuPercent: 0,
    unknown: true,
  });
});
