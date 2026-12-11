/**
 * T-617 / T-619 Electron bootstrap: open the read-only Director Live Console by
 * attaching to the CURRENT main window's existing Local Host. Never spawns a
 * Host, session, campaign or model job. Reattaches cleanly when Host restarts.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { MessageChannelMain, type BrowserWindow, type UtilityProcess } from "electron";
import {
  HostMessageTypes,
  InternalChannels,
} from "@zcode/shared";
import { getDatabaseStartupPortPayload, getDatabaseStartupState } from "./databaseStartupRelay.js";
import { createDirectorWindowController } from "./zaicodeDirectorWindow.js";
import { loadWindow } from "./desktopHostProcess.js";

interface DirectorHostBootstrapOptions {
  isPackaged: boolean;
  env: Readonly<Record<string, string | undefined>>;
  getMainWindows(): readonly BrowserWindow[];
  windowHostProcessMap: ReadonlyMap<number, UtilityProcess>;
  createWindow(target: {
    width: number;
    height: number;
    minWidth: number;
    minHeight: number;
    title: string;
    backgroundColor: string;
    webPreferences: { preload: string; contextIsolation: boolean; nodeIntegration: boolean };
  }): BrowserWindow;
  logger?: { info(message: string): void; warn?(message: string): void };
}

/** Choose the existing Local Host that owns the focused main workspace. */
export function findExistingDirectorHost(
  options: Pick<DirectorHostBootstrapOptions, "getMainWindows" | "windowHostProcessMap">,
): {
  host: UtilityProcess;
  startupId: string;
  state: ReturnType<typeof getDatabaseStartupState>;
  hostId: string;
  hostPid: number | null;
  mainWindowId: number;
  workspaceLabel: string | null;
} | null {
  const windows = options.getMainWindows();
  const ordered = [...windows].sort((left, right) => Number(right.isFocused()) - Number(left.isFocused()));
  for (const candidate of ordered) {
    if (candidate.isDestroyed()) continue;
    const host = options.windowHostProcessMap.get(candidate.webContents.id);
    if (!host) continue;
    const startupId = getDatabaseStartupPortPayload(host)?.databaseStartupId;
    if (!startupId) continue;
    const hostPid = typeof host.pid === "number" && host.pid > 0 ? host.pid : null;
    const title = typeof candidate.getTitle === "function" ? candidate.getTitle().trim() : "";
    return {
      host,
      startupId,
      state: getDatabaseStartupState(host),
      hostId: `host-${hostPid ?? candidate.webContents.id}-${startupId.slice(0, 8)}`,
      hostPid,
      mainWindowId: candidate.id,
      workspaceLabel: title || null,
    };
  }
  return null;
}

export function createDirectorWindowBootstrap(options: DirectorHostBootstrapOptions) {
  const controller = createDirectorWindowController(
    {
      create: (target) => {
        const win = options.createWindow({
          width: target.width,
          height: target.height,
          minWidth: target.minWidth,
          minHeight: target.minHeight,
          title: target.title,
          backgroundColor: target.backgroundColor,
          webPreferences: {
            preload: target.preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        return Object.assign(win, { onDomReady: (listener: () => void) => win.webContents.on("dom-ready", listener) });
      },
      load: (handle) => {
        // The console uses the ordinary renderer with its own windowKind; it
        // gets the SAME running Host through an attached MessagePort.
        void loadWindow(handle as BrowserWindow, "index", {
          restoreSession: false,
          supportsSettings: false,
          windowKind: "director-live-console",
          locale: options.env["ZAICODE_LOCALE"],
        });
      },
      attachHost: () => {
        const existing = findExistingDirectorHost(options);
        return existing
          ? {
              hostId: existing.hostId,
              hostPid: existing.hostPid,
              mainWindowId: existing.mainWindowId,
              workspaceLabel: existing.workspaceLabel,
              databaseStartupId: existing.startupId,
              state: existing.state,
              attach: ({ port1, port2 }) => {
                existing.host.postMessage(
                  {
                    type: HostMessageTypes.AttachServicePort,
                    requestId: randomUUID(),
                    attachmentId: randomUUID(),
                    clientMode: "desktop-continuous",
                    scope: { kind: "local" },
                  },
                  [port2 as never],
                );
                // port1 is transferred to the renderer by sendServicePort below.
                void port1;
              },
              onExit: (listener) => {
                const handler = () => listener();
                existing.host.once("exit", handler);
                return () => {
                  existing.host.removeListener?.("exit", handler);
                };
              },
            }
          : null;
      },
      sendStartupState: (handle, state) => {
        (handle as BrowserWindow).webContents.postMessage(InternalChannels.DatabaseStartupState, { state });
      },
      sendServicePort: (handle, startupId, port1) => {
        (handle as BrowserWindow).webContents.postMessage(
          InternalChannels.ServicePort,
          { databaseStartupId: startupId },
          [port1 as never],
        );
      },
      sendHostStatus: (handle, payload) => {
        (handle as BrowserWindow).webContents.postMessage(InternalChannels.DirectorHostStatus, payload);
      },
      sendSelection: (handle, selection) => {
        (handle as BrowserWindow).webContents.postMessage(InternalChannels.DirectorSelection, selection);
      },
      createChannel: () => {
        const channel = new MessageChannelMain();
        return { port1: channel.port1, port2: channel.port2 };
      },
      logger: options.logger,
    },
    { preloadPath: join(import.meta.dirname, "../preload/index.cjs") },
  );
  return {
    open: controller.open,
    current: controller.current,
    notifyHostReady: controller.notifyHostReady,
    notifyHostExited: controller.notifyHostExited,
    switchToFocusedHost: controller.switchToFocusedHost,
    getHostStatus: controller.getHostStatus,
  };
}
