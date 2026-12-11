import assert from "node:assert/strict";
import { test } from "node:test";
import { ZaicodeProjectResourceHistory } from "../src/zaicode-project-resource-history.js";
import type { ZaicodeProjectResourceRow } from "../src/zaicode-project-resources.js";

const row: ZaicodeProjectResourceRow = {
  workspaceKey: "test",
  workspacePath: "V:/test",
  cpuPercent: 6,
  memoryBytes: 512,
  processCount: 1,
  execution: "local",
  roles: {},
};
const idle = new Map([["test", "idle"]] as const);

test("history is bounded and ignores duplicate sample timestamps", () => {
  const history = new ZaicodeProjectResourceHistory();
  for (let second = 1; second <= 700; second++) {
    history.record(second * 1000, [{ ...row, memoryBytes: second }], idle);
  }
  history.record(700_000, [{ ...row, memoryBytes: 0 }], idle);
  const stats = history.summarize("test", 3_600_000, 700_000);
  assert.equal(stats.samples.length, 361);
  assert.equal(stats.averageCpu, 6);
  assert.equal(stats.peakRam, 700);
  assert.equal(stats.ramGrowth, 360);
});

test("idle CPU requires a continuous known idle interval and a measured CPU baseline", () => {
  const history = new ZaicodeProjectResourceHistory();
  for (let i = 1; i <= 7; i++) history.record(i * 10_000, [row], idle);
  assert(history.idleCpu("test", 70_000, 5, 60_000, 15_000));
  assert(!history.idleCpu("test", 70_000, 7, 60_000, 15_000));
  history.record(80_000, [{ ...row, cpuPercent: null }], idle);
  assert(!history.idleCpu("test", 80_000, 5, 60_000, 15_000));
  history.record(90_000, [row], new Map([["test", "working"]]));
  assert(!history.idleCpu("test", 90_000, 5, 60_000, 15_000));
  assert(!history.idleCpu("test", 120_000, 5, 60_000, 15_000));
});
