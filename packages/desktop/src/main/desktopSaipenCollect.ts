import { ipcMain } from "electron";
import {
  PlatformChannels,
  type CollectSaipenProducerRequest,
  type CollectSaipenProducerResult,
} from "@zcode/shared";
import { collectSaipenProducer } from "@zcode/services/node";

/**
 * T-635: the renderer's Collect action gets the launcher's own terminal
 * classification (INTEGRATED / ALREADY_CONSUMED / STALE / …) instead of only a
 * Host ACK, so the same unchanged package generation is never re-sent forever.
 *
 * The renderer names a project and a producer; the Host runs the one admitted
 * grammar and returns the answer unchanged.
 */
export function registerDesktopSaipenCollectIpcHandler(logger: {
  warn: (...args: unknown[]) => void;
}) {
  ipcMain.handle(
    PlatformChannels.CollectSaipenProducer,
    async (_event, payload: CollectSaipenProducerRequest): Promise<CollectSaipenProducerResult> => {
      if (
        !payload ||
        typeof payload.workspacePath !== "string" ||
        typeof payload.producer !== "string"
      ) {
        return { ok: false, outcome: "UNKNOWN_OUTCOME", code: "INVALID_PAYLOAD" };
      }
      const result = await collectSaipenProducer({
        workspacePath: payload.workspacePath,
        producer: payload.producer,
      });
      if (!result.ok) {
        logger.warn("saipen collect did not integrate", {
          producer: payload.producer,
          outcome: result.outcome,
          code: result.code ?? "UNKNOWN",
        });
      }
      return result;
    },
  );
}
