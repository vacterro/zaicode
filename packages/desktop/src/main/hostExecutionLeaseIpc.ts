/**
 * Desktop main IPC for the Host-owned execution lease (SRC-358/T-510).
 *
 * The renderer never decides admission: it asks, and this module answers from
 * the single main-process store. The renderer identity of the caller is the
 * owner/fencing identity, so a lease id alone is not enough to mutate someone
 * else's lease.
 */

import { BrowserWindow, app, ipcMain } from "electron";
import { join } from "node:path";
import {
  PlatformChannels,
  formatZodError,
  type ZaicodeHostExecutionLease,
  type ZaicodeHostExecutionLeaseResult,
  zaicodeHostExecutionLeaseAdmitRequestSchema,
  zaicodeHostExecutionLeaseMutationRequestSchema,
} from "@zcode/shared";
import {
  createHostExecutionLeaseStore,
  type HostExecutionLeaseLogger,
  type HostExecutionLeaseStore,
} from "./hostExecutionLeaseStore.js";

const LEASE_FILE_NAME = "zaicode-host-execution-leases.json";

export interface RegisterHostExecutionLeaseIpcOptions {
  filePath?: string;
  logger?: HostExecutionLeaseLogger;
  /**
   * SRC-373/T-521: a newly admitted lease is the moment main knows an
   * autonomous run is about to start. The executor Host is asked to report that
   * run's start and terminal, which is what binds and settles this lease.
   */
  onAdmitted?: (
    lease: { leaseId: string; projectKey: string; sessionId: string },
    windowId: number,
  ) => void;
}

function broadcastLease(result: ZaicodeHostExecutionLeaseResult): void {
  if (result.lease) broadcastHostExecutionLease(result.lease);
}

/**
 * Tells every window what became of a lease. A window keeps its own copy to know whether a project
 * is busy; one that never hears the end holds the project until the copy expires by itself.
 */
export function broadcastHostExecutionLease(lease: ZaicodeHostExecutionLease): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    // A window can outlive its renderer (reload, crash, close): sending on a
    // destroyed webContents throws "Object has been destroyed" out of the IPC
    // handler and becomes an uncaught main-process exception.
    const contents = window.webContents;
    if (!contents || contents.isDestroyed()) continue;
    contents.send(PlatformChannels.HostExecutionLeaseChanged, lease);
  }
}

export function registerHostExecutionLeaseIpc(
  options: RegisterHostExecutionLeaseIpcOptions = {},
): HostExecutionLeaseStore {
  const store = createHostExecutionLeaseStore({
    filePath: options.filePath ?? join(app.getPath("userData"), LEASE_FILE_NAME),
    ...(options.logger ? { logger: options.logger } : {}),
  });

  ipcMain.handle(PlatformChannels.AcquireHostExecutionLease, (event, payload: unknown) => {
    const parsed = zaicodeHostExecutionLeaseAdmitRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    const result = store.admit(parsed.data, String(event.sender.id));
    broadcastLease(result);
    if (result.outcome === "ADMITTED" && result.lease) {
      const windowId = BrowserWindow.fromWebContents(event.sender)?.id;
      if (windowId !== undefined) {
        // Arm the executor's own observation before the caller can send the
        // command: the watch is queued to the Host ahead of the dispatch.
        options.onAdmitted?.(
          {
            leaseId: result.lease.leaseId,
            projectKey: result.lease.projectKey,
            sessionId: result.lease.sessionId,
          },
          windowId,
        );
      }
    }
    return result;
  });

  ipcMain.handle(PlatformChannels.MarkHostExecutionAccepted, (event, payload: unknown) => {
    const parsed = zaicodeHostExecutionLeaseMutationRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    const result = store.markAccepted(parsed.data.leaseId, String(event.sender.id));
    broadcastLease(result);
    return result;
  });

  ipcMain.handle(PlatformChannels.ReleaseHostExecutionLease, (event, payload: unknown) => {
    const parsed = zaicodeHostExecutionLeaseMutationRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    const result = store.release(parsed.data.leaseId, String(event.sender.id));
    broadcastLease(result);
    return result;
  });

  // SRC-372/T-520 P0-B: the executor reports that the run really started, and
  // later reports its terminal result. Both are owner-fenced, so a stale or
  // unrelated renderer cannot promote or close another window's execution.
  // SRC-373/T-521: a producer that knows the executor's run id binds it here, so
  // a later terminal can settle exactly this lease. Without the binding the
  // lease is never settled by an execution event.
  ipcMain.handle(PlatformChannels.MarkHostExecutionRunning, (event, payload: unknown) => {
    const parsed = zaicodeHostExecutionLeaseMutationRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    const leaseId = parsed.data.leaseId;
    const ownerId = String(event.sender.id);
    const existing = store.get(leaseId);
    if (existing && existing.ownerId !== ownerId) {
      const refused: ZaicodeHostExecutionLeaseResult = {
        outcome: "REFUSED_STALE_OWNER",
        lease: existing,
      };
      broadcastLease(refused);
      return refused;
    }
    const accepted = store.markAccepted(leaseId, ownerId);
    const running = accepted.lease
      ? store.markExecuting(
          leaseId,
          parsed.data.executionId && parsed.data.fencingToken
            ? {
                executionId: parsed.data.executionId,
                fencingToken: parsed.data.fencingToken,
                ownerId,
              }
            : undefined,
        )
      : accepted;
    broadcastLease(running);
    return running;
  });

  ipcMain.handle(PlatformChannels.SettleHostExecutionLease, (event, payload: unknown) => {
    const parsed = zaicodeHostExecutionLeaseMutationRequestSchema.safeParse(payload);
    if (!parsed.success) throw new Error(formatZodError(parsed.error));
    const result = store.settleByOwner(parsed.data.leaseId, String(event.sender.id));
    broadcastLease(result);
    return result;
  });

  // A destroyed renderer cannot still be executing: its claims are reconciled
  // instead of blocking the episode until the TTL expires.
  app.on("web-contents-created", (_event, contents) => {
    const ownerId = String(contents.id);
    contents.once("destroyed", () => {
      const reconciled = store.reconcileOwner(ownerId, "renderer destroyed");
      for (const lease of reconciled) broadcastLease({ outcome: "SETTLED", lease });
    });
  });

  return store;
}
