import { ipcMain } from "electron";
import {
  PlatformChannels,
  type RegisterSaipenSourceRequest,
  type RegisterSaipenSourceResult,
} from "@zcode/shared";
import { captureSaipenSource } from "@zcode/services/node";

/**
 * T-640: the operator's "register this file with SAIPEN" attachment action.
 *
 * The renderer names a project and a local file; this handler runs the one
 * fixed SAIPEN ingress argv and returns the receipt identity. It never accepts
 * a command line from the renderer and never writes a receipt itself.
 */
export function registerDesktopSaipenSourceIpcHandler(logger: {
  warn: (...args: unknown[]) => void;
}) {
  ipcMain.handle(
    PlatformChannels.RegisterSaipenSource,
    async (_event, payload: RegisterSaipenSourceRequest): Promise<RegisterSaipenSourceResult> => {
      if (
        !payload ||
        typeof payload.workspacePath !== "string" ||
        typeof payload.filePath !== "string"
      ) {
        return { ok: false, code: "INVALID_PAYLOAD" };
      }
      const result = await captureSaipenSource({
        workspacePath: payload.workspacePath,
        filePath: payload.filePath,
      });
      if (!result.ok) {
        logger.warn("saipen source ingress refused", {
          code: result.code ?? "UNKNOWN",
          detail: result.detail ?? "",
        });
      }
      return result;
    },
  );
}
