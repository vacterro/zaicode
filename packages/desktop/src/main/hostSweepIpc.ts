/**
 * Desktop main IPC for the Host-owned sweep ticker (SRC-373 / T-522).
 *
 * The renderer subscribes to the due event and runs the project sweep when the
 * Host says so; it no longer owns the cadence. `GetHostSweepState` exposes the
 * deadline so the UI can show it instead of guessing.
 */

import { BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { app } from "electron";
import { PlatformChannels } from "@zcode/shared";
import { createHostSweepScheduler, type HostSweepSchedulerLogger } from "./hostSweepScheduler.js";

const SWEEP_FILE_NAME = "zaicode-host-sweep.json";

export interface RegisterHostSweepIpcOptions {
  filePath?: string;
  intervalMs?: number;
  logger?: HostSweepSchedulerLogger;
  /** Extra main-process work the Host owns on every due tick (T-708). */
  onDue?: () => void;
}

function broadcastDue(payload: { nextAt: number; tick: number; overdue: boolean }): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    const contents = window.webContents;
    if (!contents || contents.isDestroyed()) continue;
    contents.send(PlatformChannels.HostSweepDue, payload);
  }
}

export function registerHostSweepIpc(options: RegisterHostSweepIpcOptions = {}) {
  const scheduler = createHostSweepScheduler({
    filePath: options.filePath ?? join(app.getPath("userData"), SWEEP_FILE_NAME),
    ...(options.intervalMs ? { intervalMs: options.intervalMs } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    onDue: (payload) => {
      // Main-owned recovery runs before the renderer reacts, so a session whose
      // lost execution terminal is recovered can receive the due tick's work.
      try {
        options.onDue?.();
      } catch (error) {
        options.logger?.warn?.("[zaicode] host sweep due work failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      broadcastDue(payload);
    },
  });
  scheduler.start();
  ipcMain.handle(PlatformChannels.GetHostSweepState, () => scheduler.state());
  app.once("before-quit", () => scheduler.stop());
  return scheduler;
}
