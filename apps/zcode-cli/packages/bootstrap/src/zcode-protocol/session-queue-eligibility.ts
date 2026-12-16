// T-649 §6/§10 + T-653: the Host's queue-eligibility probes, extracted from
// v4-bridge so the bridge stays inside its frozen inherited line ceiling.
// They are thin readers over the durable store, not a second policy:
//  - workspace-scoped to THIS agent's workspace so sibling workspace agents
//    sharing one SQLite DB never fan out and resume foreign sessions in parallel;
//  - the ordinary-delivery lister excludes paused sessions (paused facts win);
//  - the eligibility probe fails closed on unreadable archive/workspace state;
//  - the policy resolver names the effective Auto Retry source.
import type {
  ProjectId,
  SessionId,
  SessionInputRecord,
  StoredSessionQueuePauseFact,
  WorkspaceId,
} from "@zcode/contracts";
import { ZCODE_WORKSPACE_IDENTITY_ENV } from "@zcode/shared";
import type { ZaicodeQueueRecoveryPolicy } from "@zcode/shared/zaicode-queue-failure";
import { projectIdFromDirectory } from "../app/paths.js";
import type {
  HostQueueRecoveryListInput,
  HostQueueRecoverySession,
} from "../zcode-protocol-v4/host-queue-recovery.js";
import { resolveQueueRecoveryPolicyForSession } from "./auto-retry-policy.js";
import type { ZCodeProtocolAgentServerContext } from "./server-types.js";

type Context = Pick<ZCodeProtocolAgentServerContext, "deps" | "logger" | "appRuntimePreferences">;

const MAX_DELETED_SESSION_FENCE = 4_096;
const deletedSessionIds = new Set<string>();

/**
 * T-658: explicit durable deletion fences stale restoration, queue promotion
 * and late callbacks for that session identity inside the live Host process.
 */
export function markSessionDeleted(sessionId: string): void {
  const normalized = sessionId.trim();
  if (!normalized) return;
  deletedSessionIds.add(normalized);
  if (deletedSessionIds.size > MAX_DELETED_SESSION_FENCE) {
    const oldest = deletedSessionIds.values().next().value;
    if (oldest) deletedSessionIds.delete(oldest);
  }
}

export function isSessionMarkedDeleted(sessionId: string): boolean {
  return deletedSessionIds.has(sessionId.trim());
}

export function resetDeletedSessionFenceForTest(): void {
  deletedSessionIds.clear();
}

export interface HostRecoveryWorkspaceScope {
  projectID: ProjectId;
  workspaceID: WorkspaceId | null;
}

/**
 * Each zcode-agent process owns one workspace (`deps.cwd` + optional
 * `ZCODE_WORKSPACE_IDENTITY`). When `cwd` is absent (bare unit tests), no scope
 * filter is forced; in live multi-workspace processes, only sessions owned by
 * this workspace are eligible for unattended recovery.
 */
export function resolveHostRecoveryWorkspaceScope(
  context: Pick<Context, "deps">,
): HostRecoveryWorkspaceScope | undefined {
  const cwd = context.deps.cwd?.trim();
  if (!cwd) return undefined;
  const env = context.deps.env ?? process.env;
  const rawIdentity = env[ZCODE_WORKSPACE_IDENTITY_ENV]?.trim();
  return {
    projectID: projectIdFromDirectory(cwd),
    workspaceID: rawIdentity ? (rawIdentity as WorkspaceId) : null,
  };
}

function matchesWorkspaceScope(
  scope: HostRecoveryWorkspaceScope | undefined,
  candidate: { projectID?: ProjectId | string | null; workspaceID?: WorkspaceId | string | null },
): boolean {
  if (!scope) return true;
  if (candidate.projectID && String(candidate.projectID) !== String(scope.projectID)) {
    return false;
  }
  if (candidate.workspaceID !== undefined) {
    const normalized = candidate.workspaceID ? String(candidate.workspaceID).trim() : "";
    if (scope.workspaceID === null) {
      if (normalized) return false;
    } else if (normalized !== String(scope.workspaceID)) {
      return false;
    }
  }
  return true;
}

