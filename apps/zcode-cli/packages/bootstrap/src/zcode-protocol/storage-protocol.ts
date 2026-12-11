import type { SqliteSessionStore } from "@zcode/adapters/storage";
import {
  zcodeProtocolMethods,
  zcodeStorageCleanNowRequestSchema,
  zcodeStorageCleanupResultSchema,
  zcodeStorageConfigUpdateSchema,
  zcodeStorageOptimizeRequestSchema,
  zcodeStorageOptimizeResultSchema,
  zcodeStorageRetentionConfigSchema,
  zcodeStoragePinStateSchema, zcodeStoragePinTargetSchema, zcodeStoragePinUpdateSchema,
  type ZCodeProtocolRequest,
} from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { StorageCoordinator } from "../storage/storage-coordinator.js";
import {
  parseParams,
  ProtocolRequestError,
  type ZCodeProtocolAgentServerContext,
} from "./server-types.js";

export function createStorageCoordinator(context: ZCodeProtocolAgentServerContext) {
  const store = context.deps.sessionStore;
  if (!store || typeof store.runCleanupPass !== "function") return undefined;
  const logger = context.logger;
  const coordinator = new StorageCoordinator({
    store: store as SqliteSessionStore,
    getActiveSessionIds: () => [...context.sessions.keys()],
    logger: logger
      ? {
          info: (message, data) => logger.info(message, data),
          warn: (message, data) => logger.warn(message, data),
          error: (message, data) => logger.error(message, undefined, data),
        }
      : undefined,
  });
  coordinator.start();
  return coordinator;
}

export async function dispatchStorageRequest(
  context: ZCodeProtocolAgentServerContext,
  coordinator: StorageCoordinator | undefined,
  request: ZCodeProtocolRequest,
) {
  const store = context.deps.sessionStore;
  if (request.method === zcodeProtocolMethods.storageGetSessionPin) {
    if (!store?.getSessionPin) throw new ProtocolRequestError(-32603, "Session pin storage not supported");
    return zcodeStoragePinStateSchema.parse(await store.getSessionPin(
      parseParams(zcodeStoragePinTargetSchema, request.params),
    ));
  }
  if (request.method === zcodeProtocolMethods.storageSetSessionPin) {
    if (!store?.setSessionPin) throw new ProtocolRequestError(-32603, "Session pin storage not supported");
    return zcodeStoragePinStateSchema.parse(await store.setSessionPin(
      parseParams(zcodeStoragePinUpdateSchema, request.params),
    ));
  }
  if (request.method === zcodeProtocolMethods.storageUpdateConfig) {
    if (!context.deps.sessionStore?.setStorageRetentionConfig) {
      throw new ProtocolRequestError(-32603, "Storage configuration not supported");
    }
    return zcodeStorageRetentionConfigSchema.parse(
      await context.deps.sessionStore.setStorageRetentionConfig(
        parseParams(zcodeStorageConfigUpdateSchema, request.params),
      ),
    );
  }
  if (!coordinator) throw new ProtocolRequestError(-32603, "Storage coordinator not available");
  switch (request.method) {
    case zcodeProtocolMethods.storageStatus:
      return await coordinator.getStats();
    case zcodeProtocolMethods.storageCleanNow: {
      const params = parseParams(
        zcodeStorageCleanNowRequestSchema,
        request.params && typeof request.params === "object" ? request.params : {},
      );
      return zcodeStorageCleanupResultSchema.parse(
        await coordinator.triggerScan({ forceAllEligible: true, purgeAllIdle: params.purgeAllIdle === true }),
      );
    }
    case zcodeProtocolMethods.storageOptimize: {
      const params = parseParams(
        zcodeStorageOptimizeRequestSchema,
        request.params && typeof request.params === "object" ? request.params : {},
      );
      return zcodeStorageOptimizeResultSchema.parse(
        await coordinator.optimize({ force: params.force === true }),
      );
    }
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}

export function protectStorageSessions(
  context: ZCodeProtocolAgentServerContext,
  request: ZCodeProtocolRequest,
  sessionIds: readonly string[],
): (() => void) | undefined {
  const deleting = request.method === V4_METHODS.command &&
    (request.params as { type?: unknown } | null)?.type === "deleteSession";
  if (sessionIds.length && !deleting) return context.deps.sessionStore?.protectSessions?.(sessionIds);
  return undefined;
}

export function releaseStorageProtection(
  context: ZCodeProtocolAgentServerContext,
  release: (() => void) | undefined,
): void {
  try { release?.(); }
  catch (error) {
    context.logger?.warn("Storage session protection release failed", {
      error: error instanceof Error ? error.message : String(error),
      event: "storage.protection.release_failed",
    });
  }
}
