import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeHostGoalBudgetRecord } from "@zcode/shared";

/**
 * T-661 / SAIHANDOFF MODE 2 §12: the renderer is a projection of the Host-owned
 * goal budget, not its owner. These tests pin the three properties the operator
 * needs for a multiday campaign: a renderer that just started learns what the
 * Host already charged, its own stale cache can never enlarge the budget, and
 * every write reaches the Host instead of stopping at localStorage.
 *
 * The Host is faked as the authority (it stores what it is given); the store's
 * own invariants are pinned in the desktop test suite.
 */

const INTENT = "p1::s1::cc all";
const continuations: Record<string, number> = {};
const meta: Record<string, unknown> = {};
const raw = new Map<string, string>([
  ["zaicode-goal-budget-v1", JSON.stringify(continuations)],
  ["zaicode-goal-budget-meta-v1", JSON.stringify(meta)],
]);
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => raw.get(key) ?? null,
  setItem: (key: string, value: string) => void raw.set(key, value),
  removeItem: (key: string) => void raw.delete(key),
};

interface WriteRequest {
  intentId: string;
  record: ZaicodeHostGoalBudgetRecord | null;
  allowReset?: boolean;
}

const hostRecords = new Map<string, ZaicodeHostGoalBudgetRecord>();
const hostWrites: WriteRequest[] = [];
(globalThis as { window?: unknown }).window = {
  zcode: {
    readHostGoalBudget: async () => ({ records: [...hostRecords.values()] }),
    writeHostGoalBudget: async (request: WriteRequest) => {
      hostWrites.push(request);
      const durable = hostRecords.get(request.intentId);
      // The real Host refuses a spend regression unless the caller declares a reset.
      if (
        request.record &&
        durable &&
        request.allowReset !== true &&
        request.record.continuations < durable.continuations
      ) {
        throw new Error("BUDGET_SPEND_REGRESSION_REFUSED: spent continuations may not decrease");
      }
      if (request.record) hostRecords.set(request.intentId, request.record);
      else hostRecords.delete(request.intentId);
      return { record: request.record, keptDurable: false };
    },
  },
};

const ledgers = await import("../src/zaicode/zaicodeGoalLedgers.js");
const bridge = await import("../src/zaicode/zaicodeHostGoalBudget.js");

function seedLocal(intentId: string, spent: number, startedAtMs: number): void {
  raw.set("zaicode-goal-budget-v1", JSON.stringify({ [intentId]: spent }));
  raw.set(
    "zaicode-goal-budget-meta-v1",
    JSON.stringify({
      [intentId]: {
        startedAtMs,
        activeExecutionMs: 0,
        providerWaitMs: 0,
        tokensUsed: 0,
        noProgressCount: 0,
      },
    }),
  );
}

function durableRecord(spent: number, startedAtMs: number): ZaicodeHostGoalBudgetRecord {
  return {
    intentId: INTENT,
    continuations: spent,
    startedAtMs,
    activeExecutionMs: 0,
    providerWaitMs: 0,
    tokensUsed: 0,
    noProgressCount: 0,
    updatedAt: 1,
  };
}

/** A renderer that just started: no local cache, no hydration, no intent table. */
function startFreshRenderer(): void {
  raw.set("zaicode-goal-budget-v1", JSON.stringify({}));
  raw.set("zaicode-goal-budget-meta-v1", JSON.stringify({}));
  ledgers.resetZaicodeGoalLedgersForTest();
  hostWrites.length = 0;
}

test("a renderer that just started adopts the campaign the Host already charged", async () => {
  hostRecords.set(INTENT, durableRecord(19, 1_000_000));
  startFreshRenderer();

  assert.equal(
    ledgers.readZaicodeGoalBudgetRecord(INTENT),
    null,
    "before hydration this renderer knows nothing, which is not zero spend",
  );
  assert.equal(await bridge.hydrateZaicodeHostGoalBudget(), true, "the Host answered");
  const restored = ledgers.readZaicodeGoalBudgetRecord(INTENT);
  assert.equal(restored?.continuations, 19, "the durable spend is adopted");
  assert.equal(restored?.startedAtMs, 1_000_000, "and so is the campaign start");
});

test("a stale local cache cannot enlarge the budget the Host already charged", async () => {
  hostRecords.set(INTENT, durableRecord(19, 1_000_000));
  startFreshRenderer();
  // The renderer's cached copy says the campaign spent 3 and started later.
  seedLocal(INTENT, 3, 5_000_000);
  await bridge.hydrateZaicodeHostGoalBudget();

  const record = ledgers.readZaicodeGoalBudgetRecord(INTENT);
  assert.equal(record?.continuations, 19, "the more spent campaign wins");
  assert.equal(record?.startedAtMs, 1_000_000, "the earlier start wins, so elapsed cannot renew");
});

test("spend is written through to the Host, and a reset declares itself", async () => {
  hostRecords.clear();
  startFreshRenderer();

  ledgers.writeZaicodeGoalContinuationLedger(INTENT, 7);
  assert.deepEqual(
    hostWrites.map((write) => [
      write.intentId,
      write.record?.continuations,
      write.allowReset === true,
    ]),
    [[INTENT, 7, false]],
    "one continuation write reaches the Host as ordinary spend",
  );

  ledgers.writeZaicodeGoalBudgetRecord(INTENT, null);
  assert.equal(hostWrites.at(-1)?.record, null, "a clear is sent as a clear");
  assert.equal(hostWrites.at(-1)?.allowReset, true, "and it carries the operator's reset");
});

test("a refused write drops the optimistic mirror entry instead of widening the budget", async () => {
  hostRecords.clear();
  hostRecords.set(INTENT, durableRecord(19, 1_000_000));
  startFreshRenderer();
  await bridge.hydrateZaicodeHostGoalBudget();
  assert.equal(bridge.zaicodeHostGoalBudgetMirror(INTENT)?.continuations, 19, "the Host value is held");

  // A renderer that lost its cache posts a smaller number and is refused.
  await bridge.writeZaicodeHostGoalBudget(INTENT, durableRecord(3, 1_000_000));

  assert.equal(
    bridge.zaicodeHostGoalBudgetMirror(INTENT)?.continuations,
    19,
    "the mirror converges back on the durable spend, not the rejected one",
  );
  assert.equal(
    ledgers.readZaicodeGoalBudgetRecord(INTENT)?.continuations,
    19,
    "so the continuation gate still sees the budget the Host actually charged",
  );
});

test("without a Host the renderer keeps its local accounting", () => {
  const saved = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = undefined;
  try {
    startFreshRenderer();
    assert.equal(bridge.zaicodeHostGoalBudgetAvailable(), false, "no Host bridge here");
    ledgers.writeZaicodeGoalContinuationLedger(INTENT, 4);
    assert.equal(ledgers.readZaicodeGoalBudgetRecord(INTENT)?.continuations, 4, "local spend stands");
    assert.equal(hostWrites.length, 0, "and nothing was posted anywhere");
  } finally {
    (globalThis as { window?: unknown }).window = saved;
  }
});
