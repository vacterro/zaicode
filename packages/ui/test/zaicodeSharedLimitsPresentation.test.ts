import assert from "node:assert/strict";
import test from "node:test";
import type { ZaicodeSharedLimitsAccount, ZaicodeSharedLimitsWindow } from "@zcode/shared";
import {
  formatSharedLimitCompactLine,
  formatSharedLimitFreshness,
  formatSharedLimitReset,
  sharedLimitBadge,
  sharedLimitDetailRows,
  sharedLimitRefreshNote,
  sharedLimitStatusWord,
  sharedLimitWindowText,
  visibleSharedLimitAccounts,
} from "../src/zaicode/sharedLimits.js";

// T-371: the shared LIMISAW quota view in ZAICODE. Every fixture is
// synthetic; nothing here opens a socket or reads a credential.

const NOW = 1_760_000_000;

function window(partial: Partial<ZaicodeSharedLimitsWindow>): ZaicodeSharedLimitsWindow {
  return {
    key: "five_hour",
    label: "5h",
    group: "",
    remainingPercent: 89,
    available: true,
    resetEpoch: NOW + 3 * 3600,
    gatedBy: null,
    ...partial,
  };
}

function account(partial: Partial<ZaicodeSharedLimitsAccount>): ZaicodeSharedLimitsAccount {
  return {
    providerId: "commandcode",
    providerLabel: "CommandCode",
    name: "CommandCode",
    plan: "GOAT",
    stableId: "cc-id-1",
    status: "OK",
    ok: true,
    carried: false,
    error: "",
    carriedNote: "",
    verifiedIdentity: true,
    windows: [],
    ...partial,
  };
}

const commandCode = account({
  windows: [
    window({ key: "five_hour", label: "5h", remainingPercent: 89 }),
    window({ key: "weekly", label: "week", remainingPercent: 62 }),
    // The vendor has no monthly window: absent reading, never 0%.
    window({ key: "monthly", label: "month", available: false, remainingPercent: null, resetEpoch: null }),
  ],
});

const openCode = account({
  providerId: "opencode-go",
  providerLabel: "OpenCode Go",
  name: "opencode-go",
  plan: "",
  stableId: "oc-key-1",
  verifiedIdentity: false,
  windows: [window({ key: "weekly", label: "week", remainingPercent: 78 })],
});

test("unknown monthly quota reads N/A, never 0%", () => {
  const monthly = commandCode.windows[2]!;
  assert.equal(sharedLimitWindowText(monthly), "N/A");
  assert.equal(sharedLimitWindowText(commandCode.windows[0]!), "89%");
  const line = formatSharedLimitCompactLine(commandCode);
  assert.match(line, /Month N\/A/);
  assert.doesNotMatch(line, /Month 0%/);
});

test("the plan is shown only when the provider stated one", () => {
  assert.match(formatSharedLimitCompactLine(commandCode), /^CommandCode \(GOAT\) · 5h 89% · Week 62% · Month N\/A$/);
  assert.doesNotMatch(formatSharedLimitCompactLine(openCode), /\(/);
});

test("typed statuses keep their own words and a carried reading keeps its numbers", () => {
  assert.equal(sharedLimitStatusWord(account({})), "");
  const limited = account({ status: "RATE_LIMITED", ok: false });
  assert.equal(sharedLimitStatusWord(limited), "zaicode.sharedLimits.status.rateLimited");
  assert.equal(sharedLimitRefreshNote(limited), "zaicode.sharedLimits.refresh.rateLimited");
  const carried = account({ status: "RATE_LIMITED", carried: true, windows: commandCode.windows });
  assert.equal(sharedLimitStatusWord(carried), "zaicode.sharedLimits.status.stale");
  assert.equal(sharedLimitRefreshNote(carried), "zaicode.sharedLimits.refresh.rateLimited");
  assert.match(formatSharedLimitCompactLine(carried), /5h 89%/);
  assert.equal(sharedLimitStatusWord(account({ status: "UNSUPPORTED", ok: false })), "zaicode.sharedLimits.status.unsupported");
  assert.equal(sharedLimitStatusWord(account({ status: "ERROR", ok: false })), "zaicode.sharedLimits.status.error");
  assert.equal(sharedLimitStatusWord(account({ status: "AUTH_REQUIRED", ok: false })), "zaicode.sharedLimits.status.signInRequired");
  assert.equal(sharedLimitStatusWord(account({ status: "", ok: false, error: "CONTEXT_OFFLINE" })), "zaicode.sharedLimits.status.offline");
});

test("expanded details name identity, freshness, resets and typed errors", () => {
  const rows = sharedLimitDetailRows(commandCode, NOW, "updated just now");
  const byLabel = new Map(rows.map((row) => [row.label, row.value]));
  assert.equal(byLabel.get("Plan"), "GOAT");
  assert.equal(byLabel.get("Identity"), "verified by provider");
  assert.equal(byLabel.get("Freshness"), "updated just now");
  assert.equal(byLabel.get("5h"), "89% left · zaicode.sharedLimits.resetsHours");
  assert.equal(byLabel.get("Month"), "N/A");
  const unverified = sharedLimitDetailRows(openCode, NOW, "updated 4m ago");
  assert.equal(new Map(unverified.map((row) => [row.label, row.value])).get("Identity"), "not verified");
  const failed = sharedLimitDetailRows(
    account({ status: "RATE_LIMITED", ok: false, error: "429", carriedNote: "last good 10:00" }),
    NOW,
    "updated 2h ago",
  );
  const failedMap = new Map(failed.map((row) => [row.label, row.value]));
  assert.equal(failedMap.get("Status"), "zaicode.sharedLimits.status.rateLimited");
  assert.equal(failedMap.get("Refresh"), "zaicode.sharedLimits.refresh.rateLimited");
  assert.equal(failedMap.get("Detail"), "429");
  assert.equal(failedMap.get("Last good"), "last good 10:00");
});

test("freshness and reset countdowns never invent a zero", () => {
  assert.equal(formatSharedLimitFreshness(null, NOW), "zaicode.sharedLimits.freshnessUnknown");
  assert.equal(formatSharedLimitFreshness(NOW - 10, NOW), "zaicode.sharedLimits.updatedJustNow");
  assert.equal(formatSharedLimitFreshness(NOW - 300, NOW), "zaicode.sharedLimits.updatedMinutesAgo");
  assert.equal(formatSharedLimitFreshness(NOW - 7200, NOW), "zaicode.sharedLimits.updatedHoursAgo");
  assert.equal(formatSharedLimitReset(null, NOW), "");
  assert.equal(formatSharedLimitReset(NOW + 30, NOW), "zaicode.sharedLimits.resetsUnder1m");
  assert.equal(formatSharedLimitReset(NOW + 12 * 60, NOW), "zaicode.sharedLimits.resetsMinutes");
  assert.equal(formatSharedLimitReset(NOW - 60, NOW), "zaicode.sharedLimits.resetDue");
});

test("only CommandCode and OpenCode Go reach this indicator", () => {
  const result = {
    state: "ok" as const,
    checkedAtEpoch: NOW,
    producerVersion: "0.0.11",
    accounts: [commandCode, openCode, account({ providerId: "claude", stableId: "claude/1" })],
  };
  assert.deepEqual(visibleSharedLimitAccounts(result).map((a) => a.providerId), ["commandcode", "opencode-go"]);
  assert.deepEqual(visibleSharedLimitAccounts({ state: "absent" }), []);
  assert.equal(sharedLimitBadge("commandcode"), "CC");
  assert.equal(sharedLimitBadge("opencode-go"), "OC");
});
