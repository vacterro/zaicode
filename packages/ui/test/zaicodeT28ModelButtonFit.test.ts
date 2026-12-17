/**
 * T28 (operator screenshot 2026-12-17 13:41): the composer row wrapped while it
 * had room. With ZAICODE's model buttons the model picker is an icon, so the
 * ladder's last rung (shrink the picker) freed nothing; three buttons stayed at
 * 12rem, Stop fell onto a line of its own and the `+` floated between the two.
 * The model buttons now give before the row may wrap.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { resolveModelButtonCapPx } from "../src/prompt-editor/composerFitDecision.js";

const src = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");

// The reported row: 798px; `+` and shield 56px; readout, cube, Max, @ and Stop
// 250px; three model buttons 173/128/173px; gaps 4px.
const ROW = 798;
const FIXED = 56 + 250 + 4 * 9;
const BUTTONS = [173, 128, 173];
const rowFitsAt = (cap: number) =>
  BUTTONS.reduce((sum, width) => sum + Math.min(width, cap), 0) + FIXED <= ROW;

test("T28: the reported row fits on one line once the widest model buttons give", () => {
  assert.equal(rowFitsAt(Number.POSITIVE_INFINITY), false, "the uncapped row overflows (the report)");
  const cap = resolveModelButtonCapPx({ widestPx: 173, floorPx: 64, fitsAt: rowFitsAt });
  assert.ok(cap !== null);
  assert.equal(rowFitsAt(cap), true, "fits at the chosen cap");
  assert.equal(rowFitsAt(cap + 4), false, "and the cap is the widest that fits, within 4px");
  assert.ok(cap >= 128, "the narrowest button keeps its whole label");
});

test("T28: no cap when it cannot help, so names are not cut for a row that wraps anyway", () => {
  assert.equal(resolveModelButtonCapPx({ widestPx: 173, floorPx: 64, fitsAt: () => false }), null);
  assert.equal(resolveModelButtonCapPx({ widestPx: 60, floorPx: 64, fitsAt: () => true }), null);
});

test("T28: the cap is the same answer on every pass (no jitter)", () => {
  const first = resolveModelButtonCapPx({ widestPx: 173, floorPx: 64, fitsAt: rowFitsAt });
  for (let pass = 0; pass < 5; pass += 1) {
    assert.equal(resolveModelButtonCapPx({ widestPx: 173, floorPx: 64, fitsAt: rowFitsAt }), first);
  }
});

test("T28: the ladder owns the model-button cap end to end", () => {
  const fit = src("prompt-editor/useComposerToolbarFit.ts");
  const ladder = fit.slice(0, fit.indexOf("export function useComposerToolbarFit"));
  assert.match(ladder, /root\.style\.removeProperty\(MODEL_BUTTON_MAX_WIDTH\);\r?\n\s+delete root\.dataset\.composerProviderCompact/, "cleared before measuring");
  assert.match(ladder, /\[data-zaicode-model-button\]/, "the rung reads the buttons");
  assert.match(ladder, /resolveModelButtonCapPx\(/, "decided by the pure rule");
  assert.ok(
    ladder.indexOf("resolveModelButtonCapPx(") < ladder.indexOf("const oneLine = overflowPx() <= 0;"),
    "the rung runs before the row is declared wrapped",
  );
  assert.match(fit, /plan\.modelButtonMaxWidth/, "applied to the live row");
  const buttons = src("zaicode/ZaicodeModelButtons.tsx");
  assert.match(buttons, /max-w-\[var\(--composer-model-button-max-width,12rem\)\]/, "buttons honour the cap");
  const css = src("styles.css");
  assert.match(
    css,
    /\[data-zaicode-composer-toolbar\]:not\(\[data-composer-one-line\]\) > \[data-composer-leading-actions\] \{\r?\n\s+align-self: flex-start;/,
    "a wrapped row keeps the `+` on its first line",
  );
});
