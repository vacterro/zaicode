import assert from "node:assert/strict";
import { test } from "node:test";
import type { ResourceUsageSnapshot } from "@zcode/shared";
import { createResourceManagerSamplingSession } from "../src/main/resourceManagerSamplingSession.js";

function snapshot(sampledAt: number): ResourceUsageSnapshot {
  return {
    sampledAt,
    logicalCpuCount: 16,
    system: { cpuPercent: 6.25, memoryTotalBytes: 1024, memoryUsedBytes: 512 },
    app: { cpuPercent: 6.25, memoryBytes: 256 },
    processes: [],
  };
}

test("active consumers share one request and cache until the sampling interval elapses", async () => {
  let now = 0;
  let requests = 0;
  let stops = 0;
  const sampler = createResourceManagerSamplingSession({
    now: () => now,
    onStop: () => { stops++; },
    sample: async () => snapshot(++requests),
  });
  sampler.activate(1);
  sampler.activate(2);
  await assert.rejects(sampler.read(3), /inactive/);
  const [first, second] = await Promise.all([sampler.read(1), sampler.read(2)]);
  assert.equal(first, second);
  sampler.release(1);
  await assert.rejects(sampler.read(1), /inactive/);
  assert.equal(await sampler.read(2), first);
  assert.equal(stops, 0);
  now += 10_000;
  assert.equal((await sampler.read(2)).sampledAt, 2);
  sampler.release(2);
  assert.equal(stops, 1);
});

test("the last release aborts the sample and isolates a late result from a new session", async () => {
  const requests: { signal: AbortSignal; resolve: (value: ResourceUsageSnapshot) => void }[] = [];
  const sampler = createResourceManagerSamplingSession({
    sample: (signal) => new Promise((resolve) => requests.push({ signal, resolve })),
    onStop: () => {},
  });
  sampler.activate(1);
  const first = sampler.read(1);
  sampler.release(1);
  assert.equal(requests[0]?.signal.aborted, true);
  sampler.activate(1);
  const second = sampler.read(1);
  requests[1]?.resolve(snapshot(2));
  assert.equal((await second).sampledAt, 2);
  requests[0]?.resolve(snapshot(1));
  await assert.rejects(first, { name: "AbortError" });
  assert.equal((await sampler.read(1)).sampledAt, 2);
});

test("simultaneous consumers wait for the same refresh after the old cache expires", async () => {
  let now = 0;
  let count = 0;
  const next = Promise.withResolvers<ResourceUsageSnapshot>();
  const sampler = createResourceManagerSamplingSession({
    now: () => now,
    sample: () => ++count === 1 ? Promise.resolve(snapshot(1)) : next.promise,
    onStop: () => {},
  });
  sampler.activate(1);
  sampler.activate(2);
  assert.equal((await sampler.read(1)).sampledAt, 1);
  now += 10_000;
  const first = sampler.read(1);
  const second = sampler.read(2);
  next.resolve(snapshot(2));
  assert.deepEqual((await Promise.all([first, second])).map((result) => result.sampledAt), [2, 2]);
  assert.equal(count, 2);
});
