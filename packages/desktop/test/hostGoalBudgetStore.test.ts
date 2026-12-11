import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  HostGoalBudgetStoreError,
  createHostGoalBudgetStore,
} from "../src/main/hostGoalBudgetStore.js";
import type { ZaicodeHostGoalBudgetRecord } from "@zcode/shared";

/**
 * T-661 / SAIHANDOFF MODE 2 §12: the multiday campaign budget was owned by the
 * renderer's localStorage, so anything that could clear, disable or rewind that
 * store could hand the same objective a brand-new envelope. These tests pin the
 * Host as the owner: durable across a restart, spend that never decreases
 * without a declared operator reset, and a campaign start that never moves
 * forward.
 */

function budgetFile(t: { after: (fn: () => void) => void }): string {
  const base = mkdtempSync(join(tmpdir(), "zaicode-host-goal-budget-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return join(base, "zaicode-host-goal-budget.json");
}

function record(
  overrides: Partial<ZaicodeHostGoalBudgetRecord> = {},
): ZaicodeHostGoalBudgetRecord {
  return {
    intentId: "proj::sess::cc all",
    continuations: 19,
    startedAtMs: 1_000_000,
    activeExecutionMs: 0,
    providerWaitMs: 0,
    tokensUsed: 0,
    noProgressCount: 0,
    updatedAt: 0,
    ...overrides,
  };
}

test("the campaign budget survives a Host restart", (t) => {
  const filePath = budgetFile(t);
  const first = createHostGoalBudgetStore({ filePath, hostGeneration: "host-1" });
  first.write("proj::sess::cc all", record());

  // A restart is a new store over the same durable file.
  const restarted = createHostGoalBudgetStore({ filePath, hostGeneration: "host-2" });
  const [restored] = restarted.read(["proj::sess::cc all"]);
  assert.equal(restored?.continuations, 19, "the spent continuations come back");
  assert.equal(restored?.startedAtMs, 1_000_000, "and so does the campaign start");
  assert.equal(
    JSON.parse(readFileSync(filePath, "utf8")).records.length,
    1,
    "the record was committed to disk, not only to memory",
  );
});

test("a smaller spent count is refused without an operator reset", (t) => {
  const store = createHostGoalBudgetStore({ filePath: budgetFile(t) });
  store.write("proj::sess::cc all", record());

  assert.throws(
    () => store.write("proj::sess::cc all", record({ continuations: 2 })),
    (error: unknown) =>
      error instanceof HostGoalBudgetStoreError &&
      error.code === "BUDGET_SPEND_REGRESSION_REFUSED",
    "a renderer cannot hand itself a fresh budget by writing a smaller number",
  );
  assert.equal(store.read(["proj::sess::cc all"])[0]?.continuations, 19, "the durable spend stands");

  // The operator's fresh submission is a declared reset, and it is allowed.
  store.write("proj::sess::cc all", record({ continuations: 0 }), { allowReset: true });
  assert.equal(store.read(["proj::sess::cc all"])[0]?.continuations, 0, "a reset starts at zero");
});

test("a later campaign start cannot renew the elapsed envelope", (t) => {
  const store = createHostGoalBudgetStore({ filePath: budgetFile(t) });
  store.write("proj::sess::cc all", record({ continuations: 4 }));

  // A renderer that lost its cache proposes "the campaign just started".
  const result = store.write(
    "proj::sess::cc all",
    record({ continuations: 4, startedAtMs: 9_000_000 }),
  );
  assert.equal(result.keptDurable, true, "the Host reports that it kept its own start");
  assert.equal(
    store.read(["proj::sess::cc all"])[0]?.startedAtMs,
    1_000_000,
    "moving the start forward would renew a spent 72h envelope for free",
  );
});

test("a corrupt ledger fails closed instead of reporting no spend", (t) => {
  const filePath = budgetFile(t);
  writeFileSync(filePath, "{ not json", "utf8");
  const store = createHostGoalBudgetStore({ filePath });
  assert.throws(
    () => store.read([]),
    (error: unknown) =>
      error instanceof HostGoalBudgetStoreError && error.code === "BUDGET_STATE_UNAVAILABLE",
    "an unreadable ledger is unknown budget, never an empty one",
  );
  assert.throws(
    () => store.write("proj::sess::cc all", record()),
    (error: unknown) =>
      error instanceof HostGoalBudgetStoreError && error.code === "BUDGET_STATE_UNAVAILABLE",
    "and no new spend can be certified over it",
  );
});

test("clearing a campaign requires an explicit reset and stays scoped", (t) => {
  const store = createHostGoalBudgetStore({ filePath: budgetFile(t) });
  store.write("proj::a::cc all", record({ intentId: "proj::a::cc all" }));
  store.write("proj::b::cc all", record({ intentId: "proj::b::cc all" }));

  assert.throws(
    () => store.write("proj::a::cc all", null),
    (error: unknown) =>
      error instanceof HostGoalBudgetStoreError &&
      error.code === "BUDGET_SPEND_REGRESSION_REFUSED",
    "an undeclared clear is a budget rewind",
  );

  store.write("proj::a::cc all", null, { allowReset: true });
  assert.deepEqual(
    store.read([]).map((entry) => entry.intentId),
    ["proj::b::cc all"],
    "only the named campaign was forgotten",
  );
});

test("an empty read returns the whole durable ledger", (t) => {
  const store = createHostGoalBudgetStore({ filePath: budgetFile(t) });
  store.write("proj::a::cc all", record({ intentId: "proj::a::cc all" }));
  store.write("proj::b::cc all", record({ intentId: "proj::b::cc all" }));
  assert.equal(store.read([]).length, 2, "hydration reads the ledger in one call");
  assert.equal(
    store.read(["proj::b::cc all"]).length,
    1,
    "and a caller can narrow it to the intents it cares about",
  );
});
