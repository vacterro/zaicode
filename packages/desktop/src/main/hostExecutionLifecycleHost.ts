/**
 * Desktop main host for the execution lifecycle (SRC-373 / T-521).
 *
 * One lifecycle instance per Host process generation. It is created lazily so
 * the task realtime bus can observe into it before the IPC platform finishes
 * registering, and the lease store / retry scheduler attach themselves as
 * consumers once they exist: a terminal execution settles exactly the lease
 * that was bound to that attempt, and the retry episodes of that lease's own
 * project and session, while an uncertain one settles nothing.
 */

import { randomUUID } from "node:crypto";
import { BrowserWindow } from "electron";
import {
  PlatformChannels,
  isZaicodeHostExecutionLive,
  type ZaicodeHostExecutionLease,
  type ZaicodeHostExecutionRecord,
} from "@zcode/shared";
import {
  createHostExecutionLifecycle,
  type HostExecutionLifecycle,
} from "./hostExecutionLifecycle.js";
import type { HostExecutionLeaseStore } from "./hostExecutionLeaseStore.js";
import type { HostRetryScheduler } from "./hostRetryScheduler.js";

export interface HostExecutionLifecycleConsumers {
  leases?: HostExecutionLeaseStore;
  retries?: HostRetryScheduler;
  /** A lease the Host itself moved on: bound to a run, or settled by the run's end. */
  onLeaseChanged?: (lease: ZaicodeHostExecutionLease) => void;
  logger?: { warn: (message: string, meta?: unknown) => void; info?: (message: string) => void };
}

let instance: HostExecutionLifecycle | null = null;
const consumers: HostExecutionLifecycleConsumers = {};

function broadcast(record: ZaicodeHostExecutionRecord): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    const contents = window.webContents;
    if (!contents || contents.isDestroyed()) continue;
    contents.send(PlatformChannels.HostExecutionLifecycleChanged, record);
  }
}

/** The one lifecycle recorder for this main-process generation. */
export function hostExecutionLifecycle(): HostExecutionLifecycle {
  if (instance) return instance;
  instance = createHostExecutionLifecycle({
    processEpoch: randomUUID(),
    ...(consumers.logger ? { logger: consumers.logger } : {}),
    onStarted: (record) => {
      // The executor's run lease is the Host's proof that the session is really
      // executing. Adopt the autonomous dispatch's admitted lease here: the
      // renderer admitted it but never learns the run id, and without this
      // binding its terminal could settle nothing (SRC-373/T-521).
      const bound = consumers.leases?.bindSessionExecution({
        sessionId: record.sessionId,
        executionId: record.executionId,
        ownerId: record.ownerId,
        fencingToken: record.fencingToken,
      });
      if (bound?.outcome === "ADMITTED" && bound.lease) {
        consumers.logger?.info?.(
          `[zaicode] execution ${record.executionId} bound lease ${bound.lease.leaseId}`,
        );
        consumers.onLeaseChanged?.(bound.lease);
        return;
      }
      // NO_MATCHING_EXECUTION is the normal case for operator turns: no
      // autonomous lease was admitted for them, so there is nothing to adopt.
      if (bound && bound.outcome !== "NO_MATCHING_EXECUTION" && bound.outcome !== "IDEMPOTENT") {
        consumers.logger?.warn?.("[zaicode] execution start did not bind the session lease", {
          executionId: record.executionId,
          sessionId: record.sessionId,
          outcome: bound.outcome,
        });
      }
    },
    onTerminal: (record) => {
      // A terminal attempt releases the session's Host-owned execution authority
      // and any retry episode that was waiting for it. Both are settled by exact
      // identity: the lease must have been bound to this execution when the Host
      // reported it running, and the retry scope is the settled lease's own
      // project, never a same-session episode of another project.
      const settled = consumers.leases?.settleExecution({
        sessionId: record.sessionId,
        executionId: record.executionId,
        ownerId: record.ownerId,
        fencingToken: record.fencingToken,
      });
      if (settled?.outcome === "SETTLED" && settled.lease) {
        consumers.onLeaseChanged?.(settled.lease);
        consumers.retries?.settleSession(
          settled.lease.sessionId,
          `execution ${record.state}: ${record.reason ?? "terminal"}`,
          settled.lease.projectKey,
          // The terminal's own instant and owner fence the settlement (SRC-385):
          // a late terminal cannot close retry work reported after it ended, and
          // one owner's execution cannot close another owner's live dispatch.
          {
            terminalAt: record.settledAt ?? record.updatedAt,
            ownerId: settled.lease.ownerId,
          },
        );
      } else if (settled && settled.outcome !== "ALREADY_SETTLED") {
        // Nothing was proven, so nothing is settled. An unrunnable lease state
        // or an unbound execution is a Host defect, reported instead of
        // broadening the settlement to whatever else matched the session.
        consumers.logger?.warn?.("[zaicode] execution terminal settled no lease", {
          executionId: record.executionId,
          sessionId: record.sessionId,
          outcome: settled.outcome,
        });
      }
      broadcast(record);
    },
    onUnknown: (record) => {
      // Never settle on uncertainty: the lease and the retry stay owned until an
      // explicit reconciliation decides what the attempt actually did.
      consumers.logger?.warn?.("[zaicode] execution outcome uncertain; authority retained", {
        executionId: record.executionId,
        sessionId: record.sessionId,
      });
      broadcast(record);
    },
  });
  return instance;
}

export function registerHostExecutionLifecycleConsumers(
  next: HostExecutionLifecycleConsumers,
): void {
  Object.assign(consumers, next);
}

/**
 * Recover lost execution terminals (T-708).
 *
 * An executor can report live execution and then die without ever delivering a
 * terminal event (crash, killed child, Host restart). The lease store rightly
 * refuses to let expiry override a live `executing` lease, but nothing else
 * settles one, so the session's Host-owned execution authority stays taken: the
 * next send is refused and the queue never drains.
 *
 * The sweep calls this. It settles only an executing lease that is past its
 * expiry AND whose bound execution the lifecycle registry no longer reports
 * live; a live run is untouched. An in-memory uncertain record is reconciled to
 * `failed` so the renderer settles too, and the retry episode of the recovered
 * lease's own project is closed exactly as a real terminal would close it.
 */
export function recoverLostHostExecutions(): number {
  const leases = consumers.leases;
  if (!leases) return 0;
  const { recovered, refused } = leases.recoverLostExecutions({
    isExecutionLive: (executionId) => {
      const record = instance?.get(executionId);
      return Boolean(record && isZaicodeHostExecutionLive(record));
    },
  });
  if (refused) {
    consumers.logger?.warn?.("[zaicode] lost-terminal lease recovery could not persist");
    return 0;
  }
  for (const lease of recovered) {
    consumers.onLeaseChanged?.(lease);
    if (lease.executionId) {
      const record = instance?.get(lease.executionId);
      if (record && !isZaicodeHostExecutionLive(record) && record.state === "unknown_requires_reconcile") {
        // The lease is settled; the registry copy must not stay uncertain, or
        // the renderer keeps showing an execution that can never settle.
        instance?.reconcile(lease.executionId, "failed", "execution terminal lost; lease recovered by Host sweep");
      }
    }
    consumers.retries?.settleSession(
      lease.sessionId,
      "execution terminal lost; lease recovered by Host sweep",
      lease.projectKey,
      {
        terminalAt: lease.settledAt ?? Date.now(),
        ownerId: lease.ownerId,
      },
    );
  }
  return recovered.length;
}
