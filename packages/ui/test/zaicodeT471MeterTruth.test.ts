import assert from "node:assert/strict";
import { test } from "node:test";
import type { ZaicodeLimitSnapshot, ZaicodeLimitWindow } from "@zcode/shared";
import { zaicodeStackedLimitPair } from "../src/zaicode/ZaicodeLimitViews.js";

// T-471: the compact stacked meter and the limits panel must tell the same story
// about the same window. The panel shows "--" for a window it did not measure
// (ZaicodeLimitViews.tsx, gatedBy/assumedFull -> null); the meter drew the raw
// percentage, so a weekly window at 0% whose stated reset had just passed was
// painted as a full two-bar meter while the panel said "--".

const now = 1_800_000_000_000;

function window(over: Partial<ZaicodeLimitWindow> & { key: string }): ZaicodeLimitWindow {
  return {
    group: "claude",
    groupLabel: "Claude",
    label: over.key,
    durationMinutes: 300,
    remainingPercent: 100,
    resetsAt: null,
    gatedBy: null,
    assumedFull: false,
    ...over,
  } as ZaicodeLimitWindow;
}

function snapshot(windows: ZaicodeLimitWindow[]): ZaicodeLimitSnapshot {
  return {
    accountId: "claude:1",
    windows,
    plan: "max",
    fetchedAt: now - 60_000,
    checkedAt: now - 60_000,
    error: null,
    source: "test",
  } as unknown as ZaicodeLimitSnapshot;
}

test("T-471 RED: a window whose reset already passed is not painted as a measured 100%", () => {
  // effectiveZaicodeWindows rewrites a passed reset to 100 with assumedFull=true.
  // The meter must not present that inference as a vendor-measured number, even
  // though the neighbouring 5h window really is a measured 100.
  const pair = zaicodeStackedLimitPair(
    snapshot([
      window({ key: "five_hour", durationMinutes: 300, remainingPercent: 100 }),
      window({
        key: "weekly",
        label: "Current week",
        durationMinutes: 10_080,
        remainingPercent: 0,
        resetsAt: now - 1_000,
      }),
    ]),
    now,
  );
  assert.deepEqual(
    pair,
    [100, null],
    "the assumed-full window is unknown to the meter, exactly as it is to the panel",
  );
});

test("T-471: a window gated by another spent window is not painted as its raw percentage", () => {
  // The 5h window inherits 0 from the spent weekly via gatedBy. The panel shows
  // "--" for it; the meter must agree, while the weekly's own measured 0 stays 0.
  const pair = zaicodeStackedLimitPair(
    snapshot([
      window({ key: "five_hour", durationMinutes: 300, remainingPercent: 100 }),
      window({ key: "weekly", label: "Current week", durationMinutes: 10_080, remainingPercent: 0 }),
    ]),
    now,
  );
  assert.deepEqual(pair, [null, 0], "a gated reading is an inference, not a measurement");
});

test("T-471 GREEN control: a genuinely measured pair still renders its real percentages", () => {
  const pair = zaicodeStackedLimitPair(
    snapshot([
      window({ key: "five_hour", durationMinutes: 300, remainingPercent: 42 }),
      window({ key: "weekly", label: "Current week", durationMinutes: 10_080, remainingPercent: 77 }),
    ]),
    now,
  );
  assert.deepEqual(pair, [42, 77], "a measured window keeps its own number");
});

test("T-471: a vendor-reported zero is still shown as zero, not hidden as unknown", () => {
  // The vendor said 0. That is a fact and must be distinguishable from "no data":
  // the meter draws it as an empty bar, the panel prints "0%".
  const alone = zaicodeStackedLimitPair(
    snapshot([window({ key: "five_hour", durationMinutes: 300, remainingPercent: 0 })]),
    now,
  );
  assert.deepEqual(alone, [0, 0], "a measured 0 stays 0");
});
