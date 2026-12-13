import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  keepZaicodeWindowQuiet,
  ZAICODE_QUIET_OVERLAY_SHIFT,
  ZAICODE_QUIET_POSITION,
  ZAICODE_QUIET_WINDOWS_SWITCH,
  zaicodeQuietOverlayBounds,
  zaicodeQuietWindowOptions,
  zaicodeQuietWindows,
  type QuietableWindow,
} from "../src/main/zaicodeQuietWindows.js";

// Operator, 2026-12-13: while tests ran, the focus wandered through the open
// windows and background windows popped up. Every call that can activate a
// window, or hand the activation to another one, is recorded here.

function fakeWindow(focusable = true) {
  const calls: string[] = [];
  const state = {
    visible: false,
    minimized: false,
    size: [1280, 800],
    position: [100, 100],
    opacity: 1,
    mouse: true,
  };
  const record =
    (name: string, effect?: (...args: never[]) => void) =>
    (...args: never[]) => {
      calls.push(name);
      effect?.(...args);
    };
  const win = {
    isFocusable: () => focusable,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    getSize: () => state.size,
    setSize: record("setSize", (width: number, height: number) => (state.size = [width, height])),
    setPosition: record("setPosition", (x: number, y: number) => (state.position = [x, y])),
    setOpacity: record("setOpacity", (opacity: number) => (state.opacity = opacity)),
    setIgnoreMouseEvents: record(
      "setIgnoreMouseEvents",
      (ignore: boolean) => (state.mouse = !ignore),
    ),
    showInactive: record("showInactive", () => (state.visible = true)),
    restore: record("restore", () => (state.minimized = false)),
    ...Object.fromEntries(
      [
        "setBounds",
        "setSkipTaskbar",
        "setFocusable",
        "setAlwaysOnTop",
        "show",
        "focus",
        "blur",
        "moveTop",
        "center",
        "maximize",
        "flashFrame",
      ].map((name) => [name, record(name)]),
    ),
  } as unknown as QuietableWindow;
  return { win, calls, state };
}

/** On Windows each of these activates this window or the next visible one. */
const ACTIVATING = [
  "show",
  "focus",
  "blur",
  "moveTop",
  "maximize",
  "setFocusable",
  "setAlwaysOnTop",
  "flashFrame",
];

test("a quiet window never activates anything, whatever the app asks of it", () => {
  const { win, calls, state } = fakeWindow();
  assert.equal(keepZaicodeWindowQuiet(win), true);
  win.show();
  win.focus();
  win.moveTop();
  win.center();
  win.maximize();
  win.setAlwaysOnTop(true);
  win.flashFrame(true);
  win.setFocusable(false);
  win.blur();
  win.show();
  assert.deepEqual(
    calls.filter((name) => ACTIVATING.includes(name)),
    [],
  );
  assert.equal(
    calls.filter((name) => name === "showInactive").length,
    1,
    "shown once, without activation",
  );
  assert.deepEqual(state.position, [ZAICODE_QUIET_POSITION, ZAICODE_QUIET_POSITION]);
  assert.equal(state.opacity, 0, "nothing to see if a window manager brings it back");
  assert.equal(state.mouse, false);
  assert.equal(state.visible, true, "the app still sees a visible window and paints it");
});

test("a quiet window keeps its size changes and loses its place changes", () => {
  const { win, state } = fakeWindow();
  keepZaicodeWindowQuiet(win);
  win.setBounds({ x: 0, y: 0, width: 900, height: 600 });
  win.setPosition(10, 10);
  assert.deepEqual(state.size, [900, 600]);
  win.setBounds({ x: 5, height: 700 });
  assert.deepEqual(state.size, [900, 700]);
  assert.deepEqual(state.position, [ZAICODE_QUIET_POSITION, ZAICODE_QUIET_POSITION]);
});

test("a window that cannot take the focus keeps its place", () => {
  const { win, calls } = fakeWindow(false);
  assert.equal(keepZaicodeWindowQuiet(win), false);
  win.setPosition(0, 0);
  assert.deepEqual(calls, ["setPosition"]);
});

test("a cursor-trail overlay covers its monitor, and in a test launch no monitor at all", () => {
  const monitors = [-1080, 0, 1440].map((y) => ({ x: 0, y, width: 2560, height: 1440 }));
  for (const monitor of monitors) {
    assert.deepEqual(zaicodeQuietOverlayBounds(monitor, ["ZAICODE.exe"]), monitor);
    const away = zaicodeQuietOverlayBounds(monitor, [`--${ZAICODE_QUIET_WINDOWS_SWITCH}`]);
    assert.deepEqual(away, { ...monitor, y: monitor.y + ZAICODE_QUIET_OVERLAY_SHIFT });
    assert.ok(
      monitors.every((other) => away.y + away.height <= other.y),
      "above every monitor",
    );
  }
  const read = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
  assert.match(read("../src/main/desktopMainIpcPlatform.ts"), /place: zaicodeQuietOverlayBounds/);
  const overlays = read("../src/main/zaicodeProtrailGlobal.ts");
  assert.deepEqual(overlays.match(/setBounds\((?!placeOf|bounds \? placeOf)[^)]*/g), null);
  assert.match(
    read("../scripts/verify-zaicode-protrail.cjs"),
    new RegExp(
      `QUIET_OVERLAY_SHIFT = ${String(ZAICODE_QUIET_OVERLAY_SHIFT).replace(/000$/, "_000")};`,
    ),
    "the gate knows the same distance",
  );
});

test("an ordinary start is not quiet, and every test launch is", () => {
  assert.equal(zaicodeQuietWindows(["ZAICODE.exe"]), false);
  assert.equal(zaicodeQuietWindows(["ZAICODE.exe", `--${ZAICODE_QUIET_WINDOWS_SWITCH}`]), true);
  assert.deepEqual(zaicodeQuietWindowOptions(["ZAICODE.exe"]), {});
  // FancyZones moves every new window to the active monitor, except a tool window.
  assert.equal(zaicodeQuietWindowOptions([`--${ZAICODE_QUIET_WINDOWS_SWITCH}`]).type, "toolbar");
  const harness = readFileSync(join(import.meta.dirname, "../scripts/quiet-electron.cjs"), "utf8");
  assert.match(
    harness,
    new RegExp(`"--${ZAICODE_QUIET_WINDOWS_SWITCH}"`),
    "the harness passes the switch",
  );
  const main = readFileSync(join(import.meta.dirname, "../src/main/index.ts"), "utf8");
  assert.ok(
    main.indexOf("desktopEarlyQuietWindowsBootstrap") < main.indexOf('from "electron"'),
    "the mode is in place before any window code runs",
  );
});

test("no window is born visible in a test launch", () => {
  const root = join(import.meta.dirname, "../src/main");
  const born: string[] = [];
  for (const entry of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".ts")) continue;
    const source = readFileSync(join(root, entry), "utf8");
    for (const call of source.matchAll(/new BrowserWindow\(([\s\S]*?)\n {0,6}\}?\)/g)) {
      // `windowOptions` of the computer-use indicator is built with `show: false` in its own module.
      if (/show: false|zaicodeQuietWindowOptions\(\)|windowOptions/.test(call[0])) continue;
      born.push(entry);
    }
  }
  assert.deepEqual(born, []);
});
