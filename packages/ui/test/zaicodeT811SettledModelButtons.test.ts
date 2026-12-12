import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ZAICODE_MODEL_BUTTONS_SETTLE_MS,
  ZAICODE_SETTLED_SETS_KEPT,
  ZaicodeModelButtonsSettler,
  zaicodeModelButtonsSignature,
  zaicodeShownModelButtons,
} from "../src/zaicode/zaicodeSettledModelButtons.js";
import type { ZaicodeModelButton } from "../src/zaicode/zaicodeModelButtonsModel.js";

/**
 * T-811: on a cold start the model list fills one model at a time. The composer
 * drew a button per model until the seventh one replaced them all with the
 * dropdown, and the send row jumped a line each way (129 -> 161 -> 129 px at 320
 * px wide, traced on the packaged app).
 */

const button = (value: string): ZaicodeModelButton => ({ value, label: value, title: value });
const set = (...values: string[]) => values.map(button);
const sig = (buttons: ZaicodeModelButton[]) => zaicodeModelButtonsSignature(buttons)!;

/** What the hook does per render, without React: adopt a settled set, else keep the last one. */
function composer(settler = new ZaicodeModelButtonsSettler()) {
  let shown: string | null = null;
  let live: ZaicodeModelButton[] | null = null;
  let cancel: (() => void) | undefined;
  const adopt = () => {
    const signature = zaicodeModelButtonsSignature(live);
    if (signature === null || settler.isSettled(signature)) shown = signature;
  };
  return {
    list(next: ZaicodeModelButton[] | null) {
      live = next;
      cancel?.();
      adopt();
      const signature = zaicodeModelButtonsSignature(live);
      cancel =
        signature === null || settler.isSettled(signature) ? undefined : settler.watch(signature, adopt);
      return this.drawn();
    },
    drawn: () => zaicodeShownModelButtons(live, shown)?.map((item) => item.value) ?? null,
  };
}

test("M1: a list that outgrows the buttons never draws an intermediate set", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = composer();
  const drawn = [view.list(set("a"))];
  t.mock.timers.tick(150);
  drawn.push(view.list(set("a", "b")));
  t.mock.timers.tick(2_100);
  drawn.push(view.list(set("a", "b", "c")));
  t.mock.timers.tick(150);
  // The seventh model: no buttons any more.
  drawn.push(view.list(null));
  t.mock.timers.tick(60_000);
  drawn.push(view.drawn());
  assert.deepEqual(drawn, [null, null, null, null, null]);
});

test("M2: a small final list gets its buttons once, after it settled", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = composer();
  view.list(set("a"));
  t.mock.timers.tick(200);
  assert.equal(view.list(set("a", "b")), null);
  t.mock.timers.tick(ZAICODE_MODEL_BUTTONS_SETTLE_MS - 1);
  assert.equal(view.drawn(), null);
  t.mock.timers.tick(1);
  assert.deepEqual(view.drawn(), ["a", "b"]);
});

test("M3: a set settled once is drawn at once in the next chat", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settler = new ZaicodeModelButtonsSettler();
  const first = composer(settler);
  first.list(set("a", "b"));
  t.mock.timers.tick(ZAICODE_MODEL_BUTTONS_SETTLE_MS);
  assert.deepEqual(composer(settler).list(set("a", "b")), ["a", "b"]);
});

test("M4: while a settled list grows the old buttons stay; a removed model leaves at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = composer();
  view.list(set("a", "b"));
  t.mock.timers.tick(ZAICODE_MODEL_BUTTONS_SETTLE_MS);
  assert.deepEqual(view.list(set("a", "b", "c")), ["a", "b"]);
  assert.deepEqual(view.list(set("b", "c")), ["b"]);
  t.mock.timers.tick(ZAICODE_MODEL_BUTTONS_SETTLE_MS);
  assert.deepEqual(view.drawn(), ["b", "c"]);
});

test("M5: labels are always the live ones", () => {
  const live = [{ value: "a", label: "A (renamed)", title: "A" }];
  assert.equal(zaicodeShownModelButtons(live, sig(set("a")))![0]!.label, "A (renamed)");
  assert.equal(zaicodeModelButtonsSignature([]), null);
});

test("M7: the memory of settled sets is bounded and drops the oldest", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settler = new ZaicodeModelButtonsSettler();
  const settle = (signature: string) => {
    settler.watch(signature, () => undefined);
    t.mock.timers.tick(ZAICODE_MODEL_BUTTONS_SETTLE_MS);
  };
  const all = Array.from({ length: ZAICODE_SETTLED_SETS_KEPT + 10 }, (_, i) => sig(set(`model-${i}`)));
  all.forEach(settle);
  assert.equal(all.filter((signature) => settler.isSettled(signature)).length, ZAICODE_SETTLED_SETS_KEPT);
  assert.equal(settler.isSettled(all[0]!), false);
  assert.equal(settler.isSettled(all.at(-1)!), true);
});

test("M6: the toolbar decides from the settled set, and the probe watches the cold start", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const toolbar = read("../src/v4/composer/V4ComposerToolbar.tsx");
  assert.match(toolbar, /const eligibleModelButtons = useZaicodeSettledModelButtons\(liveModelButtons\);/);
  const probe = read("../../desktop/scripts/composerDensityProbe.cjs");
  // Waiting for the controls to calm down before sampling would hide this defect.
  assert.doesNotMatch(probe, /waitForQuietControls|controlsQuiet/);
  assert.match(probe, /STABILITY_MS = Number\(process\.env\.T414_STABILITY_MS \|\| 6000\)/);
});
