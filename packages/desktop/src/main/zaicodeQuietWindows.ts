/**
 * Quiet windows: the packaged app under test must never take the screen.
 *
 * Tests run on a desktop where the operator is working. The harness
 * (`scripts/quiet-electron.cjs`) could only act once it had attached, and by
 * then the app had already shown and focused its splash and its main window.
 * Taking the focus away again is worse on Windows: `win.blur()` and
 * `win.setFocusable(false)` both hand the foreground to the NEXT visible
 * window, so the focus wandered through whatever the operator had open.
 *
 * With `--zaicode-quiet-windows` a window never has the focus in the first
 * place. It opens far outside every display, appears without activation, and
 * every later request to raise, centre, maximize or focus it does nothing.
 *
 * Outside every display is not enough: PowerToys FancyZones ("move newly
 * created windows to the active monitor") brings such a window back in front of
 * the operator. It leaves tool windows alone, so the windows a test opens are
 * tool windows, and all of them are fully transparent and let the mouse through
 * in case something else moves them.
 * Layout and painting are unchanged: the page still gets its real size.
 */

export const ZAICODE_QUIET_WINDOWS_SWITCH = "zaicode-quiet-windows";

/** Far outside any virtual desktop: never drawn, never reached by the mouse. */
export const ZAICODE_QUIET_POSITION = -32_000;

/**
 * How far a cursor-trail overlay moves up in a test launch. One overlay covers a whole monitor and
 * stays on top of everything, so on the real monitors it lands over a full-screen game. All of them
 * move by the same amount, so the gate can still check that each one matches its own monitor.
 */
export const ZAICODE_QUIET_OVERLAY_SHIFT = -20_000;

/** True in a test launch. `argv` rather than Electron's command line, so this module needs no Electron. */
export function zaicodeQuietWindows(argv: readonly string[] = process.argv): boolean {
  return argv.includes(`--${ZAICODE_QUIET_WINDOWS_SWITCH}`);
}

/** Extra constructor options in a test launch: these cannot be set on a window that exists. */
export function zaicodeQuietWindowOptions(argv: readonly string[] = process.argv): {
  show?: false;
  type?: "toolbar";
} {
  return zaicodeQuietWindows(argv) ? { show: false, type: "toolbar" } : {};
}

/** The place of a cursor-trail overlay for a monitor: the monitor, or far above it in a test launch. */
export function zaicodeQuietOverlayBounds<T extends { y: number }>(
  bounds: T,
  argv: readonly string[] = process.argv,
): T {
  return zaicodeQuietWindows(argv)
    ? { ...bounds, y: bounds.y + ZAICODE_QUIET_OVERLAY_SHIFT }
    : bounds;
}

type Bounds = { x?: number; y?: number; width?: number; height?: number };

/** The part of BrowserWindow this module touches. */
export type QuietableWindow = {
  isFocusable(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  getSize(): number[];
  setSize(width: number, height: number): void;
  setPosition(x: number, y: number, animate?: boolean): void;
  setBounds(bounds: Bounds, animate?: boolean): void;
  setSkipTaskbar(skip: boolean): void;
  setFocusable(focusable: boolean): void;
  setAlwaysOnTop(flag: boolean): void;
  setOpacity(opacity: number): void;
  setIgnoreMouseEvents(ignore: boolean): void;
  show(): void;
  showInactive(): void;
  focus(): void;
  blur(): void;
  moveTop(): void;
  center(): void;
  maximize(): void;
  restore(): void;
  flashFrame(flag: boolean): void;
};

/**
 * Makes one window quiet for its whole life. A window created non-focusable is
 * left alone: the cursor-trail overlays place themselves (`zaicodeQuietOverlayBounds`)
 * and their gate checks size and place.
 */
export function keepZaicodeWindowQuiet(win: QuietableWindow): boolean {
  if (!win.isFocusable()) return false;
  const native = {
    setPosition: win.setPosition.bind(win),
    showInactive: win.showInactive.bind(win),
    restore: win.restore.bind(win),
    setSkipTaskbar: win.setSkipTaskbar.bind(win),
    setOpacity: win.setOpacity.bind(win),
  };
  const nothing = () => undefined;
  const away = () => {
    native.setPosition(ZAICODE_QUIET_POSITION, ZAICODE_QUIET_POSITION);
    native.setOpacity(0);
  };
  const appear = () => {
    away();
    if (win.isMinimized()) native.restore();
    if (!win.isVisible()) native.showInactive();
    away();
    // Windows adds the taskbar button when the window appears, so it is removed after that too.
    native.setSkipTaskbar(true);
  };
  away();
  native.setSkipTaskbar(true);
  win.setIgnoreMouseEvents(true);
  win.show = appear;
  win.showInactive = appear;
  win.restore = appear;
  // `blur` and `setFocusable` would activate the operator's next window.
  for (const name of [
    "focus",
    "blur",
    "moveTop",
    "center",
    "maximize",
    "flashFrame",
    "setFocusable",
    "setAlwaysOnTop",
    "setPosition",
    "setSkipTaskbar",
    "setOpacity",
    "setIgnoreMouseEvents",
  ] as const)
    win[name] = nothing;
  win.setBounds = (bounds) => {
    const [width = 0, height = 0] = win.getSize();
    win.setSize(bounds.width ?? width, bounds.height ?? height);
  };
  return true;
}