export function createHostPausedSessionLister(
  context: Context,
): (input?: HostQueueRecoveryListInput) => Promise<HostQueueRecoverySession[]> {
  return async (input) => {
    const store = context.deps.sessionStore;
    if (!store) return [];
    const scope = resolveHostRecoveryWorkspaceScope(context);
    const mapFact = (fact: StoredSessionQueuePauseFact): HostQueueRecoverySession => ({
      sessionId: String(fact.sessionID),
      ...(fact.projectID ? { projectId: String(fact.projectID) } : {}),
      autoDrain: fact.autoDrain,
      itemCount: fact.itemCount,
      ...(fact.headItemId ? { headItemId: fact.headItemId } : {}),
      ...(fact.pauseReason ? { pauseReason: fact.pauseReason } : {}),
      ...(fact.pauseOrigin ? { pauseOrigin: fact.pauseOrigin } : {}),
      ...(fact.pauseReasonCode ? { pauseReasonCode: fact.pauseReasonCode } : {}),
      ...(fact.pausedAt !== undefined ? { pausedAt: fact.pausedAt } : {}),
    });
    if (store.listAllSessionQueuePauses) {
      const facts = await store.listAllSessionQueuePauses(scope);
      return facts
        .filter((fact) => !isSessionMarkedDeleted(String(fact.sessionID)) && matchesWorkspaceScope(scope, fact))
        .map(mapFact);
    }
    if (!store.listSessionQueuePauses) return [];
    const stored = await store.listSessions({
      ...(scope ? { projectID: scope.projectID, workspaceID: scope.workspaceID } : {}),
      includeArchived: false,
      limit: Math.max(200, input?.limit ?? 200),
    });
    if (stored.length === 0) return [];
    const facts = await store.listSessionQueuePauses({
      sessionIDs: stored.map((session) => session.id),
    });
    return facts
      .filter((fact) => !isSessionMarkedDeleted(String(fact.sessionID)) && matchesWorkspaceScope(scope, fact))
      .map(mapFact);
  };
}

/**
 * T-649: normal (autoDrain=true) delivery. A visible queue in an idle session
 * with no durable pause fact was the live report: the renderer showed it, the
 * turn-completion callback never promoted it. Every admitted ledger row is a
 * delivery candidate; a real pause fact excludes it and the paused entrypoint
 * owns it instead. §5/§6: the store query already excludes archived sessions;
 * the batch re-read here is a race fence, not a second policy.
 */
export function createHostQueuedSessionLister(
  context: Context,
): () => Promise<HostQueueRecoverySession[]> {
  return async () => {
    const store = context.deps.sessionStore;
    if (!store?.listAdmittedSessionInputSessions) return [];
    const scope = resolveHostRecoveryWorkspaceScope(context);
    const rawRows = await store.listAdmittedSessionInputSessions(scope);
    const rows = rawRows.filter(
      (row) => !isSessionMarkedDeleted(String(row.sessionID)) && matchesWorkspaceScope(scope, row),
    );
    if (rows.length === 0) return [];
    if (!store.listSessionQueuePauses) return [];
    let paused: Set<string>;
    try {
      const facts = await store.listSessionQueuePauses({
        sessionIDs: rows.map((row) => row.sessionID),
      });
      paused = new Set(facts.map((fact) => String(fact.sessionID)));
    } catch (error) {
      // Fail closed: without the pause facts we cannot tell a normal queue
      // from an operator-paused one, so this pass delivers nothing new.
      context.logger?.warn("v4 host queue recovery pause facts unavailable", {
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.v4.host_queue_recovery_pause_facts_failed",
        module: "bootstrap.zcode_protocol",
      });
      return [];
    }
    const candidates = rows.filter((row) => !paused.has(String(row.sessionID)));
    if (candidates.length === 0) return [];
    const reportedLanes = new Set<string>();
    return candidates.map((row) => {
      const sessionId = String(row.sessionID);
      const lanes = [
        row.guideItemCount ? `${row.guideItemCount} guide` : null,
        row.startNowItemCount ? `${row.startNowItemCount} startNow` : null,
      ].filter((lane): lane is string => lane !== null);
      if (lanes.length > 0 && !reportedLanes.has(sessionId)) {
        reportedLanes.add(sessionId);
        context.logger?.info("v4 host queue recovery will replay admitted lanes as queue", {
          event: "zcode_protocol.v4.host_queue_recovery_lane_replay",
          module: "bootstrap.zcode_protocol",
          sessionId,
          lanes,
          recoveredAs: "queue",
        });
      }
      return {
        sessionId,
        ...(row.projectID ? { projectId: String(row.projectID) } : {}),
        autoDrain: true,
        itemCount: row.itemCount,
        ...(row.headItemId ? { headItemId: row.headItemId } : {}),
      };
    });
  };
}

/** §6: durable eligibility at the admission boundary, not only at discovery. */
export function createHostQueueEligibilityProbe(
  context: Context,
): (sessionId: string) => Promise<boolean> {
  return async (sessionId) => {
    if (isSessionMarkedDeleted(sessionId)) return false;
    const store = context.deps.sessionStore;
    if (!store?.getSession) return true;
    const scope = resolveHostRecoveryWorkspaceScope(context);
    try {
      const stored = await store.getSession(sessionId as SessionId);
      if (!stored) return false;
      if (stored.time?.archived) return false;
      return matchesWorkspaceScope(scope, {
        projectID: stored.projectID,
        workspaceID: stored.workspaceID ?? null,
      });
    } catch (error) {
      context.logger?.warn("v4 host queue recovery eligibility read failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.v4.host_queue_recovery_eligibility_failed",
        module: "bootstrap.zcode_protocol",
        sessionId,
      });
      return false;
    }
  };
}

