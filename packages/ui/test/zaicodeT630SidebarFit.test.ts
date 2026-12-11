import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// T-630: the operator removed the left header button that did nothing
// (Compact/Full) and reported that a project row's right-side controls ran
// past the sidebar edge. The header assertion lives in zaicodeT144; this file
// pins the two layout facts that keep the row inside its panel.

const source = (path: string) => readFileSync(join(import.meta.dirname, "../src", path), "utf8");

test("T630: the project row clips its own wide right zone instead of painting past the panel", () => {
  const row = source("WorkspaceSidebarItem.tsx");
  // The wrapper is a flex row whose label trigger is flex-1/min-w-0. Without
  // min-w-0 + overflow-hidden on the wrapper, an over-wide status zone escapes.
  assert.match(
    row,
    /"group flex min-w-0 items-center gap-2 overflow-hidden rounded-lg/,
    "row wrapper bounds its own content",
  );
  // The status zone is the one unbounded child (timer text, STALL, BG, waiting).
  assert.match(
    row,
    /flex min-w-0 max-w-\[84px\] overflow-hidden/,
    "status zone is capped and clipped",
  );
  assert.match(
    row,
    /<span className="flex min-w-0 items-center gap-1 text-ui-xs tabular-nums text-foreground-subtle">/,
    "status content can shrink inside the cap",
  );
});

test("T630: the header no longer renders the dead Compact/Full toggle", () => {
  const toolbar = source("zaicode/ZaicodeHeaderToolbar.tsx");
  assert.doesNotMatch(toolbar, /ZaicodeActionViewToggle/);
  assert.match(toolbar, /<ZaicodeOverflowRow/);
});
