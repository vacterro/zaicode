import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatContextUsageReadout } from "../src/chat-input-toolbar/contextUsageReadout.js";

test("T-812 context readout: used/size as text, an unknown side is a dash", () => {
  const full = formatContextUsageReadout({ used: 43_000, size: 128_000 }, "en-US");
  assert.equal(full.used, 43_000);
  assert.equal(full.size, 128_000);
  assert.match(full.text, /^43(\.0)?K\/128K$/);
  // The Host sends size 0 for a model with no declared window: the readout stays, the size is a dash.
  const noWindow = formatContextUsageReadout({ used: 5_000, size: 0 }, "en-US");
  assert.equal(noWindow.size, null);
  assert.match(noWindow.text, /\/—$/);
  assert.equal(formatContextUsageReadout(null, "en-US").text, "—/—");
  assert.equal(formatContextUsageReadout({ used: Number.NaN, size: -1 }, "en-US").text, "—/—");
});

test("T-812 context indicator: ZAICODE always renders it, with the readout beside the ring", () => {
  const usage = readFileSync(new URL("../src/chat-input-toolbar/contextUsage.tsx", import.meta.url), "utf8");
  assert.ok(usage.includes("const alwaysShowContext = isZaicodeProductMode();"));
  assert.ok(usage.includes("label={showReadout ? contextReadout?.text : undefined}"));
  assert.ok(usage.includes("data-context-usage-partial"));
  // The early return must not drop the indicator when only the readout is known.
  assert.ok(usage.includes("(alwaysShowContext ? !contextUsageLabel : !renderableTaskUsage || !contextUsageLabel)"));
  const trigger = readFileSync(new URL("../src/components/ai-elements/context.tsx", import.meta.url), "utf8");
  assert.ok(trigger.includes("data-context-usage-label"));
});

test("T22 context readout: one reserved width for an empty and a filled session", () => {
  for (const locale of ["en-US", "et", "ru", "de"]) {
    const empty = formatContextUsageReadout({ used: 0, size: 1_000_000 }, locale);
    const filled = formatContextUsageReadout({ used: 454_300, size: 1_000_000 }, locale);
    const widest = formatContextUsageReadout({ used: 888_800, size: 1_000_000 }, locale);
    assert.equal(empty.widthCh, filled.widthCh, locale);
    assert.ok(empty.widthCh >= widest.text.length, `${locale}: ${widest.text} fits ${empty.widthCh}ch`);
    assert.ok(empty.widthCh > empty.text.length, `${locale}: "${empty.text}" reserves room`);
  }
  // A small window never reserves room for values it cannot reach.
  const small = formatContextUsageReadout({ used: 0, size: 8_000 }, "en-US");
  assert.equal(small.widthCh, "888/8K".length);
  // Unknown size: still one width whatever the session holds.
  const unknownEmpty = formatContextUsageReadout(null, "en-US");
  const unknownFilled = formatContextUsageReadout({ used: 454_300, size: 0 }, "en-US");
  assert.equal(unknownEmpty.widthCh, unknownFilled.widthCh);
  const usage = readFileSync(new URL("../src/chat-input-toolbar/contextUsage.tsx", import.meta.url), "utf8");
  assert.ok(usage.includes("labelWidthCh={showReadout ? contextReadout?.widthCh : undefined}"));
  const trigger = readFileSync(new URL("../src/components/ai-elements/context.tsx", import.meta.url), "utf8");
  assert.ok(trigger.includes("minWidth: `${labelWidthCh}ch`"));
});
