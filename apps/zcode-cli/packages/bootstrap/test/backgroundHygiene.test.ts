import assert from "node:assert/strict";
import test from "node:test";
import { runHostBackgroundHygiene } from "../src/zcode-protocol/background-hygiene.js";

function session(runtime: Record<string, unknown>, marker: object) {
  return { app: { runtime }, createdAt: 1, marker };
}

test("H3 host tick reconciles only existing sessions with the owner method", async () => {
  const stopped: string[] = [];
  const first = session({
    reconcileHostBackgroundTasks: async () => {
      stopped.push("first");
      return { candidates: ["a"], stopped: ["a"], failed: [] };
    },
  }, {});
  const second = session({}, {});
  const sessions = new Map([["s1", first as never], ["s2", second as never]]);
  const result = await runHostBackgroundHygiene(sessions);
  assert.deepEqual(result, { sessions: 1, candidates: 1, stopped: 1, failed: 0 });
  assert.deepEqual(stopped, ["first"]);
});

test("H4 one failed host reconciliation cannot block other sessions", async () => {
  const sessions = new Map([
    ["s1", session({ reconcileHostBackgroundTasks: async () => { throw new Error("owner failed"); } }, {}) as never],
    ["s2", session({ reconcileHostBackgroundTasks: async () => ({ candidates: ["b"], stopped: [], failed: ["b"] }) }, {}) as never],
  ]);
  const result = await runHostBackgroundHygiene(sessions);
  assert.deepEqual(result, { sessions: 2, candidates: 1, stopped: 0, failed: 1 });
});
