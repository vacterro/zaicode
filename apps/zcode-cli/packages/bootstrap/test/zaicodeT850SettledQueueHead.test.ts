// Run: node --import tsx --test test/zaicodeT850SettledQueueHead.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { settleLedgerSettledQueueHead } from "../src/zcode-protocol/session-queue-eligibility.js";

// T-850 (X-2 13): a "promoting" head left by a failed promotion commit held the whole queue, because the
// auto-drain promotes only a "queued" head. The ledger knows whether that input already ran.

function subject(row: { sessionID: string; status: string } | null | "throws") {
  const dropped: Array<{ queueItemId: string; promoted: boolean }> = [];
  const context: any = {
    deps: {
      sessionStore: {
        getSessionInputById: async () => {
          if (row === "throws") throw new Error("store offline");
          return row;
        },
      },
    },
    logger: { warn() {}, info() {} },
    v4Gateway: {
      dropSettledQueueItem: (_sessionId: string, queueItemId: string, promoted: boolean) =>
        dropped.push({ queueItemId, promoted }),
    },
  };
  return { context, dropped };
}

test("T-850: a head the ledger shows as promoted is dropped as delivered", async () => {
  const s = subject({ sessionID: "s-1", status: "promoted" });
  assert.equal(await settleLedgerSettledQueueHead(s.context, "s-1", "q-1"), true);
  assert.deepEqual(s.dropped, [{ queueItemId: "q-1", promoted: true }]);
});

test("T-850: cancelled, discarded and failed heads are dropped as not delivered", async () => {
  for (const status of ["cancelled", "discarded", "failed"]) {
    const s = subject({ sessionID: "s-1", status });
    assert.equal(await settleLedgerSettledQueueHead(s.context, "s-1", "q-1"), true, status);
    assert.deepEqual(s.dropped, [{ queueItemId: "q-1", promoted: false }], status);
  }
});

test("T-850: an input still admitted, another session's row, a missing row or a failed read is left alone", async () => {
  for (const row of [{ sessionID: "s-1", status: "admitted" }, { sessionID: "s-2", status: "promoted" }, null, "throws"] as const) {
    const s = subject(row as any);
    assert.equal(await settleLedgerSettledQueueHead(s.context, "s-1", "q-1"), false, JSON.stringify(row));
    assert.deepEqual(s.dropped, [], JSON.stringify(row));
  }
});
