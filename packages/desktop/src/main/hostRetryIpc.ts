/**
 * Desktop main IPC for the Host-owned retry scheduler (SRC-372/T-520 P0-D).
 *
 * The renderer reports what failed and why; the Host decides when the retry is
 * due, keeps that deadline durable, and tells any renderer when it is time. A
 * due episode is claimed through the Host so two windows cannot dispatch it.
 */

import { BrowserWindow, app, ipcMain, webContents } from "electron";
import { join } from "node:path";
import {
  PlatformChannels,
  formatZodError,
  zaicodeHostRetryClaimSchema,
  zaicodeHostRetryReportSchema,
  type ZaicodeHostRetryEpisode,
} from "@zcode/shared";
import {
  createHostRetryScheduler,
  HostRetrySchedulerError,
  type HostRetrySchedulerLogger,
} from "./hostRetryScheduler.js";

const RETRY_FILE_NAME = "zaicode-host-retry-episodes.json";

export interface RegisterHostRetryIpcOptions {
  filePath?: string;
  logger?: HostRetrySchedulerLogger;
}

function broadcastDue(episode: ZaicodeHostRetryEpisode): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    // A window whose renderer is gone cannot receive the due event; sending on
    // it throws out of the Host timer callback.
    const contents = window.webContents;
    if (!contents || contents.isDestroyed()) continue;
    contents.send(PlatformChannels.HostRetryDue, episode);
  }
}

function rethrowAsIpcError(error: unknown): never {
  if (error instanceof HostRetrySchedulerError) {
    // The code travels to the renderer so it can distinguish "not due yet"
    // from "state unavailable" instead of guessing.
    throw new Error(`${error.code}: ${error.message}`);
  }
  throw error;
}

export function registerHostRetryIpc(options: RegisterHostRetryIpcOptions = {}) {
  const scheduler = createHostRetryScheduler({
    filePath: options.filePath ?? join(app.getPath("userData"), RETRY_FILE_NAME),
    ...(options.logger ? { logger: options.logger } : {}),
    ownerAlive: (ownerId) => {
      const owner = webContents.fromId(Number(ownerId));
      return Boolean(owner && !owner.isDestroyed());
    },
    onDue: broadcastDue,
  });
  scheduler.start();

  ipcMain.handle(PlatformChannels.ReportHostRetryFailure, (_event, payload: unknown) => {
    const parsed = zaicodeHostRetryReportSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    try {
      return scheduler.reportFailure(parsed.data);
    } catch (error) {
      return rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(PlatformChannels.ClaimHostRetryEpisode, (event, payload: unknown) => {
    const parsed = zaicodeHostRetryClaimSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    try {
      return scheduler.claim(parsed.data.episodeId, String(event.sender.id));
    } catch (error) {
      return rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(PlatformChannels.SettleHostRetryEpisode, (event, payload: unknown) => {
    const parsed = zaicodeHostRetryClaimSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    try {
      return scheduler.settle(parsed.data.episodeId, String(event.sender.id));
    } catch (error) {
      return rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(PlatformChannels.CancelHostRetryEpisode, (_event, payload: unknown) => {
    const parsed = zaicodeHostRetryClaimSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    try {
      return scheduler.cancel(parsed.data.episodeId, "cancelled by renderer");
    } catch (error) {
      return rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(PlatformChannels.GetHostRetryEpisodes, () => scheduler.list());

  // SRC-383/T-542: a renderer that claimed a due episode and then died holds
  // that claim forever, which drops the episode out of the due set and loses
  // the retry. The destroyed webContents is the durable signal: its claims are
  // reconciled back into the schedulable set, so exactly one live renderer can
  // claim the episode next instead of nobody being able to.
  app.on("web-contents-created", (_event, contents) => {
    const ownerId = String(contents.id);
    contents.once("destroyed", () => {
      try {
        scheduler.reconcileOwner(ownerId, "renderer destroyed");
      } catch (error) {
        // A renderer teardown must not become an uncaught main-process
        // exception; the durable episode stays claimable by the next owner.
        options.logger?.warn("[zaicode] host retry owner reconciliation failed", {
          ownerId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });

  app.once("before-quit", () => scheduler.stop());

  return scheduler;
}
