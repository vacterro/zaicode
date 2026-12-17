import assert from "node:assert/strict";
import test from "node:test";
import { queueCapacity } from "../src/zaicode/zaicodeQueueCapacity.js";

test("T52: scheduler headroom reacts to runtime roots, CPU load, RAM and queue age", () => {
  const available = { cpus: 12, idle: 1, freeBytes: 16 * 1024 ** 3, processes: 0, running: 0, age: 120_000 };
  assert.equal(queueCapacity(available), 11);
  assert.equal(queueCapacity({ ...available, processes: 9 }), 2);
  assert.equal(queueCapacity({ ...available, idle: 0 }), 1);
  assert.equal(queueCapacity({ ...available, freeBytes: 1 }), 1);
  assert.ok(queueCapacity({ ...available, age: 0 }) < queueCapacity(available));
});
