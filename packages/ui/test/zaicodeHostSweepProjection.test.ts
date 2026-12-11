import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

/**
 * SRC-373/T-522: desktop autonomy may not depend on a React timer. The
 * supervisor hook has no renderer harness in this package, so the ownership
 * property is pinned structurally: when the Host sweep surface exists the
 * renderer subscribes to due ticks and returns before the interval branch, and
 * the interval stays only as the hostless fallback.
 */

const source = readFileSync(
  join(import.meta.dirname, "../src/zaicode/zaicodeBackgroundSupervisor.ts"),
  "utf8",
);

test("the supervisor reacts to Host sweep ticks instead of owning a cadence", () => {
  const hostBranch = source.indexOf("onHostSweepDue");
  const interval = source.indexOf("setInterval(sweep, 15000)");
  assert.ok(hostBranch > 0, "the Host due subscription exists");
  assert.ok(interval > 0, "the hostless fallback interval still exists");
  assert.ok(hostBranch < interval, "the Host branch is evaluated first");
});

test("the hostless interval is unreachable while the Host sweep exists", () => {
  const hostBranchStart = source.indexOf("if (hostSweep && typeof hostSweep.onHostSweepDue");
  const hostBranchReturn = source.search(/return \(\) => \{\s*unsubscribe\(\);\s*\};/);
  const interval = source.indexOf("setInterval(sweep, 15000)");
  assert.ok(hostBranchStart > 0);
  assert.ok(hostBranchReturn > hostBranchStart, "the Host branch returns its own disposer");
  assert.ok(interval > hostBranchReturn, "the interval sits after that early return");
});

test("an unmounted renderer unsubscribes instead of clearing an interval", () => {
  assert.match(source, /return \(\) => \{\s*unsubscribe\(\);\s*\};/);
});
