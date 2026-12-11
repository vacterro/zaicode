import assert from "node:assert/strict";
import test from "node:test";
import { createPrimaryWindowCoordinator } from "../src/main/primaryWindowCoordinator.js";
import { shouldRecoverHungRenderer } from "../src/main/zaicodeCrashRecovery.js";
import { buildZaicodeTrayDiagnosticReport } from "../src/main/desktopTrayDiagnostics.js";
import { ZAICODE_TRAY_MENU } from "../src/main/zaicodeTrayMenuModel.js";

/** Window double: live counters plus an explicit renderer-health switch. */
function fakeWindow(options: { visible?: boolean; unresponsive?: boolean } = {}) {
  const state = {
    destroyed: false,
    visible: options.visible ?? false,
    unresponsive: options.unresponsive ?? false,
    shown: 0,
    focused: 0,
    destroyedCount: 0,
  };
  return {
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    isMinimized: () => false,
    isRendererCrashed: () => false,
    show: () => {
      state.shown += 1;
      state.visible = true;
    },
    focus: () => {
      state.focused += 1;
    },
    restore: () => {},
    destroy: () => {
      state.destroyedCount += 1;
      state.destroyed = true;
    },
    get unresponsive() {
      return state.unresponsive;
    },
    get shown() {
      return state.shown;
    },
    get focused() {
      return state.focused;
    },
    get destroyedCount() {
      return state.destroyedCount;
    },
  };
}

function coordinator(
  windows: ReturnType<typeof fakeWindow>[],
  options: { unhealthy?: boolean } = {},
) {
  const recovered: { reason: string }[] = [];
  const probes: string[] = [];
  const infos: string[] = [];
  const instance = createPrimaryWindowCoordinator({
    listWindows: () => windows,
    isRendererUnhealthy:
      options.unhealthy === false
        ? undefined
        : (window) => Boolean((window as ReturnType<typeof fakeWindow>).unresponsive),
    recoverUnhealthyRenderer: (_window, reason) => {
      recovered.push({ reason });
    },
    probeRendererHealth: (_window, reason) => {
      probes.push(reason);
    },
    resolveStartupWindowBootstrap: async () => ({}),
    createWindow: () => {},
    logger: { info: (message: string) => infos.push(message) },
  });
  return { instance, recovered, probes, infos };
}

test("T-735: a tray reveal shows the window and requests one bounded recovery for a hung renderer", async () => {
  const window = fakeWindow({ visible: false, unresponsive: true });
  const harness = coordinator([window]);

  await harness.instance.ensurePrimaryWindow("tray-show-current-window");

  assert.equal(window.shown, 1);
  assert.equal(window.focused, 1);
  assert.equal(window.destroyedCount, 0, "the window is not replaced for a hung renderer");
  assert.equal(harness.recovered.length, 1, "exactly one recovery request per reveal");
  assert.equal(harness.probes.length, 0, "a known-hung renderer is not probed, it is recovered");
  assert.equal(harness.recovered[0]!.reason, "tray-show-current-window");
});

test("T-735: a healthy hidden window is revealed without touching the renderer", async () => {
  const window = fakeWindow({ visible: false, unresponsive: false });
  const harness = coordinator([window]);

  await harness.instance.ensurePrimaryWindow("tray-show-current-window");

  assert.equal(window.shown, 1);
  assert.equal(harness.recovered.length, 0);
  assert.deepEqual(harness.probes, ["tray-show-current-window"], "the event loop is actively checked");
});

test("T-735: without a synchronous health signal the reveal still probes the renderer", async () => {
  const window = fakeWindow({ visible: false, unresponsive: true });
  const harness = coordinator([window], { unhealthy: false });

  await harness.instance.ensurePrimaryWindow("app-ready");

  assert.equal(harness.recovered.length, 0);
  assert.deepEqual(harness.probes, ["app-ready"]);
});

test("T-735: hung-renderer recovery is bounded by a cooldown", () => {
  assert.equal(shouldRecoverHungRenderer({ now: 10_000, lastRecoveryAt: 0 }), true);
  assert.equal(shouldRecoverHungRenderer({ now: 10_000, lastRecoveryAt: 9_000 }), false);
  assert.equal(shouldRecoverHungRenderer({ now: 70_000, lastRecoveryAt: 9_000 }), true);
  assert.equal(shouldRecoverHungRenderer({ now: Number.NaN, lastRecoveryAt: 0 }), false);
});

test("T-735: the tray exposes native recovery actions that do not need the renderer", () => {
  const ids = ZAICODE_TRAY_MENU.flatMap((entry) => (entry === "separator" ? [] : [entry.id]));
  assert.ok(ids.includes("open"), "restore interface stays available");
  assert.ok(ids.includes("reloadInterface"), "safe renderer reload");
  assert.ok(ids.includes("copyReport"), "diagnostic report copy");
  assert.ok(ids.includes("openDiagnostics"), "diagnostic folder");
});

test("T-735: the tray diagnostic report carries identity and window health only", () => {
  const report = buildZaicodeTrayDiagnosticReport({
    generatedAt: "2026-12-05T13:20:00.000Z",
    appVersion: "1.2.3",
    pid: 4242,
    platform: "win32",
    executablePath: "C:\\ZAICODE\\ZAICODE.exe",
    appPath: "C:\\ZAICODE\\resources\\app.asar",
    packaged: true,
    logsDir: "C:\\Users\\x\\.zaicode\\v2\\logs",
    crashDir: "C:\\Users\\x\\.zaicode\\v2\\crash",
    autoRestartOnCrash: false,
    windows: [
      {
        id: 7,
        visible: true,
        minimized: false,
        unresponsive: true,
        waitingForResponse: true,
        lastRecoveryAt: 1234,
        url: "file:///app/index.html?restoreSession=true\nforged: value",
      },
    ],
  });

  assert.match(report, /pid: 4242/);
  assert.match(report, /autoRestartOnCrash: false/);
  assert.match(report, /window 7 visible=true minimized=false unresponsive=true/);
  assert.match(report, /lastRecoveryAt=1234/);
  assert.ok(!report.includes("\nforged: value"), "URL newlines cannot forge report fields");
  assert.match(report, /restoreSession=true forged: value/);
});
