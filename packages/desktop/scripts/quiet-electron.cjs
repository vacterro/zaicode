// T-414: every packaged-UI test runs on a machine where the operator is working.
// A gate that opens a real window steals the foreground, flashes the taskbar and
// can swallow a keystroke. These helpers keep the app fully functional while it
// never takes the screen:
//
//   * a window that can take focus is made non-focusable, removed from the
//     taskbar and moved far outside every virtual desktop, so Windows cannot
//     raise or highlight it;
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
 * with `focusable: false`, `skipTaskbar: true`) is deliberately left alone: it
 * cannot steal a keystroke, and a gate that asserts its bounds match a monitor
 * would measure a lie if this moved it.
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
          // setSkipTaskbar/setFocusable are what stop Windows raising the
          // window; blur() alone would let it take focus once at creation.
          win.setSkipTaskbar(true);
          win.setFocusable(false);
          win.setPosition(position, position);
          if (win.isVisible()) win.blur();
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