/**
 * §6 / T-658: the drain boundary re-reads the durable deletion/archive state.
 * Deleting or archiving while a recovery is in flight must not admit a new turn.
 * A missing session in SQLite is fenced (returns true) unless the caller marks
 * it as an unpersisted deferred draft (`allowMissing: true`).
 */
export async function sessionArchivedAtDrainBoundary(
  context: Context,
  sessionId: string,
  options?: { allowMissing?: boolean; failClosedOnError?: boolean },
): Promise<boolean> {
  if (isSessionMarkedDeleted(sessionId)) return true;
  const store = context.deps.sessionStore;
  if (!store?.getSession) return false;
  try {
    const stored = await store.getSession(sessionId as SessionId);
    if (!stored) return options?.allowMissing !== true;
    return Boolean(stored.time?.archived);
  } catch (error) {
    context.logger?.warn("v4 auto-drain could not read the session archive state", {
      error: error instanceof Error ? error.message : String(error),
      event: "zcode_protocol.v4.auto_drain_archive_read_failed",
      module: "bootstrap.zcode_protocol",
      sessionId,
    });
    return options?.failClosedOnError === true;
  }
}

/**
 * T-653: the same effective Auto Retry projection the operator sees. Normal
 * autoDrain delivery is decided before any policy is consulted, so an OFF
 * preference can never stop a valid queue from draining.
 */
export function resolveHostRecoveryPolicy(
  context: Context,
  session: HostQueueRecoverySession,
): Partial<ZaicodeQueueRecoveryPolicy> {
  return resolveQueueRecoveryPolicyForSession(context, {
    projectID: session.projectId ?? null,
    sessionID: session.sessionId,
  });
}

type SeedGateway = {
  seedPersistedQueue(
    sessionId: string,
    inputs: readonly SessionInputRecord[],
  ): { seeded: number; unresolvedInputIds: string[] };
};

/**
 * §7: seed the cold projection from the durable ledger and NAME every row that
 * cannot be reconstructed. A skipped row stays in the ledger, so silence would
 * hide an unresolved condition; the warning is the exposure.
 */
export function seedColdQueueFromLedger(
  context: Context & { v4Gateway?: SeedGateway },
  sessionId: string,
  pending: readonly SessionInputRecord[],
): number {
  const seed = context.v4Gateway?.seedPersistedQueue(sessionId, pending) ?? {
    seeded: 0,
    unresolvedInputIds: [],
  };
  if (seed.unresolvedInputIds.length > 0) {
    context.logger?.warn("v4 auto-drain left unreconstructable admitted inputs", {
      event: "zcode_protocol.v4.auto_drain_seed_unresolved",
      module: "bootstrap.zcode_protocol",
      sessionId,
      inputIds: seed.unresolvedInputIds,
    });
  }
  if (seed.seeded > 0) {
    context.logger?.info("v4 auto-drain seeded the queue from the durable ledger", {
      event: "zcode_protocol.v4.auto_drain_ledger_seed",
      module: "bootstrap.zcode_protocol",
      sessionId,
      seeded: seed.seeded,
    });
  }
  return seed.seeded;
}

type SettleGateway = {
  dropSettledQueueItem(sessionId: string, queueItemId: string, promoted: boolean): void;
};

/**
 * T-850: a queue head left "reserved"/"promoting" (a promotion whose commit failed) holds every
 * later message, because the auto-drain promotes only a "queued" head. When the session is idle
 * and the durable ledger says the input is already settled (promoted, cancelled, discarded or
 * failed), the row is a leftover: drop it from the projection so the queue moves. An input the
 * ledger still holds as admitted is never touched here (it may still be in flight).
 */
export async function settleLedgerSettledQueueHead(
  context: Context & { v4Gateway?: SettleGateway },
  sessionId: string,
  queueItemId: string,
): Promise<boolean> {
  const store = context.deps.sessionStore;
  if (!store?.getSessionInputById || !context.v4Gateway) return false;
  let status: string;
  try {
    const row = await store.getSessionInputById(queueItemId);
    if (!row || String(row.sessionID) !== sessionId) return false;
    status = row.status;
  } catch {
    return false;
  }
  if (status === "admitted") return false;
  context.v4Gateway.dropSettledQueueItem(sessionId, queueItemId, status === "promoted");
  context.logger?.warn("v4 auto-drain dropped a queue head the ledger had already settled", {
    event: "zcode_protocol.v4.auto_drain_settled_head",
    module: "bootstrap.zcode_protocol",
    sessionId,
    queueItemId,
    disposition: status,
  });
  return true;
}
