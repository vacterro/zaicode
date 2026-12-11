import { ipcMain } from "electron";
import { PlatformChannels, type ZaicodeSharedLimitsRead } from "@zcode/shared";
import { readZaicodeSharedLimits } from "./zaicodeSharedLimits.js";

/**
 * T-371: answers the renderer's read-only quota request. A missing or broken
 * producer document is a typed answer, never an exception and never a reason
 * the window fails to start.
 */
export function registerZaicodeSharedLimitsIpc(options: { log?: (message: string) => void } = {}): void {
  const log = options.log ?? (() => undefined);
  ipcMain.handle(PlatformChannels.GetZaicodeSharedLimits, (): ZaicodeSharedLimitsRead => {
    try {
      return readZaicodeSharedLimits();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log(`shared limits unreadable: ${detail}`);
      return { state: "invalid", detail };
    }
  });
}
