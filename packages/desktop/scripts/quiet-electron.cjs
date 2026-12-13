// T-414: every packaged-UI test runs on a machine where the operator is working.
// A gate that opens a real window steals the foreground, flashes the taskbar and
// can swallow a keystroke. These helpers keep the app fully functional while it
// never takes the screen:
//
//   * `--zaicode-quiet-windows` makes the app itself open every window hidden,
//     off-screen and without activation (src/main/zaicodeQuietWindows.ts). Only
//     the app can do that: this harness attaches after the first window exists;
//   * a build older than that switch gets the late treatment below, once per
//     window. It costs one hop of the foreground, because on Windows both
//     `setFocusable(false)` and `blur()` activate the next visible window. A
//     script must therefore never repeat those calls itself;
//   * Chromium treats an off-screen window as "occluded" and throttles rAF and
//     timers to about 1 Hz. The launch flags below keep the hidden renderer at
//     full rate, so what a gate measures is the layout a user would get.
//   * Chromium audio is muted from launch, including before Playwright attaches.
//   * Browser notifications and Electron native toasts are suppressed in the
//     test process, including completion toasts from non-focusable windows.
//
// Playwright drives the page over CDP, which needs neither OS focus nor a
// painted window: clicks, typing, `setViewportSize` and screenshots all work
// off-screen.
const QUIET_LAUNCH_ARGS = [
  "--zaicode-quiet-windows",
  "--mute-audio",
  "--disable-notifications",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

/** Far outside any virtual desktop: never drawn, never alt-tabbed to. */
const QUIET_WINDOW_POSITION = -32000;

/**
 * Move every focusable window of `app` out of the operator's way.
 *
 * A window that already cannot take focus (the ProTrail overlays are created
 * with `focusable: false`, `skipTaskbar: true`) is left alone: the app itself keeps
 * those above the monitors in a quiet launch, all by the same distance, and the
 * gate that checks their bounds allows for it.
 *
 * Safe to call at any time and safe to call again: a resize can re-show an
 * off-screen window on some Windows builds, so callers re-run it after
 * `setSize`/`setViewportSize` and after a reload.
 */
async function quietWindows(app) {
  if (!app) return;
  await app
    .evaluate(({ BrowserWindow, Notification }, position) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try {
          win.webContents.setAudioMuted(true);
          if (!win.isFocusable()) continue;
          // All three do nothing in a build that keeps its own windows quiet.
          win.setSkipTaskbar(true);
          win.setFocusable(false);
          win.setPosition(position, position);
        } catch {
          // A window destroyed between the check and the call is fine.
        }
      }
      Notification.prototype.show = function suppressTestNotification() {};
    }, QUIET_WINDOW_POSITION)
    .catch(() => undefined);
}

/**
 * Keep every window of `app` quiet for its whole lifetime, including windows
 * created later (a second window, an update prompt, a relaunch). Returns the
 * function to call after a resize or a reload.
 */
function installQuietWindows(app) {
  // Attach before the first sweep: a window created between the sweep and the
  // listener would otherwise be visible for its whole life.
  app.on("window", () => {
    void quietWindows(app);
  });
  void quietWindows(app);
  return () => quietWindows(app);
}

module.exports = {
  QUIET_LAUNCH_ARGS,
  QUIET_WINDOW_POSITION,
  quietWindows,
  installQuietWindows,
};
