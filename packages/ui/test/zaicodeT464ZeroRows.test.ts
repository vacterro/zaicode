import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ZCodeIntlProvider } from "../src/i18n/IntlProvider.js";
import { test } from "node:test";
import type { ZaicodeEngineAccount, ZaicodeLimitSnapshot } from "@zcode/shared";
import { ZaicodeAccountLimits, ZaicodeLimitsPanel } from "../src/zaicode/ZaicodeLimitViews.js";

const account: ZaicodeEngineAccount = {
  id: "ag2", vendor: "antigravity", short: "AG2", label: "Antigravity 2", source: "test",
  home: null, isDefaultHome: true, cli: "antigravity", status: "ready",
  statusDetail: "", fixCommand: null,
};

function snapshotOf(now: number, percents: readonly number[]): ZaicodeLimitSnapshot {
  return {
    accountId: account.id, plan: null, fetchedAt: now, checkedAt: now, error: null, source: "test",
    windows: percents.map((percent, index) => ({
      key: index === 0 ? "five_hour" : index === 1 ? "weekly" : `window_${index}`,
      label: index === 0 ? "Gemini 5h" : index === 1 ? "Gemini weekly" : `Claude & GPT week… ${index}`,
      group: "", groupLabel: "", remainingPercent: percent,
      resetsAt: now + 3600000, durationMinutes: index === 1 ? 10080 : 300,
      assumedFull: false, gatedBy: null,
    })),
  };
}

// One window row is the only element carrying this container class.
const rowCount = (html: string) => (html.match(/class="grid items-center pl-2/g) ?? []).length;

test("T-464: a filtered panel drops the zero-allowance rows it would otherwise print", () => {
  const now = Date.now();
  // The screenshot's shape: one usable window and two at 0%.
  const snapshot = snapshotOf(now, [100, 0, 0]);
  const unfiltered = renderToStaticMarkup(
    createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, createElement(ZaicodeLimitsPanel, { accounts: [account], limits: { [account.id]: snapshot }, probing: [], now })),
  );
  const filtered = renderToStaticMarkup(
    createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, createElement(ZaicodeLimitsPanel, {
      accounts: [account], limits: { [account.id]: snapshot }, probing: [], now, hideEmptyRows: true,
    })),
  );
  assert.equal(rowCount(unfiltered), 3, "with no filter every row is the complete picture");
  assert.ok(rowCount(filtered) < 3, "a 0% row is redundant once the filter already chose the account");
  assert.ok(rowCount(filtered) >= 1, "the row that still has quota survives");
});

test("T-464: dropping rows never blanks an account that is there only because it is spent", () => {
  const now = Date.now();
  const snapshot = snapshotOf(now, [0, 0]);
  const html = renderToStaticMarkup(
    createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, createElement(ZaicodeLimitsPanel, {
      accounts: [account], limits: { [account.id]: snapshot }, probing: [], now, hideEmptyRows: true,
    })),
  );
  assert.equal(rowCount(html), 1, "the account keeps at least one row explaining why it is listed");
  assert.match(html, /0%/, "and that row still reads as spent");
});

test("T-464: an unknown reading is not a zero and is never hidden", () => {
  const now = Date.now();
  const snapshot = snapshotOf(now, [null as unknown as number, 0]);
  const html = renderToStaticMarkup(
    createElement(ZCodeIntlProvider, { initialLocale: "en-US" }, createElement(ZaicodeAccountLimits, { account, snapshot, now, compact: true, hideEmptyRows: true })),
  );
  assert.match(html, /--/, "a row with no reading stays: unknown is not spent");
});
