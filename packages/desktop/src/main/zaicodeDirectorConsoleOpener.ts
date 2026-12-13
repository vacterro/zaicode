/**
 * T-617 / T-619 runtime entry point for opening the Director Live Console.
 * Main wires the live window/Host registries once at boot; every opener or
 * reconnect call is a pure presentation action against those registries --
 * never a new execution owner.
 */

import { app, BrowserWindow } from "electron";
import { createDirectorWindowBootstrap } from "./zaicodeDirectorWindowHost.js";
import { logger } from "./logger.js";
import { zaicodeQuietWindowOptions } from "./zaicodeQuietWindows.js";

interface ConsoleRuntime {
  getMainWindows(): readonly BrowserWindow[];
  windowHostProcessMap: ReadonlyMap<number, import("electron").UtilityProcess>;
  currentLocale: string;
}

let runtime: ConsoleRuntime | null = null;
let bootstrap: ReturnType<typeof createDirectorWindowBootstrap> | null = null;

export function configureDirectorConsoleRuntime(next: ConsoleRuntime): void {
  runtime = next;
  bootstrap = null;
}

function ensureBootstrap() {
  if (bootstrap) return bootstrap;
  if (!runtime) return null;
  bootstrap = createDirectorWindowBootstrap({
    isPackaged: app.isPackaged,
    env: { ...process.env, ZAICODE_LOCALE: runtime.currentLocale },
    getMainWindows: runtime.getMainWindows,
    windowHostProcessMap: runtime.windowHostProcessMap,
    createWindow: (options) => new BrowserWindow({ ...options, ...zaicodeQuietWindowOptions() }),
    logger,
  });
  return bootstrap;
}

export function openDirectorLiveConsole(
  selection?: {
    directorWorkspaceKey?: string | null;
    directorWorkspacePath?: string | null;
  } | null,
): { opened: boolean; reason?: string } {
  const active = ensureBootstrap();
  if (!active) {
    return { opened: false, reason: "Director console runtime is not configured" };
  }
  // T-620: the console is a singleton presentation client. A selection only
  // steers which existing project lane it shows; it never opens a Host,
  // campaign, session or model job.
  const result = active.open(
    selection
      ? {
          workspaceKey: selection.directorWorkspaceKey ?? null,
          workspacePath: selection.directorWorkspacePath ?? null,
        }
      : null,
  );
  return { opened: result.created || result.focused };
}

/** Notify an already-open console that a main Host became ready (never opens or spawns anything). */
export function notifyDirectorConsoleHostReady(): void {
  bootstrap?.notifyHostReady();
}

/** Notify an already-open console that a main Host exited (never spawns anything). */
export function notifyDirectorConsoleHostExited(hostId?: string): void {
  bootstrap?.notifyHostExited(hostId);
}
