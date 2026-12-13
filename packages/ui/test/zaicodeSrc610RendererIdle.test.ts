import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  getZaicodeSecondClockListenerCount,
  isZaicodeSecondClockRunning,
  subscribeZaicodeSecondClock,
} from "../src/zaicode/zaicodeSecondClock.js";

// SRC-610 H1 (R001, R002, R004, R005): the renderer main thread can go idle.

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("SRC-610:R001 one shared clock for every subscriber; it stops while the window is hidden", () => {
  const listeners = new Map<string, () => void>();
  const fakeDocument = {
    hidden: false,
    addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
  };
  Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: fakeDocument });
  try {
    const offs = Array.from({ length: 12 }, () => subscribeZaicodeSecondClock(() => {}));
    assert.equal(getZaicodeSecondClockListenerCount(), 12);
    assert.equal(isZaicodeSecondClockRunning(), true, "twelve live displays, one interval");
    fakeDocument.hidden = true;
    listeners.get("visibilitychange")?.();
    assert.equal(isZaicodeSecondClockRunning(), false, "no tick while hidden");
    fakeDocument.hidden = false;
    listeners.get("visibilitychange")?.();
    assert.equal(isZaicodeSecondClockRunning(), true, "resumes when shown");
    for (const off of offs) off();
    assert.equal(isZaicodeSecondClockRunning(), false, "no listener, no interval");
    assert.equal(listeners.has("visibilitychange"), false);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
});

test("SRC-610:R001 the audited 1 s wall clocks read the shared clock, not their own interval", () => {
  const sites: Array<[string, number]> = [
    ["v4/ConversationTurnGroup.tsx", 1],
    ["v4/ConversationStatusPanel.tsx", 3],
    ["zaicode/ZaicodeSaipenSidePane.tsx", 1],
    ["zaicode/ZaicodeAuditPanel.tsx", 1],
    ["zaicode/ZaicodeRetryLedgerChip.tsx", 1],
    ["zaicode/ZaicodeTimersAlarms.tsx", 1],
    ["zaicode/ZaicodeAutoRetryNotice.tsx", 1],
  ];
  for (const [path, uses] of sites) {
    const source = read(path);
    assert.equal(source.match(/useZaicodeSecondNow\(/g)?.length ?? 0, uses, path);
    assert.doesNotMatch(source, /setInterval\(\s*\(\)\s*=>\s*setNow\(Date\.now\(\)\)/, path);
  }
  const gate = read("zaicode/zaicodeNowGate.ts");
  assert.match(gate, /subscribeZaicodeSecondClock\(/, "the bucketed gate rides the shared clock");
  assert.doesNotMatch(gate, /setInterval\(/, "no interval per gated caller");
});

test("SRC-610:R002 the todo gauge has no 700 ms geometry poll", () => {
  const gauge = read("v4/ZaicodeTodoGauge.tsx");
  assert.doesNotMatch(gauge, /setInterval\(measure/);
  assert.match(gauge, /new ResizeObserver\(measure\)/);
  assert.match(gauge, /addEventListener\("transitionend", measure, \{ passive: true \}\)/);
});

test("SRC-610:R004 the session pane builds share render units only while sharing is open", () => {
  const pane = read("v4/SessionPane.tsx");
  assert.match(pane, /shareActive\s+\? buildConversationTurnRenderUnits\(snapshot\?\.rows\.window \?\? \[\]\)\s+: NO_SHARE_RENDER_UNITS/);
});

test("SRC-610:R005 sidebar rows read only activeTaskId and memoize their task passes", () => {
  const row = read("WorkspaceSidebarItem.tsx");
  assert.match(row, /const activeTaskId = useZCodeSessionStore\(/);
  assert.doesNotMatch(row, /workspaceZCodeStateRef/);
  assert.match(row, /\}, \[taskItems, zaicodeLiveRunIds, zaicodeStallNow\]\);/);
});
