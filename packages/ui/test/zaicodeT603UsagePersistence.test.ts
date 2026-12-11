import assert from "node:assert/strict";
import test from "node:test";

/**
 * T-603: a rejected localStorage.setItem used to vanish into an empty catch.
 * The operator's preference was lost with no trace. These writers now report
 * the refusal through logger.warn while staying fail-closed in memory.
 *
 * console.warn must be captured BEFORE the logger module snapshots consoleFns.
 */
const warnings: string[] = [];
const originalWarn = console.warn;
console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
const { writeStoredRecentTimeFormat, writeStoredUsageDiagnostics } = await import(
  "../src/zaicode/zaicodeUsage.js"
);
console.warn = originalWarn;

function withFailingStorage(run: () => void): void {
  const original = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => null,
      setItem: () => { throw new Error("storage blocked"); },
      removeItem: () => undefined,
    },
  });
  try {
    run();
  } finally {
    if (original === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original });
  }
}

test("a blocked recent-time-format write is observable", () => {
  warnings.length = 0;
  withFailingStorage(() => writeStoredRecentTimeFormat("24h"));
  assert.ok(warnings.some((line) => line.includes("could not persist recent time format")));
});

test("a blocked diagnostics write is observable", () => {
  warnings.length = 0;
  withFailingStorage(() => writeStoredUsageDiagnostics(true));
  assert.ok(warnings.some((line) => line.includes("could not persist diagnostics preference")));
});
