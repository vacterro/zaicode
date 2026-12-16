/**
 * Shared LIMISAW limits snapshot —— typed, read-only, standalone-safe.
 *
 * Every fixture is synthetic. The producer owns measurement; this module only
 * reads one bounded local JSON document. No test opens a socket, reads a
 * credential or writes anything.
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import {
  formatSharedLimitsLine,
  readSharedLimitsSnapshot,
  resolveSharedLimitsPath,
  sharedLimitsForProvider,
  SHARED_LIMITS_PATH_ENV,
  SHARED_LIMITS_SCHEMA,
  type SharedLimitsAccount,
} from "../src/limits-snapshot-source.js";

// Every temp folder a test makes is removed when the file's tests end.
const scratchDirs: string[] = [];
function scratch(dir: string): string {
  scratchDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const NOW = 1_760_000_000;

function account(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    key: "commandcode/cc-id-1",
    provider: "commandcode",
    provider_label: "CommandCode",
    name: "vacuum34",
    source_id: "cc-id-1",
    status: "OK",
    ok: true,
    carried: false,
    error: "",
    plan: "GOAT",
    verified_identity: "0123456789abcdef",
    windows: [],
    balances: [],
    statistics: [],
    ...partial,
  };
}

function writeSnapshot(payload: unknown): string {
  const dir = scratch(mkdtempSync(join(tmpdir(), "zcode-limits-")));
  const path = join(dir, "snapshot.json");
  writeFileSync(path, JSON.stringify(payload), "utf8");
  return path;
}

function document(accounts: readonly unknown[]): Record<string, unknown> {
  return {
    schema: SHARED_LIMITS_SCHEMA,
    producer: "LIMISAW",
    producer_version: "0.0.11",
    checked_at_epoch: NOW,
    accounts,
  };
}

test("absent producer is STANDALONE, not an error", () => {
  const result = readSharedLimitsSnapshot({ path: join(tmpdir(), "definitely-absent.json") });
  assert.deepEqual(result, { state: "absent" });
});

test("malformed or wrong-schema documents are typed, never thrown", () => {
  const dir = scratch(mkdtempSync(join(tmpdir(), "zcode-limits-")));
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{not json", "utf8");
  assert.equal(readSharedLimitsSnapshot({ path: broken }).state, "invalid");

  const wrong = writeSnapshot({ schema: "other/9", accounts: [] });
  const wrongResult = readSharedLimitsSnapshot({ path: wrong });
  assert.equal(wrongResult.state, "invalid");
  assert.equal((wrongResult as { detail: string }).detail, "schema_mismatch");
});

test("env override wins over the default producer path", () => {
  const path = writeSnapshot(document([]));
  assert.equal(resolveSharedLimitsPath({ env: { [SHARED_LIMITS_PATH_ENV]: path } }), path);
});

test("parses windows, balances, statistics and identity", () => {
  const path = writeSnapshot(document([
    account({
      windows: [
        { key: "five_hour", available: true, remaining: 94, reset_epoch: NOW + 300, duration_minutes: 300 },
        { key: "weekly", available: true, remaining: 63, reset_epoch: NOW + 600, duration_minutes: 10080 },
        { key: "monthly", available: false, remaining: 0 },
      ],
      balances: [{ id: "monthly_credits", label: "Monthly credits left", available: true, value: 57.2, unit: "credits" }],
      statistics: [{ id: "total_runs", label: "Total runs", value: 16013, unit: "runs" }],
    }),
  ]));
  const result = readSharedLimitsSnapshot({ path });
  assert.equal(result.state, "ok");
  if (result.state !== "ok") return;
  assert.equal(result.checkedAtEpoch, NOW);
  assert.equal(result.accounts.length, 1);
  const cc = result.accounts[0]!;
  assert.equal(cc.providerId, "commandcode");
  assert.equal(cc.plan, "GOAT");
  assert.equal(cc.stableId, "cc-id-1");
  assert.equal(cc.verifiedIdentity, true);
  assert.equal(cc.windows.length, 3);
  assert.equal(cc.windows[0]!.remainingPercent, 94);
  assert.equal(cc.windows[2]!.available, false);
  assert.equal(cc.windows[2]!.remainingPercent, null);
  assert.equal(cc.balances[0]!.value, 57.2);
  assert.equal(cc.statistics[0]!.value, 16013);
});

test("filtering by vendor never crosses providers", () => {
  const path = writeSnapshot(document([
    account({}),
    account({ provider: "opencode-go", provider_label: "OpenCode Go", key: "opencode-go/oc-key-1", source_id: "oc-key-1" }),
    account({ provider: "codex", key: "codex/c1", source_id: "c1" }),
  ]));
  const result = readSharedLimitsSnapshot({ path });
  assert.equal(sharedLimitsForProvider(result, "commandcode").length, 1);
  assert.equal(sharedLimitsForProvider(result, "opencode-go").length, 1);
  assert.equal(sharedLimitsForProvider(result, "absent-vendor").length, 0);
});

test("identical display names stay distinct through stableId", () => {
  const path = writeSnapshot(document([
    account({ source_id: "cc-id-1" }),
    account({ source_id: "cc-id-2" }),
  ]));
  const result = readSharedLimitsSnapshot({ path });
  if (result.state !== "ok") return assert.fail("snapshot did not parse");
  assert.deepEqual(result.accounts.map((a) => a.stableId), ["cc-id-1", "cc-id-2"]);
  assert.deepEqual(result.accounts.map((a) => a.name), ["vacuum34", "vacuum34"]);
});

test("a raw percentage beyond 0..100 is clamped, never invented", () => {
  const path = writeSnapshot(document([
    account({ windows: [
      { key: "five_hour", available: true, remaining: 130 },
      { key: "weekly", available: true, remaining: -5 },
    ] }),
  ]));
  const result = readSharedLimitsSnapshot({ path });
  if (result.state !== "ok") return assert.fail("snapshot did not parse");
  assert.equal(result.accounts[0]!.windows[0]!.remainingPercent, 100);
  assert.equal(result.accounts[0]!.windows[1]!.remainingPercent, 0);
});

test("the compact line matches the operator-facing shape", () => {
  const path = writeSnapshot(document([
    account({
      provider: "opencode-go",
      provider_label: "OpenCode Go",
      name: "OpenCode Go",
      plan: "",
      key: "opencode-go/oc-key-1",
      source_id: "oc-key-1",
      windows: [
        { key: "five_hour", available: true, remaining: 34 },
        { key: "weekly", available: true, remaining: 13 },
        { key: "monthly", available: true, remaining: 6 },
        { key: "monthly", available: false, remaining: 0 },
      ],
    }),
  ]));
  const result = readSharedLimitsSnapshot({ path });
  if (result.state !== "ok") return assert.fail("snapshot did not parse");
  const line: string = formatSharedLimitsLine(result.accounts[0] as SharedLimitsAccount);
  assert.equal(line, "OpenCode Go 5h 34% | Week 13% | Month 6%");
});

test("an account with no readable window is named, never rendered as 0%", () => {
  const path = writeSnapshot(document([
    account({ windows: [{ key: "five_hour", available: false, remaining: 0 }] }),
  ]));
  const result = readSharedLimitsSnapshot({ path });
  if (result.state !== "ok") return assert.fail("snapshot did not parse");
  assert.equal(formatSharedLimitsLine(result.accounts[0]!), "vacuum34 (GOAT)");
});

test("a record without provider or identity is dropped, not guessed", () => {
  const path = writeSnapshot(document([
    account({}),
    { provider: "commandcode", name: "no identity" },
    { provider: "", source_id: "x" },
  ]));
  const result = readSharedLimitsSnapshot({ path });
  if (result.state !== "ok") return assert.fail("snapshot did not parse");
  assert.equal(result.accounts.length, 1);
});
