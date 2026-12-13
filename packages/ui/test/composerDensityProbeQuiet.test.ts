/**
 * T-414 / SRC-304 — the packaged-UI tests stay silent.
 *
 * Every script in `packages/desktop/scripts` that launches the packaged app runs
 * on the operator's machine, often while they are working. "It must not steal
 * focus" is therefore a contract, and it lives in ONE place:
 * `quiet-electron.cjs`. This test pins that shared implementation and then
 * checks that every launching script actually uses it — a new gate that calls
 * `_electron.launch` on its own would otherwise reintroduce a window that
 * surfaces, and nothing would notice.
 *
 *  1. every focusable window is moved off-screen before it is measured;
 *  2. it is removed from the taskbar and made non-focusable, so it cannot be
 *     raised, alt-tabbed to, or focused after launch;
 *  3. Chromium is told not to throttle an occluded/backgrounded renderer, so the
 *     off-screen window still measures a fully applied layout (otherwise the
 *     rAF-coalesced density decision would be read mid-flight);
 *  4. a window that ALREADY cannot take focus is left where it is — the ProTrail
 *     overlays must stay on their monitors, because a gate asserts that.
 *
 * A source-level pin is the right level here: the behaviour itself needs a real
 * desktop session, and the operator's complaint ("these tests steal focus") is
 * about the harness, which is what this covers.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const scriptsDir = join(import.meta.dirname, "../../desktop/scripts");
const read = (name: string) => readFileSync(join(scriptsDir, name), "utf8");

const quiet = read("quiet-electron.cjs");

/** Every script that launches the packaged app, found rather than listed. */
const launchSites = readdirSync(scriptsDir)
  .filter((name) => name.endsWith(".cjs"))
  .filter((name) => read(name).includes("_electron.launch"));

test("T-414: the shared helper makes windows non-focusable and drops them from the taskbar", () => {
  assert.match(quiet, /win\.setSkipTaskbar\(true\)/, "the window leaves the taskbar");
  assert.match(quiet, /win\.setFocusable\(false\)/, "the window cannot take focus");
  assert.match(quiet, /win\.setPosition\(position,\s*position\)/, "the window moves off every display");
});

test("T-414: the helper quiets windows at creation, not only once at startup", () => {
  // Quieting only after the page loads would let the first window flash and grab
  // focus on a fresh launch, which is exactly what the operator saw.
  assert.match(quiet, /app\.on\("window"/, "a new window is quieted on creation");
  assert.match(quiet, /void quietWindows\(app\)/, "the initial sweep runs too");
});

test("T-414: the off-screen renderer is never throttled into a half-applied layout", () => {
  for (const flag of [
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ]) {
    assert.ok(quiet.includes(flag), `the launch keeps ${flag}`);
  }
});

test("T-414: a window that already cannot take focus is left in place", () => {
  // The ProTrail overlays are created focusable:false and a gate asserts their
  // bounds equal their monitor's: moving them would make that gate measure a lie.
  assert.match(quiet, /!win\.isFocusable\(\)\) continue/, "unfocusable windows are skipped");
});

test("T-414: the helper never shows, maximizes or focuses a window", () => {
  assert.doesNotMatch(quiet, /\.show\(\)/, "no explicit show");
  assert.doesNotMatch(quiet, /\.focus\(\)/, "no explicit focus");
  assert.doesNotMatch(quiet, /\.maximize\(\)/, "no maximize (it would reveal the window)");
});

test("T-414: every script that launches the app goes through the quiet helper", () => {
  assert.ok(launchSites.length >= 7, `the launching scripts were found (${launchSites.length})`);
  const loud = launchSites.filter((name) => {
    const source = read(name);
    return !source.includes("installQuietWindows(") || !source.includes("QUIET_LAUNCH_ARGS");
  });
  assert.deepEqual(loud, [], `these launch the app without the quiet contract: ${loud.join(", ")}`);
});

test("a script never repeats the calls that hand the foreground to another window", () => {
  // Windows: `setFocusable(false)` and `blur()` activate the NEXT visible window.
  // The density probe used to call the first once per measured width, so the focus
  // walked through the operator's windows for the whole run.
  const code = (source: string) => source.replace(/^\s*\/\/.*$/gm, "");
  const wandering = readdirSync(scriptsDir)
    .filter((name) => name.endsWith(".cjs") && name !== "quiet-electron.cjs")
    .filter((name) => /\.setFocusable\(|\bwin(dow)?\.(blur|focus|show)\(/.test(code(read(name))));
  assert.deepEqual(wandering, []);
  assert.doesNotMatch(code(quiet), /\.blur\(/, "the shared helper does not blur either");
  assert.match(quiet, /"--zaicode-quiet-windows"/, "the app itself opens its windows quietly");
});

test("no test script opens a console window for a child process", () => {
  const builds = /macos|bundle|dev|node-pty|run-production|build-/;
  const loud: string[] = [];
  for (const name of readdirSync(scriptsDir).filter((file) => /\.[cm]js$/.test(file) && !builds.test(file))) {
    const source = read(name);
    if (!source.includes("child_process")) continue;
    for (const call of source.matchAll(/(?<![\w.])(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\(/g)) {
      let depth = 1;
      let end = call.index + call[0].length;
      for (; end < source.length && depth > 0; end += 1) depth += source[end] === "(" ? 1 : source[end] === ")" ? -1 : 0;
      if (!source.slice(call.index, end).includes("windowsHide")) loud.push(`${name}: ${source.slice(call.index, call.index + 60)}`);
    }
  }
  assert.deepEqual(loud, []);
});

test("T-414: a script re-quiets after a resize, which can re-show an off-screen window", () => {
  // Windows can put an off-screen window back on a display when it is resized:
  // both the boot gate and the density probe resize, so both must re-hide.
  const boot = read("verify-zaicode-boot.cjs");
  assert.match(boot, /await requiet\(\);/, "the boot gate re-hides after setViewportSize");
  assert.match(read("composerDensityProbe.cjs"), /await requiet\(\);/, "the probe re-hides after setSize");
});

test("T-414: the capture is opt-in, so the ordinary unit suite never launches the app", () => {
  const geometryTest = readFileSync(
    join(import.meta.dirname, "composerDensityGeometry.test.ts"),
    "utf8",
  );
  assert.match(geometryTest, /process\.env\.COMPOSER_GEOMETRY_JSON/, "the capture path is explicit");
  assert.match(geometryTest, /skip = geometry \? false/, "no capture means skipped, not launched");
  assert.doesNotMatch(geometryTest, /_electron|playwright/, "the unit test never spawns the app itself");
});
