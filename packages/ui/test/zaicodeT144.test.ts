import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  isZaicodeLayoutEntryShown,
  normalizeZaicodeLayoutWhen,
} from "../src/zaicode/zaicodeLayoutPrefs.js";
import { normalizeZaicodeUiPrefs } from "../src/zaicode/zaicodeUiPrefs.js";

/**
 * T-144: SRC-113 (Compact / Full, so no configured button or line stays hidden).
 * The SRC-112 SubSaipen OUTBOX went with SAIPEN 8.x.
 */

function sourceOf(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
}

test("SRC-113: Full shows a ticked entry whatever its own condition says", () => {
  const hover = { visible: true, when: "hover" } as const;
  const working = { visible: true, when: "working" } as const;
  const idle = { visible: true, when: "idle" } as const;
  // Compact keeps every condition exactly as configured.
  assert.equal(isZaicodeLayoutEntryShown(hover, { working: 0, hover: false }), false);
  assert.equal(isZaicodeLayoutEntryShown(hover, { working: 0, hover: true }), true);
  assert.equal(isZaicodeLayoutEntryShown(working, { working: 2, hover: false }), true);
  assert.equal(isZaicodeLayoutEntryShown(working, { working: 0, hover: false }), false);
  assert.equal(isZaicodeLayoutEntryShown(idle, { working: 0, hover: false }), true);
  // Full reveals what is configured; it does not add what was never ticked.
  for (const entry of [hover, working, idle]) {
    assert.equal(
      isZaicodeLayoutEntryShown(entry, { working: 0, hover: false, view: "full" }),
      true,
    );
    assert.equal(
      isZaicodeLayoutEntryShown(
        { ...entry, visible: false },
        { working: 2, hover: true, view: "full" },
      ),
      false,
    );
  }
});

test("SRC-113: the preference survives a stored value from an older build", () => {
  assert.equal(normalizeZaicodeUiPrefs(undefined).actionView, "compact");
  assert.equal(normalizeZaicodeUiPrefs({}).actionView, "compact");
  assert.equal(normalizeZaicodeUiPrefs({ actionView: "something-else" }).actionView, "compact");
  assert.equal(normalizeZaicodeUiPrefs({ actionView: "full" }).actionView, "full");
});

test("SRC-113: every call site passes the preference, so the switch reaches the screen", () => {
  // T-802: the bars share one hook, which reads the preference once for all of them.
  for (const file of [
    "../src/zaicode/ZaicodeFooterTools.tsx",
    "../src/zaicode/ZaicodeHeaderToolbar.tsx",
    "../src/zaicode/ZaicodeSidebarNavBlock.tsx",
    "../src/zaicode/ZaicodeTitleTools.tsx",
  ]) {
    const source = sourceOf(file);
    assert.match(
      source,
      /= useZaicodeLayoutBar</,
      `${file} must draw its buttons through the shared bar`,
    );
    assert.doesNotMatch(source, /isZaicodeLayoutEntryShown/, `${file} must not decide on its own`);
  }
  const bar = sourceOf("../src/zaicode/ZaicodeLayoutBar.tsx");
  assert.match(bar, /useZaicodeUiPrefs\(\(state\) => state\.actionView\)/);
  assert.equal(
    (bar.match(/zaicodeLayoutRows\(list, \{ working, hover, view, relevant \}\)/g) ?? []).length,
    1,
  );
  const single = sourceOf("../src/zaicode/ZaicodeSidebarHeaderTools.tsx");
  assert.match(
    single,
    /isZaicodeLayoutEntryShown\(entry, \{ working: sessions\.length, hover: true, view: actionView \}\)/,
  );
});

test("T-630: the inert Compact/Full toggle is gone from the header", () => {
  // The operator removed it: with no conditional entries configured it changed
  // nothing on screen, so it read as a dead button. The preference and its call
  // sites stay (Compact is still the behaviour); only the control is gone.
  assert.doesNotMatch(
    sourceOf("../src/zaicode/ZaicodeHeaderToolbar.tsx"),
    /ZaicodeActionViewToggle/,
  );
});

test("SRC-113: an unknown condition is 'always', so nothing hides behind a bad value", () => {
  assert.equal(normalizeZaicodeLayoutWhen(undefined), "always");
  assert.equal(normalizeZaicodeLayoutWhen("sometimes"), "always");
  assert.equal(normalizeZaicodeLayoutWhen("hover"), "hover");
  // An absent condition therefore stays on screen even without the Full switch.
  assert.equal(isZaicodeLayoutEntryShown({ visible: true }, { working: 0, hover: false }), true);
});
