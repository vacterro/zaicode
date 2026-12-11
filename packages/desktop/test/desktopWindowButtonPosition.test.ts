import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

/**
 * SRC-372/T-520 P3: `syncWindowControlsOverlayForZoomLevel` called the native
 * `setTitleBarOverlay` on every Windows window, including windows created
 * without `titleBarOverlay`, and Electron answers that with a thrown
 * "Titlebar overlay is not enabled" that escaped as an uncaught main-process
 * exception. The module is transpiled with a mocked `electron` so the crash
 * path is provable without a real Electron runtime.
 */

interface FakeWindow {
  id: number;
  destroyed: boolean;
  overlayCalls: number[];
  sent: Array<{ channel: string; payload: unknown }>;
  isDestroyed: () => boolean;
  setTitleBarOverlay: (options: { height?: number }) => void;
  webContents: { send: (channel: string, payload: unknown) => void };
}

function fakeWindow(): FakeWindow {
  const win: FakeWindow = {
    id: 1,
    destroyed: false,
    overlayCalls: [],
    sent: [],
    isDestroyed: () => win.destroyed,
    setTitleBarOverlay: (options) => {
      // Electron's real behaviour for a window without the native overlay.
      if (!overlayEnabled) throw new TypeError("Titlebar overlay is not enabled");
      win.overlayCalls.push(options.height ?? -1);
    },
    webContents: {
      send: (channel, payload) => {
        win.sent.push({ channel, payload });
      },
    },
  };
  let overlayEnabled = false;
  (win as unknown as { enableOverlay: () => void }).enableOverlay = () => {
    overlayEnabled = true;
  };
  return win;
}

interface ModuleExports {
  syncWindowControlsOverlayForZoomLevel: (
    targetWindow: unknown,
    zoomLevel: number,
  ) => void;
  registerCustomWindowsControls: (targetWindow: unknown) => void;
  registerNativeTitleBarOverlay: (targetWindow: unknown) => void;
  WINDOWS_WINDOW_CONTROLS_BASE_RIGHT_PADDING_PX: number;
}

function loadModule(): ModuleExports {
  const source = readFileSync(join(import.meta.dirname, "../src/main/desktopWindowButtonPosition.ts"), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    electron: { nativeTheme: { shouldUseDarkColors: false } },
    "@zcode/shared": { PlatformChannels: { WindowControlsOverlayChanged: "window-controls-overlay-changed" } },
    "./desktopZoom.js": { resolveDesktopZoomFactorForLevel: (level: number) => 1 + level / 10 },
  };
  const cache = new Map<string, { exports: unknown }>();
  const load = (id: string): { exports: unknown } => {
    const cached = cache.get(id);
    if (cached) return cached;
    if (id in dependencies) {
      const provided = { exports: dependencies[id] };
      cache.set(id, provided);
      return provided;
    }
    const module = { exports: {} as unknown };
    cache.set(id, module);
    const factory = new Function("require", "module", "exports", compiled) as (
      require: (id: string) => unknown,
      module: { exports: unknown },
      exports: unknown,
    ) => void;
    factory((dependency) => load(dependency).exports, module, module.exports);
    return module;
  };
  return load("desktopWindowButtonPosition.js").exports as ModuleExports;
}

const buttonPosition = loadModule();

test("a window without the native overlay gets metrics, not a native overlay call", () => {
  const win = fakeWindow();
  assert.doesNotThrow(() => {
    buttonPosition.syncWindowControlsOverlayForZoomLevel(win, 0);
  });
  assert.deepEqual(win.overlayCalls, [], "no native overlay write on an incapable window");
  assert.equal(win.sent.length, 1, "the renderer still learns the layout metrics");
});

test("a registered native overlay window is resized with the zoom level", () => {
  const win = fakeWindow();
  (win as unknown as { enableOverlay: () => void }).enableOverlay();
  buttonPosition.registerNativeTitleBarOverlay(win);
  buttonPosition.syncWindowControlsOverlayForZoomLevel(win, 2);
  assert.equal(win.overlayCalls.length, 1);
  assert.ok((win.overlayCalls[0] ?? 0) > 48, "overlay height follows the zoom factor");
});

test("a custom-controls window keeps the fixed padding and never touches the native overlay", () => {
  const win = fakeWindow();
  buttonPosition.registerCustomWindowsControls(win);
  buttonPosition.syncWindowControlsOverlayForZoomLevel(win, 3);
  assert.deepEqual(win.overlayCalls, []);
  assert.deepEqual(win.sent, [
    {
      channel: "window-controls-overlay-changed",
      payload: { rightPaddingPx: buttonPosition.WINDOWS_WINDOW_CONTROLS_BASE_RIGHT_PADDING_PX },
    },
  ]);
});

test("a destroyed window is ignored", () => {
  const win = fakeWindow();
  win.destroyed = true;
  buttonPosition.syncWindowControlsOverlayForZoomLevel(win, 1);
  assert.deepEqual(win.overlayCalls, []);
  assert.deepEqual(win.sent, []);
});
