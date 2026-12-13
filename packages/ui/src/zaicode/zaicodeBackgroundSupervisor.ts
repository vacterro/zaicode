/* eslint-disable max-lines -- T-505 single background supervisor coordinates all automatic dispatch categories and status projection. */
import { useEffect } from "react";
import { logger } from "@/logger.js";
import { useZaicodeHomeProjects } from "./home/ZaicodeHomeFleet.js";
import {
  useZaicodeSessionBriefs,
  ZAICODE_CONTINUE_PLAIN_TEXT,
  ZAICODE_CONTINUE_SAIPEN_TEXT,
  type ZaicodeSessionBrief,
  type ZaicodeContinueCommand,
  type ZaicodeProjectContinueHandle,
} from "./zaicodeContinue.js";
import { useZaicodeAutoGoal, zaicodeAutoGoalEnabled } from "./zaicodeAutoGoal.js";
import {
  useZaicodeRetryLedger,
  isZaicodeQuotaWall,
  clearZaicodeQuotaWall,
  zaicodeRetryLimit,
  type ZaicodePendingRetry,
} from "./zaicodeRetryPolicy.js";
import { useZaicodeLiveRuns } from "./zaicodeLiveRuns.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { type ZaicodeSubOutboxSnapshot } from "./useZaicodeSubOutbox.js";
import {
  resolveWorkspaceKey,
  resolveZaicodeAutoPolicy,
  getRouteHealth,
  permitHalfOpenProbe,
  relinquishHalfOpenProbe,
  recordRouteFailure,
  recordRouteSuccess,
  buildRouteKey,
  parseModelPickerValue,
  type RouteIdentity,
  type ZaicodeHostExecutionLease,
  type ZaicodeHostExecutionLeaseAdmitRequest,
  type ZaicodeHostExecutionLeaseMutationRequest,
  type ZaicodeHostExecutionLeaseResult,
  type ZaicodeHostExecutionLeaseState,
} from "@zcode/shared";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { zaicodeOutboxCollectGuard, type ZaicodeOutboxCollectGuard } from "./zaicodeSubOutbox.js";
import {
  claimZaicodeRecovery,
  releaseZaicodeRecovery,
  zaicodeRecoveryClaimed,
  currentZaicodeRetrySafety,
  zaicodeInvalidRequestFailure,
  type ZaicodeQueueRetryEpisode,
} from "./zaicodeRetrySafety.js";
import {
  decideZaicodeQueuePromotion,
  dispatchZaicodeReplayRecovery,
  planZaicodeReplayRecovery,
  isZaicodeReplayRecoverySend,
  zaicodeReplayRecoveryAllowsContinuation,
} from "./zaicodeReplayRecovery.js";
import { isZaicodeCutOffForRecovery } from "./zaicodeTurnRetryWatch.js";
import { zaicodeGoalContinuationLimitFor } from "./zaicodeQualityPolicy.js";
import { pickZaicodeBackgroundQueueRetrySessions } from "./zaicodeQueueRetryWatch.js";
import {
  zaicodeGoalContinuationAllowed,
  zaicodeGoalRestoredOpportunity,
  claimZaicodeGoalContinuation,
  zaicodeGoalSawRunning,
  spendZaicodeGoalSawRunning,
  zaicodeGoalHandbackStands,
  zaicodeGoalHandbackKind,
  zaicodeGoalHandbackRevision,
  noteZaicodeGoalHandback,
  failZaicodeGoalContinuation,
  zaicodeGoalIntentId,
} from "./zaicodeGoalSupervisor.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import { zaicodeEffectiveAutoRetryFor } from "./zaicodeRetryPolicy.js";
import {
  clearZaicodeNoRoute,
  forgetSettledZaicodeFailures,
  isZaicodeNoRoute,
  noteZaicodeNoRoute,
  noteZaicodeRouteRefused,
  withoutZaicodeRefusedRoutes,
  zaicodeRecoveryDueAt,
  zaicodeRecoveryHold,
} from "./zaicodeRecoverySwitch.js";
import { zaicodeRepairNeedsRoute } from "./zaicodeReplayPayloadRepair.js";
import {
  zaicodeRecoveryReason,
  zaicodeRecoveryReasonOf,
  type ZaicodeRecoveryReason,
} from "./zaicodeRecoveryWords.js";
import { isZaicodeCleanupInProgress } from "./zaicodeCleanupFence.js";
import {
  isZaicodeAutoRetryLocal,
  isZaicodeAutoRetryStoppedForSession,
  zaicodeAutoRetryAttempts,
  bumpZaicodeAutoRetryAttempt,
  resetZaicodeAutoRetryAttempt,
} from "./zaicodeAutoRetry.js";
import {
  recordZaicodeQueueResumeAttempt,
  zaicodeQueueResumeAttempts,
} from "./zaicodeQueueAutoResume.js";
import { completeZaicodeRoute, pickZaicodeFallbackModel, type FallbackRouteCapabilityRequirements } from "./zaicodeModelFallback.js";
import { readZaicodeLocalServices } from "./home/zaicodeHomeFeed.js";
import {
  pickZaicodeBackgroundInvalidRequestSessions,
} from "./zaicodeInvalidRequestRecovery.js";
import { acquireHostOutboxReadModel, zaicodeCanDispatchCollect } from "./zaicodeHostOutbox.js";
import { useZaicodeAuditStore } from "./zaicodeAuditStore.js";

/**
 * T-505: Single canonical background supervisor for ALL automatic dispatches.
 *
 * This coordinates:
 * - P0: Preserve user Stop, Pause, security and authority
 * - P1: Reconcile unresolved running execution and committed side effects
 * - P2: Resume interrupted current MAIN work when safely eligible (turn retry & crash recovery)
 * - P3: Execute previously accepted user queue items in FIFO (queue retry)
 * - P4/P5: Auto Goal continuation
 * - P6: Collect ready SubSAIPEN OUTBOX packages
 * - P7: Other eligible maintenance or discovery work
 * - P8: QUIESCENT, no pointless token consumption
 */

export type ZaicodeProjectIdleState =
  | "UNKNOWN"
  | "MANUALLY_PAUSED"
  | "STOPPED"
  | "PRIMARY_RUNNING"
  | "WAITING_AUTHORIZATION"
  | "WAITING_USER"
  | "BLOCKED_UNSAFE_REPLAY"
  | "BLOCKED_UNKNOWN_OUTCOME"
  | "WAITING_QUOTA_RESET"
  | "WAITING_PROVIDER"
  | "PRIMARY_RECOVERING"
  | "PRIMARY_READY_TO_CONTINUE"
  | "PRIMARY_QUEUED"
  | "QUIESCENT_ELIGIBLE"
  | "QUIESCENT_BLOCKED"
  | "DONE";

export interface ZaicodeProjectIdleClassification {
  projectKey: string;
  state: ZaicodeProjectIdleState;
  reason: string;
  mainSessionId: string | null;
  hasExecutablePrimaryWork: boolean;
  recoveryInProgress: boolean;
  autoGoalEligible: boolean;
  queueReady: boolean;
  collectReady: boolean;
  /**
   * T-628: a ready OUTBOX package may be dispatched right now (no primary work,
   * no recovery, no known blocker). Explicitly separate from `collectReady`,
   * which stays a "packages wait in the OUTBOX" fact and never project work.
   */
  collectEligible?: boolean;
}

export type ZaicodeSessionRecoveryStatus =
  | "RUNNING"
  | "RECOVERING"
  | "WAITING_RETRY"
  | "SWITCHING_ROUTE"
  | "WAITING_PROVIDER"
  | "WAITING_ROUTE"
  | "WAITING_QUOTA_RESET"
  | "WAITING_AUTHORIZATION"
  | "WAITING_USER"
  | "BLOCKED_UNSAFE_REPLAY"
  | "BLOCKED_UNKNOWN_OUTCOME"
  | "STOPPED_BY_USER"
  | "DONE";

const OPERATOR_REQUIRED_REASON_CODES = new Set([
  "guard.recognizedContinueSaipenOperator",
  "guard.recognizedContinueOperatorAuthorizationRequired",
  "guard.recognizedContinueAuthorizationExpired",
]);

export function isAuthorizationRefusal(code: string | undefined, reason: string | undefined): boolean {
  if (code) {
    if (OPERATOR_REQUIRED_REASON_CODES.has(code)) return true;
    if (
      code === "guard.recognizedContinueAuthorizationExpired" ||
      code === "guard.recognizedContinueSaipenOperator" ||
      code === "guard.recognizedContinueOperatorAuthorizationRequired" ||
      code.startsWith("auth.") ||
      code.startsWith("security.") ||
      code.includes("Authorization") ||
      code.includes("authorization")
    ) {
      return true;
    }
  }
  const text = `${code ?? ""} ${reason ?? ""}`;
  return /policy|refus|forbidden|unauthor|401|403|authorization/i.test(text) && !/auth_?missing/i.test(text);
}

export const PROJECT_SWEEP_TIMEOUT_MS = 10_000;
export const HOST_EXECUTION_LEASE_TTL_MS = 60_000;
export const HOST_EXECUTION_LEASE_STORAGE_KEY = "zaicode:host_execution_leases_v1";

export interface HostExecutionLease {
  readonly leaseId: string;
  readonly projectKey: string;
  readonly sessionId: string;
  readonly commandId: string;
  readonly startedAt: number;
  expiresAt: number;
  readonly sweepGeneration: number;
  state: "attempted" | "accepted" | "settled" | "released";
}
export const globalHostExecutionLeases = new Map<string, HostExecutionLease>();

function readDurableHostLeases(): Record<string, HostExecutionLease> {
  try {
    if (typeof localStorage === "undefined" || !localStorage?.getItem) return {};
    const raw = localStorage.getItem(HOST_EXECUTION_LEASE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeDurableHostLease(lease: HostExecutionLease): void {
  try {
    if (typeof localStorage === "undefined" || !localStorage?.setItem) return;
    const leases = readDurableHostLeases();
    leases[lease.projectKey] = lease;
    leases[lease.sessionId] = lease;
    localStorage.setItem(HOST_EXECUTION_LEASE_STORAGE_KEY, JSON.stringify(leases));
  } catch {
    // storage disabled
  }
}

function removeDurableHostLease(target: string, leaseId?: string): void {
  try {
    if (typeof localStorage === "undefined" || !localStorage?.setItem) return;
    const leases = readDurableHostLeases();
    const existing = leases[target];
    if (existing && (!leaseId || existing.leaseId === leaseId)) {
      delete leases[existing.projectKey];
      delete leases[existing.sessionId];
      localStorage.setItem(HOST_EXECUTION_LEASE_STORAGE_KEY, JSON.stringify(leases));
    }
  } catch {
    // storage disabled
  }
}

/**
 * Renderer-local fallback admission. It is only authoritative in environments
 * with no Host lease surface (web/SSR, tests); the desktop supervisor admits
 * through {@link admitHostExecutionLease} instead.
 */
export function acquireHostExecutionLease(
  projectKey: string,
  sessionId: string,
  commandId: string,
  sweepGeneration: number,
  ttlMs = HOST_EXECUTION_LEASE_TTL_MS,
): HostExecutionLease | null {
  const now = Date.now();
  const existingMem = globalHostExecutionLeases.get(sessionId) || globalHostExecutionLeases.get(projectKey);
  const durableLeases = readDurableHostLeases();
  const existingDurable = durableLeases[sessionId] || durableLeases[projectKey];
  const existing = existingMem || existingDurable;

  if (existing && existing.state !== "released" && existing.state !== "settled" && now < existing.expiresAt) {
    // Reject competing contender if existing active lease is not expired and contender is not a strictly newer replacement owner
    if (sweepGeneration <= existing.sweepGeneration) {
      return null;
    }
  }

  const leaseId = `${sessionId}:${commandId}:${now}:${Math.random().toString(36).slice(2, 7)}`;
  const lease: HostExecutionLease = {
    leaseId,
    projectKey,
    sessionId,
    commandId,
    startedAt: now,
    expiresAt: now + ttlMs,
    sweepGeneration,
    state: "attempted",
  };
  globalHostExecutionLeases.set(projectKey, lease);
  globalHostExecutionLeases.set(sessionId, lease);
  writeDurableHostLease(lease);
  return lease;
}

export function markHostExecutionAccepted(projectKey: string, sessionId: string, leaseId?: string, extensionMs = HOST_EXECUTION_LEASE_TTL_MS): void {
  const lease = getHostExecutionLease(sessionId) || getHostExecutionLease(projectKey);
  if (lease && (!leaseId || lease.leaseId === leaseId)) {
    lease.state = "accepted";
    lease.expiresAt = Date.now() + extensionMs;
    globalHostExecutionLeases.set(projectKey, lease);
    globalHostExecutionLeases.set(sessionId, lease);
    writeDurableHostLease(lease);
  }
}

export function releaseHostExecutionLease(projectKey: string, sessionId: string, leaseId?: string): void {
  const existing = globalHostExecutionLeases.get(sessionId) || globalHostExecutionLeases.get(projectKey);
  if (existing && leaseId && existing.leaseId !== leaseId) {
    // Avoid unconditional deletion that can erase another owner's newer lease
    return;
  }
  globalHostExecutionLeases.delete(projectKey);
  globalHostExecutionLeases.delete(sessionId);
  removeDurableHostLease(projectKey, leaseId);
  removeDurableHostLease(sessionId, leaseId);
}

export function isHostExecutionInFlight(target: string, now = Date.now()): boolean {
  const memLease = globalHostExecutionLeases.get(target);
  if (memLease && memLease.state !== "released" && memLease.state !== "settled" && now < memLease.expiresAt) {
    return true;
  }
  const durable = readDurableHostLeases()[target];
  if (durable && durable.state !== "released" && durable.state !== "settled" && now < durable.expiresAt) {
    return true;
  }
  return false;
}

export function getHostExecutionLease(target: string, now = Date.now()): HostExecutionLease | undefined {
  const memLease = globalHostExecutionLeases.get(target);
  if (memLease && memLease.state !== "released" && memLease.state !== "settled" && now < memLease.expiresAt) {
    return memLease;
  }
  const durable = readDurableHostLeases()[target];
  if (durable && durable.state !== "released" && durable.state !== "settled" && now < durable.expiresAt) {
    return durable;
  }
  return undefined;
}

interface ZaicodeHostExecutionLeaseBridge {
  acquireHostExecutionLease?(
    request: ZaicodeHostExecutionLeaseAdmitRequest,
  ): Promise<ZaicodeHostExecutionLeaseResult>;
  markHostExecutionAccepted?(
    request: ZaicodeHostExecutionLeaseMutationRequest,
  ): Promise<ZaicodeHostExecutionLeaseResult>;
  markHostExecutionRunning?(
    request: ZaicodeHostExecutionLeaseMutationRequest,
  ): Promise<ZaicodeHostExecutionLeaseResult>;
  settleHostExecutionLease?(
    request: ZaicodeHostExecutionLeaseMutationRequest,
  ): Promise<ZaicodeHostExecutionLeaseResult>;
  releaseHostExecutionLease?(
    request: ZaicodeHostExecutionLeaseMutationRequest,
  ): Promise<ZaicodeHostExecutionLeaseResult>;
  onHostExecutionLeaseChanged?(callback: (lease: ZaicodeHostExecutionLease) => void): () => void;
}

/**
 * The preload bridge, read without the desktop renderer's window declaration:
 * this module is also bundled for web/SSR, where no Host exists.
 */
function zaicodeHostExecutionLeaseBridge(): ZaicodeHostExecutionLeaseBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as { zcode?: ZaicodeHostExecutionLeaseBridge }).zcode;
  return bridge && typeof bridge.acquireHostExecutionLease === "function" ? bridge : null;
}

/**
 * SRC-372/T-520 P0-C: which admission authority this environment actually has.
 * `host` is the desktop shell with a capable preload; `hostless` is a runtime
 * with no desktop shell at all (web, SSR, unit tests), where the renderer-local
 * lease stays authoritative; `unavailable` is a desktop shell whose preload has
 * no Host lease surface (an older build, or a bridge that failed to load).
 * Desktop atomic admission is never silently downgraded to localStorage
 * arbitration: `unavailable` refuses every autonomous dispatch.
 */
export type ZaicodeHostAdmissionCapability = "host" | "hostless" | "unavailable";

export type ZaicodeHostAdmissionRefusal =
  | "bridge_missing"
  | "bridge_incompatible"
  | "bridge_error"
  | "host_refused";

export interface ZaicodeHostAdmissionStatus {
  capability: ZaicodeHostAdmissionCapability;
  lastRefusal: {
    at: number;
    kind: ZaicodeHostAdmissionRefusal;
    detail: string;
  } | null;
  refusalCount: number;
}

let hostAdmissionStatus: ZaicodeHostAdmissionStatus = {
  capability: "hostless",
  lastRefusal: null,
  refusalCount: 0,
};

function resolveHostAdmissionCapability(): ZaicodeHostAdmissionCapability {
  if (typeof window === "undefined") return "hostless";
  const shell = (window as { zcode?: unknown }).zcode;
  // No desktop preload object at all: a web/test runtime, not a degraded desktop.
  if (!shell) return "hostless";
  return typeof (shell as ZaicodeHostExecutionLeaseBridge).acquireHostExecutionLease === "function"
    ? "host"
    : "unavailable";
}

function recordHostAdmissionRefusal(kind: ZaicodeHostAdmissionRefusal, detail: string): void {
  hostAdmissionStatus = {
    capability: resolveHostAdmissionCapability(),
    lastRefusal: { at: Date.now(), kind, detail },
    refusalCount: hostAdmissionStatus.refusalCount + 1,
  };
  logger.warn("[zaicode] host execution admission refused", {
    kind,
    detail,
    capability: hostAdmissionStatus.capability,
  });
}

/** Observable admission health: a fail-closed refusal is never silent. */
export function getZaicodeHostAdmissionStatus(): ZaicodeHostAdmissionStatus {
  const capability = resolveHostAdmissionCapability();
  if (capability !== hostAdmissionStatus.capability) {
    hostAdmissionStatus = { ...hostAdmissionStatus, capability };
  }
  return hostAdmissionStatus;
}

export function resetZaicodeHostAdmissionStatus(): void {
  hostAdmissionStatus = {
    capability: resolveHostAdmissionCapability(),
    lastRefusal: null,
    refusalCount: 0,
  };
}

const HOST_LEASE_STATE_TO_LOCAL: Record<ZaicodeHostExecutionLeaseState, HostExecutionLease["state"]> = {
  attempted: "attempted",
  accepted: "accepted",
  executing: "accepted",
  terminal: "settled",
  reconciled: "settled",
  released: "released",
};

/**
 * The Host settles a lease when the run it was admitted for really ends, and only then is the
 * project free. This window's copy used to learn of that from nobody and held the project for a
 * minute after every automatic step. A settled lease never replaces a newer live one.
 */
export function acceptHostExecutionLeaseChange(lease: ZaicodeHostExecutionLease): void {
  const live = HOST_LEASE_STATE_TO_LOCAL[lease.state] === "attempted" || HOST_LEASE_STATE_TO_LOCAL[lease.state] === "accepted";
  const current = getHostExecutionLease(lease.sessionId) ?? getHostExecutionLease(lease.projectKey);
  if (!live && current && current.leaseId !== lease.leaseId) return;
  mirrorHostExecutionLease(lease);
}

/** Keeps the renderer's in-flight readers in step with the Host's decision. */
function mirrorHostExecutionLease(lease: ZaicodeHostExecutionLease): HostExecutionLease {
  const mirror: HostExecutionLease = {
    leaseId: lease.leaseId,
    projectKey: lease.projectKey,
    sessionId: lease.sessionId,
    commandId: lease.commandId,
    startedAt: lease.requestedAt,
    expiresAt: lease.expiresAt,
    sweepGeneration: lease.sweepGeneration,
    state: HOST_LEASE_STATE_TO_LOCAL[lease.state],
  };
  globalHostExecutionLeases.set(lease.projectKey, mirror);
  globalHostExecutionLeases.set(lease.sessionId, mirror);
  writeDurableHostLease(mirror);
  return mirror;
}

function dropHostExecutionLeaseMirror(lease: ZaicodeHostExecutionLease): void {
  releaseHostExecutionLease(lease.projectKey, lease.sessionId, lease.leaseId);
}

/**
 * An admission the supervisor must settle: `accepted()` after a Host ACK,
 * `running()` when the executor observes the run actually started (that is
 * what makes the lease unstealable), `settle()` on authoritative terminal
 * evidence, and `release()` when the dispatch never produced an execution.
 */
export interface ZaicodeHostExecutionAdmission {
  readonly leaseId: string;
  accepted(): Promise<void>;
  running(): Promise<void>;
  settle(): Promise<void>;
  release(): Promise<void>;
}

function localHostExecutionAdmission(lease: HostExecutionLease): ZaicodeHostExecutionAdmission {
  return {
    leaseId: lease.leaseId,
    accepted: async () => {
      markHostExecutionAccepted(lease.projectKey, lease.sessionId, lease.leaseId);
    },
    running: async () => {
      markHostExecutionAccepted(lease.projectKey, lease.sessionId, lease.leaseId);
    },
    settle: async () => {
      releaseHostExecutionLease(lease.projectKey, lease.sessionId, lease.leaseId);
    },
    release: async () => {
      releaseHostExecutionLease(lease.projectKey, lease.sessionId, lease.leaseId);
    },
  };
}

/**
 * SRC-358/T-510: admission is the Host's decision when a Host lease surface
 * exists; the local read-modify-write is only a fallback for hostless runtimes.
 * A Host refusal or bridge failure admits nothing: the caller stays held.
 */
export async function admitHostExecutionLease(
  projectKey: string,
  sessionId: string,
  commandId: string,
  sweepGeneration: number,
  ttlMs = HOST_EXECUTION_LEASE_TTL_MS,
): Promise<ZaicodeHostExecutionAdmission | null> {
  const capability = resolveHostAdmissionCapability();
  if (capability === "unavailable") {
    // A desktop shell without the Host lease surface must not arbitrate with
    // localStorage: two windows would both believe they own the episode.
    recordHostAdmissionRefusal(
      "bridge_incompatible",
      "desktop preload exposes no acquireHostExecutionLease",
    );
    return null;
  }
  if (capability === "hostless") {
    const local = acquireHostExecutionLease(projectKey, sessionId, commandId, sweepGeneration, ttlMs);
    if (local) {
      hostAdmissionStatus = { ...hostAdmissionStatus, capability };
      return localHostExecutionAdmission(local);
    }
    recordHostAdmissionRefusal("host_refused", "renderer-local lease is already live");
    return null;
  }

  const bridge = zaicodeHostExecutionLeaseBridge();
  if (!bridge?.acquireHostExecutionLease) {
    recordHostAdmissionRefusal("bridge_incompatible", "host bridge disappeared during admission");
    return null;
  }

  let admitted: ZaicodeHostExecutionLeaseResult;
  try {
    admitted = await bridge.acquireHostExecutionLease({
      projectKey,
      sessionId,
      commandId,
      sweepGeneration,
      ttlMs,
    });
  } catch (error) {
    // A disconnected bridge is a refusal, not a licence to fall back locally.
    recordHostAdmissionRefusal(
      "bridge_error",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
  if (admitted.outcome === "REFUSED_STATE_UNAVAILABLE") {
    recordHostAdmissionRefusal(
      "host_refused",
      "host execution lease state is unavailable (durability fail-closed)",
    );
    return null;
  }
  if (!admitted.lease) return null;

  const lease = admitted.lease;
  mirrorHostExecutionLease(lease);
  return {
    leaseId: lease.leaseId,
    accepted: async () => {
      try {
        const result = await bridge.markHostExecutionAccepted?.({ leaseId: lease.leaseId });
        if (result?.lease) mirrorHostExecutionLease(result.lease);
      } catch (error) {
        logger.warn("[zaicode] host execution acceptance was not recorded", {
          leaseId: lease.leaseId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    running: async () => {
      try {
        const result = await bridge.markHostExecutionRunning?.({ leaseId: lease.leaseId });
        if (result?.lease) mirrorHostExecutionLease(result.lease);
      } catch (error) {
        recordHostAdmissionRefusal(
          "bridge_error",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    settle: async () => {
      try {
        const result = await bridge.settleHostExecutionLease?.({ leaseId: lease.leaseId });
        if (result?.lease) mirrorHostExecutionLease(result.lease);
        if (result?.outcome === "REFUSED_STALE_OWNER") {
          recordHostAdmissionRefusal("host_refused", "settlement came from a stale owner");
        }
      } catch (error) {
        recordHostAdmissionRefusal(
          "bridge_error",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    release: async () => {
      try {
        const result = await bridge.releaseHostExecutionLease?.({ leaseId: lease.leaseId });
        if (result?.lease) mirrorHostExecutionLease(result.lease);
        else dropHostExecutionLeaseMirror(lease);
      } catch (error) {
        logger.warn("[zaicode] host execution release was not recorded", {
          leaseId: lease.leaseId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

interface ProjectSweepLease {
  acquiredAt: number;
  generation: number;
  controller?: AbortController;
}
const globalProjectsInFlightLeases = new Map<string, ProjectSweepLease>();
let supervisorSweepGeneration = 0;

export const globalProjectsInFlight = {
  has(key: string): boolean {
    if (isHostExecutionInFlight(key)) return true;
    const active = globalProjectsInFlightLeases.get(key);
    if (!active) return false;
    if (Date.now() - active.acquiredAt >= PROJECT_SWEEP_TIMEOUT_MS) {
      globalProjectsInFlightLeases.delete(key);
      return false;
    }
    return true;
  },
  add(key: string): void {
    globalProjectsInFlightLeases.set(key, { acquiredAt: Date.now(), generation: ++supervisorSweepGeneration });
  },
  delete(key: string): boolean {
    if (isHostExecutionInFlight(key)) return false;
    return globalProjectsInFlightLeases.delete(key);
  },
  clear(): void {
    globalProjectsInFlightLeases.clear();
    globalHostExecutionLeases.clear();
    try {
      if (typeof localStorage !== "undefined" && localStorage?.removeItem) {
        localStorage.removeItem(HOST_EXECUTION_LEASE_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  },
  get size(): number {
    return globalProjectsInFlightLeases.size + globalHostExecutionLeases.size;
  },
};

/**
 * Classify a project's true idle state based on authoritative host facts.
 * This is the single source of truth for whether automatic work may proceed.
 */
export function classifyZaicodeProjectIdle(
  projectKey: string,
  sessions: readonly ZaicodeSessionBrief[],
  projectDisabled: boolean,
  autoGoalOn: boolean,
  haltAll: boolean,
  outbox: ZaicodeSubOutboxSnapshot | null,
): ZaicodeProjectIdleClassification {
  const ownSessions = sessions.filter((s) => s.projectKey === projectKey);
  if (ownSessions.length === 0) {
    return {
      projectKey,
      state: "UNKNOWN",
      reason: "no sessions for this project",
      mainSessionId: null,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // Find MAIN session (the one with goalObjective or the newest)
  const mainSession = ownSessions.find((s) => s.goalObjective) ?? ownSessions[0];
  if (!mainSession) {
    return {
      projectKey,
      state: "UNKNOWN",
      reason: "no main session found",
      mainSessionId: null,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P0: Operator authority
  if (projectDisabled) {
    return {
      projectKey,
      state: "MANUALLY_PAUSED",
      reason: "project switched off",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }
  if (haltAll) {
    return {
      projectKey,
      state: "STOPPED",
      reason: "global stop-all active",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }
  if (mainSession.manuallyStopped || isZaicodeAutoRetryStoppedForSession(mainSession.sessionId)) {
    return {
      projectKey,
      state: "STOPPED",
      reason: "MAIN session stopped by user",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P1: Running execution
  const runningSession = ownSessions.find((s) => s.running);
  if (runningSession) {
    return {
      projectKey,
      state: "PRIMARY_RUNNING",
      reason: "session actively executing",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P1: Waiting on user / auth
  if (mainSession.waiting) {
    const isAuth = Boolean(
      mainSession.failure &&
      isAuthorizationRefusal(mainSession.failure.code, mainSession.failure.reason),
    );
    return {
      projectKey,
      state: isAuth ? "WAITING_AUTHORIZATION" : "WAITING_USER",
      reason: isAuth ? "MAIN session waiting for authorization" : "MAIN session waiting for operator answer",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P2: Recoverable failed/cutoff MAIN work
  const invalidSessions = pickZaicodeBackgroundInvalidRequestSessions(ownSessions, {
    isLocal: (sid) => isZaicodeAutoRetryLocal(sid),
    isProjectDisabled: () => projectDisabled,
    isStopped: (sid) => isZaicodeAutoRetryStoppedForSession(sid),
    isQuotaWall: (sid) => isZaicodeQuotaWall(sid),
    attemptsOf: (sid, fp) =>
      zaicodeInvalidRequestFailure(sid)?.fingerprint === fp
        ? zaicodeInvalidRequestFailure(sid)?.attempts ?? 0
        : 0,
    maxAttempts: zaicodeRetryLimit(useZaicodeUiPrefs.getState().autoRetryMaxAttempts),
    mayAutoSend: (pk, sid) => zaicodeEffectiveAutoRetryFor(pk, sid).enabled,
  });

  if (invalidSessions.length > 0) {
    const firstInvalid = invalidSessions[0]!;
    return {
      projectKey,
      state: "PRIMARY_READY_TO_CONTINUE",
      reason: `MAIN session eligible for invalid-request recovery: ${firstInvalid.verdict.classification.decision}`,
      mainSessionId: firstInvalid.brief.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  const recoverableSession = findZaicodeRecoverableSession(ownSessions);
  if (recoverableSession) {
    if (recoverableSession.failed) {
      const plan = planZaicodeReplayRecovery(recoverableSession);
      if (plan?.action === "switch-route" || plan?.action === "repair") {
        return {
          projectKey,
          state: "PRIMARY_READY_TO_CONTINUE",
          reason: `MAIN session eligible for ${plan.action}: ${plan.decision}`,
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: true,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
      if (plan?.action === "block") {
        const state: ZaicodeProjectIdleState =
          plan.decision === "BLOCK_UNSAFE_WHOLE_TURN_REPLAY"
            ? "BLOCKED_UNSAFE_REPLAY"
            : plan.decision === "BLOCK_UNKNOWN_OUTCOME"
              ? "BLOCKED_UNKNOWN_OUTCOME"
              : plan.decision === "BLOCK_AUTHORIZATION"
                ? "WAITING_AUTHORIZATION"
                : plan.decision === "BLOCK_OPERATOR_STOP"
                  ? "STOPPED"
                  : "QUIESCENT_BLOCKED";
        return {
          projectKey,
          state,
          reason: `MAIN session recovery blocked: ${plan.decision} (${plan.why})`,
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: false,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
      if (plan?.action === "wait") {
        const isQuota = isZaicodeQuotaWall(recoverableSession.sessionId);
        return {
          projectKey,
          state: isQuota ? "WAITING_QUOTA_RESET" : "WAITING_PROVIDER",
          reason: `MAIN session waiting: ${plan.decision} (${plan.why})`,
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: false,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
      if (!zaicodeReplayRecoveryAllowsContinuation(recoverableSession)) {
        return {
          projectKey,
          state: "BLOCKED_UNSAFE_REPLAY",
          reason: "MAIN session replay safety forbids continuation",
          mainSessionId: mainSession.sessionId,
          hasExecutablePrimaryWork: false,
          recoveryInProgress: false,
          autoGoalEligible: false,
          queueReady: false,
          collectReady: false,
        };
      }
    }

    const recoveryInProgress = zaicodeRecoveryClaimed(recoverableSession.sessionId, recoverableSession.updatedAt);
    return {
      projectKey,
      state: recoveryInProgress ? "PRIMARY_RECOVERING" : "PRIMARY_READY_TO_CONTINUE",
      reason: recoverableSession.failed ? "MAIN session failed, recovery eligible" : "MAIN session cut off, recovery eligible",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: true,
      recoveryInProgress,
      autoGoalEligible: false,
      queueReady: false,
      collectReady: false,
    };
  }

  // P3: Queue ready to resume
  const queueSession = ownSessions.find(
    (s) => s.queue && s.queue.itemCount > 0 && !s.queue.autoDrain && !s.running && !s.waiting,
  );
  if (queueSession) {
    return {
      projectKey,
      state: "PRIMARY_QUEUED",
      reason: "error-paused queue ready to resume",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: true,
      collectReady: false,
    };
  }

  // P4/P5: Auto Goal continuation
  const autoGoalSession = ownSessions.find(
    (s) => s.goalObjective && s.goalStatus === "active" && !s.running && !s.waiting,
  );
  if (autoGoalSession && autoGoalSession.goalObjective && autoGoalOn) {
    const intentId = zaicodeGoalIntentId(projectKey, autoGoalSession.sessionId, autoGoalSession.goalObjective);
    const sawRunning = zaicodeGoalSawRunning(intentId);
    const restored = zaicodeGoalRestoredOpportunity(intentId);
    if (sawRunning || restored) {
      return {
        projectKey,
        state: "PRIMARY_READY_TO_CONTINUE",
        reason: "Auto Goal turn ended, continuation eligible",
        mainSessionId: mainSession.sessionId,
        hasExecutablePrimaryWork: false,
        recoveryInProgress: false,
        autoGoalEligible: true,
        queueReady: false,
        collectReady: false,
      };
    }
  }

  // P6: SubSAIPEN collect eligible
  const collectReady = Boolean(outbox && outbox.counts.ready > 0);
  if (collectReady) {
    return {
      projectKey,
      state: "QUIESCENT_ELIGIBLE",
      reason: "SubSAIPEN packages ready for collection",
      mainSessionId: mainSession.sessionId,
      hasExecutablePrimaryWork: false,
      recoveryInProgress: false,
      autoGoalEligible: false,
      queueReady: false,
      // T-628: a READY OUTBOX package is an explicit user action, not
      // evidence that this project is running background work.
      collectReady: false,
      collectEligible: true,
    };
  }

  // No work
  return {
    projectKey,
    state: "DONE",
    reason: "no pending or running work",
    mainSessionId: mainSession.sessionId,
    hasExecutablePrimaryWork: false,
    recoveryInProgress: false,
    autoGoalEligible: false,
    queueReady: false,
    collectReady: false,
  };
}

/** The session the next recovery is for: failed or cut off, and not held by a switch of the operator's. */
export function findZaicodeRecoverableSession(
  ownSessions: readonly ZaicodeSessionBrief[],
  now = Date.now(),
): ZaicodeSessionBrief | undefined {
  return ownSessions.find(
    (s) => (s.failed || isZaicodeCutOffForRecovery(s)) && zaicodeRecoveryHold(s, now) === null,
  );
}

/**
 * Whether this sweep may act. An open chat that counts down to its own retry keeps it; a wait of
 * the background host goes to the ledger, where the sidebar shows it and can stop it.
 */
function recoveryTurnHasCome(brief: ZaicodeSessionBrief, now: number): boolean {
  if (isZaicodeAutoRetryLocal(brief.sessionId)) return false;
  const ledger = useZaicodeRetryLedger.getState();
  const dueAt = zaicodeRecoveryDueAt(brief);
  if (now < dueAt) {
    ledger.set({
      sessionId: brief.sessionId,
      title: brief.title,
      nextAt: dueAt,
      attempt: zaicodeAutoRetryAttempts(brief.sessionId) + 1,
      source: "background",
    });
    return false;
  }
  ledger.clear(brief.sessionId);
  return true;
}

export interface DispatchBackgroundRecoveryOptions {
  brief: ZaicodeSessionBrief;
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  allBriefs: readonly ZaicodeSessionBrief[];
  inFlight: Set<string>;
  handle?: Pick<ZaicodeProjectContinueHandle, "send"> | null;
  liveRuns?: Record<string, unknown>;
  modelSelectionView?: any;
  onStatusUpdate?: (sessionId: string, status: string, details?: Record<string, unknown>) => void;
  signal?: AbortSignal;
  sweepGeneration?: number;
}

/**
 * P2: Dispatches background recovery for a failed or cutoff turn.
 * GUARANTEE: Zero plain sends on WAIT or BLOCK plans.
 */
export async function dispatchBackgroundRecovery(options: DispatchBackgroundRecoveryOptions): Promise<{
  action: "dispatched" | "held" | "blocked" | "waiting" | "no-handle";
  decision?: string;
  reason?: string;
}> {
  const { brief, projectKey, project, allBriefs, inFlight, liveRuns = {} } = options;
  const handle = options.handle ?? zaicodeContinueHandleFor({
    key: projectKey,
    path: project.path,
    ...(project.identity ? { identity: project.identity } : {}),
  });
  if (!handle) return { action: "no-handle", reason: "no handle for project" };

  // Check if this is a replay-recovery case (failed turn)
  const plan = planZaicodeReplayRecovery(brief);
  if (plan) {
    if (plan.action === "wait") {
      logger.info("[zaicode] background recovery waiting for provider/execution", {
        sessionId: brief.sessionId,
        decision: plan.decision,
        why: plan.why,
      });
      options.onStatusUpdate?.(brief.sessionId, "WAITING_PROVIDER", { decision: plan.decision, reason: plan.why });
      return { action: "waiting", decision: plan.decision, reason: plan.why };
    }
    if (plan.action === "block") {
      logger.info("[zaicode] background recovery blocked by replay safety", {
        sessionId: brief.sessionId,
        decision: plan.decision,
        why: plan.why,
      });
      options.onStatusUpdate?.(brief.sessionId, "BLOCKED", { decision: plan.decision, reason: plan.why });
      return { action: "blocked", decision: plan.decision, reason: plan.why };
    }

    if (isZaicodeReplayRecoverySend(plan)) {
      if (brief.manuallyStopped) {
        options.onStatusUpdate?.(brief.sessionId, "BLOCKED", {
          decision: "BLOCK_OPERATOR_STOP",
          reason: "Session was stopped by operator",
        });
        return { action: "blocked", decision: "BLOCK_OPERATOR_STOP", reason: "Session was stopped by operator" };
      }

      if (project.hasSaipen && !brief.goalObjective) {
        options.onStatusUpdate?.(brief.sessionId, "WAITING_AUTHORIZATION", {
          decision: "BLOCK_AUTHORIZATION",
          reason: "SAIPEN continuation requires operator authorization",
        });
        return {
          action: "held",
          decision: "BLOCK_AUTHORIZATION",
          reason: "SAIPEN project requires operator authorization",
        };
      }

      const attempts = zaicodeAutoRetryAttempts(brief.sessionId);
      const prefs = useZaicodeUiPrefs.getState();
      const limit = zaicodeRetryLimit(prefs.autoRetryMaxAttempts);

      let view = options.modelSelectionView ?? null;
      if (!view && (plan.action === "switch-route" || plan.action === "repair" || attempts >= limit)) {
        try {
          const services = readZaicodeLocalServices();
          if (services?.modelSelectionService) {
            view = await services.modelSelectionService.getView();
          }
        } catch {
          view = null;
        }
      }
      // A repair that cannot be computed, or was refused once already, is work for another model.
      const needsRoute = plan.action === "switch-route" || zaicodeRepairNeedsRoute(brief, plan, view);
      if (needsRoute || attempts >= limit) {
        let exclude: string | { providerId?: string; modelId?: string } | undefined;
        if (brief.failure?.providerId || brief.failure?.modelId) {
          exclude = {
            providerId: brief.failure.providerId,
            modelId: brief.failure.modelId,
          };
        } else if (brief.model) {
          const slashIdx = brief.model.indexOf("/");
          if (slashIdx > 0) {
            exclude = { providerId: brief.model.slice(0, slashIdx), modelId: brief.model.slice(slashIdx + 1) };
          } else {
            exclude = brief.model;
          }
        }

        const requirements: FallbackRouteCapabilityRequirements = {
          requiresToolCall: true,
          ...(brief.failure?.providerFailureClass === "MEDIA_CAPABILITY_MISMATCH" ||
             brief.failure?.reason === "media_capability_mismatch"
            ? { requiresImage: true }
            : {}),
          ...(brief.failure?.providerFailureClass === "UNSUPPORTED_REASONING_MODE"
            ? { requiresReasoning: false }
            : {}),
        };
        if (needsRoute && typeof exclude === "object" && exclude.providerId && exclude.modelId) {
          noteZaicodeRouteRefused(brief.sessionId, exclude.providerId, exclude.modelId);
        }
        const fallback = pickZaicodeFallbackModel(
          view && withoutZaicodeRefusedRoutes(view, brief.sessionId),
          exclude,
          Date.now(),
          undefined,
          requirements,
        );
        if (fallback) {
          clearZaicodeNoRoute(brief.sessionId);
          const canDispatch = (): boolean => {
            if (options.signal?.aborted) return false;
            const latest = allBriefs.find((s) => s.sessionId === brief.sessionId);
            return Boolean(latest && !liveRuns[brief.sessionId] && latest.updatedAt === brief.updatedAt && !latest.running);
          };

          if (!canDispatch()) {
            return { action: "held", reason: "session state changed before fallback dispatch" };
          }

          if (!claimZaicodeRecovery(brief.sessionId, brief.updatedAt)) {
            return { action: "held", reason: "recovery already claimed for this episode" };
          }

          logger.info("[zaicode] background recovery switching route to fallback", {
            sessionId: brief.sessionId,
            currentModel: brief.model,
            fallback,
          });
          const command: ZaicodeContinueCommand = (brief.goalObjective && !project.hasSaipen)
            ? { kind: "goal", objective: brief.goalObjective }
            : {
                kind: "text",
                text: project.hasSaipen ? ZAICODE_CONTINUE_SAIPEN_TEXT : ZAICODE_CONTINUE_PLAIN_TEXT,
              };

          const commandId = `fallback-switch-${brief.sessionId}-${brief.updatedAt}-${fallback.providerId}-${fallback.modelId}`;

          inFlight.add(brief.sessionId);
          const admission = await admitHostExecutionLease(projectKey, brief.sessionId, commandId, options.sweepGeneration ?? 0);
          if (!admission) {
            releaseZaicodeRecovery(brief.sessionId);
            inFlight.delete(brief.sessionId);
            return { action: "held", reason: "host execution lease active" };
          }
          let dispatched = false;
          try {
            await handle.send(brief.sessionId, command, {
              idleOnly: true,
              canDispatch,
              modelSelection: completeZaicodeRoute(view, fallback),
              keepSessionMode: true,
              commandId,
              inputProvenance: {
                origin: "agent_runtime",
                source: "background_automation",
                producerId: "zaicode-background-supervisor",
                ...(brief.goalObjective ? {
                  originalUserIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
                  goalIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
                } : {}),
              },
            });
            dispatched = true;
            await admission.accepted();
            resetZaicodeAutoRetryAttempt(brief.sessionId);
            bumpZaicodeAutoRetryAttempt(brief.sessionId);
            return { action: "dispatched", decision: `SWITCH_ROUTE_${fallback.modelId}` };
          } catch (error) {
            releaseZaicodeRecovery(brief.sessionId);
            logger.warn("[zaicode] background recovery fallback send failed", {
              sessionId: brief.sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            return {
              action: "held",
              reason: error instanceof Error ? error.message : String(error),
            };
          } finally {
            // A dispatched fallback keeps its lease until the executor's own
            // terminal settles it (SRC-373/T-521).
            if (!dispatched) await admission.release();
            inFlight.delete(brief.sessionId);
          }
        }

        if (view) noteZaicodeNoRoute(brief.sessionId, brief.updatedAt);
        if (needsRoute) {
          options.onStatusUpdate?.(brief.sessionId, "WAITING_PROVIDER", {
            decision: "SWITCH_COMPATIBLE_ROUTE",
            reason: "No compatible fallback route available in catalog",
          });
          return { action: "waiting", decision: "SWITCH_COMPATIBLE_ROUTE", reason: "no fallback model available" };
        }

        options.onStatusUpdate?.(brief.sessionId, "WAITING_PROVIDER", {
          reason: `Route attempt budget exhausted (${attempts}/${limit}); waiting for provider recovery`,
        });
        return { action: "waiting", reason: `attempt budget exhausted (${attempts}/${limit})` };
      }

      const command: ZaicodeContinueCommand = (brief.goalObjective && !project.hasSaipen)
        ? { kind: "goal", objective: brief.goalObjective }
        : {
            kind: "text",
            text: project.hasSaipen ? ZAICODE_CONTINUE_SAIPEN_TEXT : ZAICODE_CONTINUE_PLAIN_TEXT,
          };

      const canDispatch = (): boolean => {
        if (options.signal?.aborted) return false;
        const latest = allBriefs.find((s) => s.sessionId === brief.sessionId);
        return Boolean(latest && !liveRuns[brief.sessionId] && latest.updatedAt === brief.updatedAt && !latest.running);
      };

      inFlight.add(brief.sessionId);
      const commandId = `replay-recovery-${brief.sessionId}`;
      const admission = await admitHostExecutionLease(projectKey, brief.sessionId, commandId, options.sweepGeneration ?? 0);
      if (!admission) {
        inFlight.delete(brief.sessionId);
        return { action: "held", reason: "host execution lease active" };
      }
      let dispatched = false;
      try {
        const outcome = await dispatchZaicodeReplayRecovery({
          brief,
          command,
          handle,
          canDispatch,
          modelSelectionView: view,
          inputProvenance: {
            origin: "agent_runtime",
            source: "background_automation",
            producerId: "zaicode-background-supervisor",
            ...(brief.goalObjective ? {
              originalUserIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
              goalIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
            } : {}),
          },
        });
        if (outcome.status === "dispatched") {
          dispatched = true;
          await admission.accepted();
          bumpZaicodeAutoRetryAttempt(brief.sessionId);
          return { action: "dispatched", decision: outcome.decision };
        }
        return { action: "held", decision: "decision" in outcome ? outcome.decision : undefined };
      } finally {
        // A dispatched recovery keeps its Host-owned lease: the executor's
        // terminal settles it, and releasing at the dispatch acknowledgement
        // would let the next sweep start a duplicate run (SRC-373/T-521).
        if (!dispatched) await admission.release();
        inFlight.delete(brief.sessionId);
      }
    }
    return { action: "held", reason: "no eligible replay plan" };
  }

  // Cutoff recovery (crashCut / interrupted)
  if (!isZaicodeCutOffForRecovery(brief)) {
    return { action: "held", reason: "session not eligible for cutoff recovery" };
  }
  if (!zaicodeReplayRecoveryAllowsContinuation(brief)) {
    return { action: "blocked", reason: "replay safety disallows plain continuation" };
  }

  const canDispatch = (): boolean => {
    if (options.signal?.aborted) return false;
    const latest = allBriefs.find((s) => s.sessionId === brief.sessionId);
    return Boolean(latest && !liveRuns[brief.sessionId] && latest.updatedAt === brief.updatedAt && !latest.running);
  };

  if (!canDispatch()) {
    return { action: "held", reason: "session state changed before dispatch" };
  }

  if (!claimZaicodeRecovery(brief.sessionId, brief.updatedAt)) {
    return { action: "held", reason: "recovery already claimed for this episode" };
  }

  const command: ZaicodeContinueCommand = (brief.goalObjective && !project.hasSaipen)
    ? { kind: "goal", objective: brief.goalObjective }
    : {
        kind: "text",
        text: project.hasSaipen ? ZAICODE_CONTINUE_SAIPEN_TEXT : ZAICODE_CONTINUE_PLAIN_TEXT,
      };

  inFlight.add(brief.sessionId);
  const commandId = `auto-recover-${brief.sessionId}-${brief.updatedAt}`;
  const admission = await admitHostExecutionLease(projectKey, brief.sessionId, commandId, options.sweepGeneration ?? 0);
  if (!admission) {
    inFlight.delete(brief.sessionId);
    releaseZaicodeRecovery(brief.sessionId);
    return { action: "held", reason: "host execution lease active" };
  }
  try {
    await handle.send(brief.sessionId, command, {
      idleOnly: true,
      commandId,
      canDispatch,
      inputProvenance: {
        origin: "agent_runtime",
        source: "background_automation",
        producerId: "zaicode-background-supervisor",
        ...(brief.goalObjective ? {
          originalUserIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
          goalIntentId: zaicodeGoalIntentId(projectKey, brief.sessionId, brief.goalObjective),
        } : {}),
      },
    });
    await admission.accepted();
    bumpZaicodeAutoRetryAttempt(brief.sessionId);
    return { action: "dispatched", decision: "CUTOFF_RECOVERY" };
  } catch (err) {
    releaseZaicodeRecovery(brief.sessionId);
    throw err;
  } finally {
    await admission.release();
    inFlight.delete(brief.sessionId);
  }
}

export interface DispatchCollectOptions {
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  outbox: ZaicodeSubOutboxSnapshot;
  mainSessionId: string | null;
  handle?: Pick<ZaicodeProjectContinueHandle, "send"> | null;
  guard?: ZaicodeOutboxCollectGuard;
  signal?: AbortSignal;
  sweepGeneration?: number;
}

/**
 * P6: SubSAIPEN collect.
 * GUARANTEE: Never reports success without host ACK; preserves generations on refusal.
 */
export async function dispatchCollect(options: DispatchCollectOptions): Promise<string[]> {
  const { projectKey, project, outbox, mainSessionId } = options;
  if (!mainSessionId) {
    logger.warn("[zaicode] background collect: no main session for project", { projectKey });
    return [];
  }
  const handle = options.handle ?? zaicodeContinueHandleFor({
    key: projectKey,
    path: project.path,
    ...(project.identity ? { identity: project.identity } : {}),
  });
  if (!handle) {
    logger.warn("[zaicode] background collect: no continue handle for project", { projectKey });
    return [];
  }
  const workspaceKey = resolveWorkspaceKey({ workspacePath: project.path, workspaceIdentity: project.identity });
  const guard = options.guard ?? zaicodeOutboxCollectGuard;

  const send = async (command: string): Promise<boolean> => {
    const commandId = `collect-${workspaceKey}-${Date.now()}`;
    const admission = await admitHostExecutionLease(projectKey, mainSessionId, commandId, options.sweepGeneration ?? 0);
    if (!admission) {
      logger.warn("[zaicode] background collect held: host execution admission refused", { projectKey });
      return false;
    }
    try {
      await handle.send(mainSessionId, { kind: "text", text: command }, {
        idleOnly: true,
        commandId,
        inputProvenance: {
          origin: "agent_runtime",
          source: "subsaipen_collect",
          producerId: "zaicode-background-supervisor",
        },
      });
      await admission.accepted();
      return true;
    } catch (error) {
      logger.warn("[zaicode] background collect send rejected or failed", { projectKey, command, error });
      return false;
    } finally {
      await admission.release();
    }
  };

  return guard.collect(workspaceKey, outbox.packages, send);
}

export interface DispatchQueueRetryOptions {
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  allBriefs: readonly ZaicodeSessionBrief[];
  ownSessions: readonly ZaicodeSessionBrief[];
  inFlight: Set<string>;
  liveRuns?: Record<string, unknown>;
  halted?: boolean;
  episodes?: Record<string, ZaicodeQueueRetryEpisode>;
  maxAttempts?: number;
  handle?: Pick<ZaicodeProjectContinueHandle, "resumeQueue"> | null;
  signal?: AbortSignal;
  sweepGeneration?: number;
}

/**
 * P3: Error-paused queue resume.
 * GUARANTEE: Uses authoritative persisted episodes and replay safety promotion gates.
 */
export async function dispatchQueueRetry(options: DispatchQueueRetryOptions): Promise<boolean> {
  const { projectKey, project, allBriefs, inFlight, liveRuns = {}, halted = false } = options;
  const safety = currentZaicodeRetrySafety();
  const episodes = options.episodes ?? safety.queueEpisodes ?? {};
  const prefs = useZaicodeUiPrefs.getState();
  const maxAttempts = options.maxAttempts ?? zaicodeRetryLimit(prefs.autoRetryMaxAttempts);

  const candidates = pickZaicodeBackgroundQueueRetrySessions(
    episodes,
    allBriefs,
    {
      isLocal: isZaicodeAutoRetryLocal,
      isStopped: (sessionId) => halted || isZaicodeAutoRetryStoppedForSession(sessionId),
      isProjectDisabled: () => project.disabled,
      maxAttempts,
      mayAutoSend: (pk, sid) => !liveRuns[sid] && zaicodeEffectiveAutoRetryFor(pk, sid).enabled,
      isQuotaWall: isZaicodeQuotaWall,
    },
  );

  for (const candidate of candidates) {
    if (candidate.projectKey !== projectKey) continue;
    if (inFlight.has(candidate.sessionId)) continue;

    const brief = allBriefs.find((s) => s.sessionId === candidate.sessionId);
    const promotion = decideZaicodeQueuePromotion({
      running: Boolean(brief?.running),
      waiting: Boolean(brief?.waiting),
      manuallyStopped: Boolean(brief?.manuallyStopped),
      failure: brief?.failure,
      recoveryPending: brief ? zaicodeRecoveryClaimed(brief.sessionId, brief.updatedAt) : false,
    });
    if (!promotion.admit) {
      logger.info("[zaicode] background queue retry blocked by replay safety", {
        sessionId: candidate.sessionId,
        reason: promotion.reason,
      });
      continue;
    }

    const handle = options.handle ?? zaicodeContinueHandleFor({
      key: projectKey,
      path: project.path,
      ...(candidate.workspaceIdentity ? { identity: candidate.workspaceIdentity } : {}),
    });
    if (!handle?.resumeQueue) continue;

    inFlight.add(candidate.sessionId);
    const commandId = `queue-resume-${candidate.sessionId}`;
    const admission = await admitHostExecutionLease(candidate.projectKey, candidate.sessionId, commandId, options.sweepGeneration ?? 0);
    if (!admission) {
      inFlight.delete(candidate.sessionId);
      continue;
    }
    const currentAttempts = zaicodeQueueResumeAttempts(candidate.sessionId);
    const nextAttempts = recordZaicodeQueueResumeAttempt(candidate.sessionId, {
      projectKey: candidate.projectKey,
      workspaceIdentity: candidate.workspaceIdentity,
      queueHeadId: candidate.queueHeadId,
      attempts: currentAttempts + 1,
      pauseReasonCode: candidate.pauseReasonCode,
      lastOutcome: "pending",
    });

    try {
      await handle.resumeQueue(candidate.sessionId);
      await admission.accepted();
      recordZaicodeQueueResumeAttempt(candidate.sessionId, {
        projectKey: candidate.projectKey,
        workspaceIdentity: candidate.workspaceIdentity,
        queueHeadId: candidate.queueHeadId,
        attempts: nextAttempts,
        pauseReasonCode: candidate.pauseReasonCode,
        lastOutcome: "accepted",
      });
      return true;
    } catch (error) {
      logger.warn("[zaicode] background queue resume rejected", { sessionId: candidate.sessionId, error });
      recordZaicodeQueueResumeAttempt(candidate.sessionId, {
        projectKey: candidate.projectKey,
        workspaceIdentity: candidate.workspaceIdentity,
        queueHeadId: candidate.queueHeadId,
        attempts: Math.max(0, currentAttempts),
        pauseReasonCode: candidate.pauseReasonCode,
        lastOutcome: "rejected",
      });
    } finally {
      await admission.release();
      inFlight.delete(candidate.sessionId);
    }
  }
  return false;
}

export interface DispatchAutoGoalOptions {
  projectKey: string;
  project: { path: string; identity?: string; hasSaipen?: boolean; disabled: boolean };
  ownSessions: readonly ZaicodeSessionBrief[];
  inFlight: Set<string>;
  autoGoalOn?: boolean;
  halted?: boolean;
  liveRuns?: Record<string, unknown>;
  handle?: Pick<ZaicodeProjectContinueHandle, "send"> | null;
  signal?: AbortSignal;
  sweepGeneration?: number;
}

/**
 * P4/P5: Auto Goal continuation.
 * GUARANTEE: Uses persisted handback and intent facts; declares runtime provenance.
 */
export async function dispatchAutoGoalContinuation(options: DispatchAutoGoalOptions): Promise<boolean> {
  const { projectKey, project, ownSessions, inFlight, liveRuns = {} } = options;
  const autoGoalSession = ownSessions.find(
    (s) => s.goalObjective && s.goalStatus === "active" && !s.running && !s.waiting,
  );
  if (!autoGoalSession || !autoGoalSession.goalObjective) return false;

  const autoGoalState = useZaicodeAutoGoal.getState();
  const autoGoalOn = options.autoGoalOn ?? zaicodeAutoGoalEnabled(autoGoalState, projectKey);
  const halted = options.halted ?? useZaicodeRetryLedger.getState().halted;

  const intentId = zaicodeGoalIntentId(projectKey, autoGoalSession.sessionId, autoGoalSession.goalObjective);
  // T-557: the wall is keyed to the goal's published disposition, never to the
  // tasks-index activity stamp this turn advances by itself.
  const handbackState = {
    objective: autoGoalSession.goalObjective,
    revision: zaicodeGoalHandbackRevision(autoGoalSession.goalStatus),
  };
  const facts = {
    autoGoalOn,
    halted,
    projectDisabled: project.disabled,
    running: autoGoalSession.running,
    waiting: autoGoalSession.waiting,
    failed: autoGoalSession.failed,
    goalOpen: autoGoalSession.goalStatus === "active",
    handbackStands: zaicodeGoalHandbackStands(intentId, handbackState),
    sawRunning: zaicodeGoalSawRunning(intentId),
    restored: zaicodeGoalRestoredOpportunity(intentId),
    pending: false,
  };

  const allowed = zaicodeGoalContinuationAllowed(facts);
  if (!allowed.allowed) {
    const handback = zaicodeGoalHandbackKind({
      goalStatus: autoGoalSession.goalStatus,
      outcome: undefined,
    });
    const goalStoppedTheSend = autoGoalOn && !halted && !project.disabled &&
      !autoGoalSession.running && !autoGoalSession.waiting && !autoGoalSession.failed;
    if (handback && goalStoppedTheSend) {
      noteZaicodeGoalHandback(intentId, { kind: handback, ...handbackState });
    }
    return false;
  }

  const handle = options.handle ?? zaicodeContinueHandleFor({
    key: projectKey,
    path: project.path,
    ...(project.identity ? { identity: project.identity } : {}),
  });
  if (!handle) return false;

  const claim = claimZaicodeGoalContinuation(
    intentId,
    Date.now(),
    zaicodeGoalContinuationLimitFor(projectKey, autoGoalSession.sessionId),
  );
  if (!claim.claimed) return false;

  spendZaicodeGoalSawRunning(intentId);

  const command: ZaicodeContinueCommand = project.hasSaipen
    ? { kind: "text", text: "cc" }
    : { kind: "goal", objective: autoGoalSession.goalObjective };

  const canDispatch = (): boolean => {
    if (options.signal?.aborted) return false;
    const latest = useZaicodeSessionBriefs.getState().sessions.find((s) => s.sessionId === autoGoalSession.sessionId);
    return Boolean(
      latest &&
      !liveRuns[autoGoalSession.sessionId] &&
      latest.goalObjective === autoGoalSession.goalObjective &&
      latest.goalStatus === "active" &&
      !latest.running &&
      !latest.waiting,
    );
  };

  const commandId = `auto-goal:${intentId}:${autoGoalSession.updatedAt}`;
  inFlight.add(autoGoalSession.sessionId);
  const admission = await admitHostExecutionLease(projectKey, autoGoalSession.sessionId, commandId, options.sweepGeneration ?? 0);
  if (!admission) {
    inFlight.delete(autoGoalSession.sessionId);
    return false;
  }
  let sent = false;
  try {
    await handle.send(autoGoalSession.sessionId, command, {
      idleOnly: true,
      commandId,
      inputProvenance: {
        origin: "agent_runtime",
        source: "goal_autocontinuation",
        originalUserIntentId: intentId,
        goalIntentId: intentId,
        producerId: "zaicode-background-supervisor",
      },
      canDispatch,
    });
    sent = true;
    await admission.accepted();
    return true;
  } catch (error) {
    failZaicodeGoalContinuation(intentId);
    throw error;
  } finally {
    // A sent continuation keeps its Host-owned lease: ownership outlives the
    // dispatch acknowledgement and only the Host settles or expires it.
    if (!sent) await admission.release();
    inFlight.delete(autoGoalSession.sessionId);
  }
}

export const PROBE_SCHEDULE_STORAGE_KEY = "zaicode:recovery_probe_schedule";

export function getPersistedProbeTime(sessionId: string): number | null {
  try {
    const raw = localStorage.getItem(PROBE_SCHEDULE_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, number>;
    return typeof map[sessionId] === "number" ? map[sessionId] : null;
  } catch {
    return null;
  }
}

export function setPersistedProbeTime(sessionId: string, nextAt: number): void {
  try {
    const raw = localStorage.getItem(PROBE_SCHEDULE_STORAGE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, number>) : {};
    map[sessionId] = nextAt;
    localStorage.setItem(PROBE_SCHEDULE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function clearPersistedProbeTime(sessionId: string): void {
  try {
    const raw = localStorage.getItem(PROBE_SCHEDULE_STORAGE_KEY);
    if (!raw) return;
    const map = JSON.parse(raw) as Record<string, number>;
    delete map[sessionId];
    localStorage.setItem(PROBE_SCHEDULE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

export function resolveAuthoritativeProbeTime(sessionId: string, cooldownDurationMs: number, now: number): number {
  const existing = getPersistedProbeTime(sessionId);
  if (existing && existing > now) {
    return existing;
  }
  const nextAt = now + cooldownDurationMs;
  setPersistedProbeTime(sessionId, nextAt);
  return nextAt;
}

/**
 * T-505 / SRC-358 Section 3 & Section 9: Headless probe scheduling.
 * Schedules an authoritative probe directly from classified failure or route cooldown,
 * without requiring any React widget to mount. Deduplicates across sessions sharing the same route.
 */
export function scheduleHeadlessProviderProbe(
  session: ZaicodeSessionBrief,
  now: number,
  allBriefs?: readonly ZaicodeSessionBrief[],
): number {
  const route = resolveSessionRouteIdentity(session);
  if (route) {
    const health = getRouteHealth(route, now);
    const outcome = getPersistedProbeOutcome(session.sessionId);
    const failureAt = session.failure?.at ?? 0;
    // Section 7: Stale failure recovery gate: if route is already HEALTHY from an evidence point newer
    // than this failure and quota wall is clear, or current failure episode was already probed successfully, suppress probe
    const healthIsNewerThanFailure =
      health.state === "HEALTHY" &&
      health.lastSuccessAt !== undefined &&
      health.lastSuccessAt >= failureAt &&
      !isZaicodeQuotaWall(session.sessionId);
    const probeOutcomeIsNewerThanFailure = outcome?.success === true && outcome.at >= failureAt;
    if (healthIsNewerThanFailure || probeOutcomeIsNewerThanFailure) {
      clearPersistedProbeTime(session.sessionId);
      return 0;
    }
  }

  const existing = getPersistedProbeTime(session.sessionId);
  if (existing && existing > now) {
    return existing;
  }

  let nextAt = now + 60_000;

  if (route) {
    const health = getRouteHealth(route, now);
    if (health.cooldownUntil && health.cooldownUntil > now) {
      nextAt = health.cooldownUntil;
    } else if (allBriefs) {
      // Deduplicate schedules for multiple sessions sharing one exhausted route
      const targetRouteKey = buildRouteKey(route);
      for (const other of allBriefs) {
        if (other.sessionId === session.sessionId) continue;
        const otherRoute = resolveSessionRouteIdentity(other);
        if (otherRoute && buildRouteKey(otherRoute) === targetRouteKey) {
          const otherProbeAt = getPersistedProbeTime(other.sessionId);
          if (otherProbeAt && otherProbeAt > now) {
            nextAt = otherProbeAt;
            break;
          }
        }
      }
    }
  }

  setPersistedProbeTime(session.sessionId, nextAt);
  return nextAt;
}

export const PROBE_OUTCOME_STORAGE_KEY = "zaicode:recovery_probe_outcome";

export interface ZaicodeProbeOutcome {
  at: number;
  success: boolean;
  state?: string;
  error?: string;
}

export function getPersistedProbeOutcome(sessionId: string): ZaicodeProbeOutcome | null {
  try {
    const raw = localStorage.getItem(PROBE_OUTCOME_STORAGE_KEY);
    if (!raw) return null;
    const outcomes = JSON.parse(raw) as Record<string, ZaicodeProbeOutcome>;
    return outcomes[sessionId] ?? null;
  } catch {
    return null;
  }
}

export function setPersistedProbeOutcome(sessionId: string, outcome: ZaicodeProbeOutcome): void {
  try {
    const raw = localStorage.getItem(PROBE_OUTCOME_STORAGE_KEY);
    const outcomes = raw ? (JSON.parse(raw) as Record<string, ZaicodeProbeOutcome>) : {};
    outcomes[sessionId] = outcome;
    localStorage.setItem(PROBE_OUTCOME_STORAGE_KEY, JSON.stringify(outcomes));
  } catch {
    // ignore
  }
}

export function clearPersistedProbeOutcome(sessionId: string): void {
  try {
    const raw = localStorage.getItem(PROBE_OUTCOME_STORAGE_KEY);
    if (!raw) return;
    const outcomes = JSON.parse(raw) as Record<string, ZaicodeProbeOutcome>;
    delete outcomes[sessionId];
    localStorage.setItem(PROBE_OUTCOME_STORAGE_KEY, JSON.stringify(outcomes));
  } catch {
    // ignore
  }
}

export function resolveSessionRouteIdentity(
  session: ZaicodeSessionBrief,
  options?: { connectionId?: string; accountId?: string; routerUrl?: string; routerInstanceId?: string },
): RouteIdentity | null {
  const providerId = session.failure?.providerId;
  const modelId = session.failure?.modelId;
  const connectionId =
    session.failure?.connectionId ??
    session.failure?.accountId ??
    options?.connectionId ??
    options?.accountId;
  const routerUrl = session.failure?.routerUrl ?? options?.routerUrl;
  const routerInstanceId = session.failure?.routerInstanceId ?? options?.routerInstanceId;
  if (providerId && modelId) {
    return {
      comboId: providerId,
      modelId,
      ...(connectionId ? { connectionId } : {}),
      ...(routerUrl ? { routerUrl } : {}),
      ...(routerInstanceId ? { routerInstanceId } : {}),
    };
  }
  if (session.model) {
    const parsed = parseModelPickerValue(session.model);
    if (parsed.providerId && parsed.modelId) {
      return {
        comboId: parsed.providerId,
        modelId: parsed.modelId,
        ...(connectionId ? { connectionId } : {}),
        ...(routerUrl ? { routerUrl } : {}),
        ...(routerInstanceId ? { routerInstanceId } : {}),
      };
    }
  }
  return null;
}

const routeProbeGenerations = new Map<string, number>();

export async function executeZaicodeProviderProbe(
  session: ZaicodeSessionBrief,
  project: { path: string; identity?: string },
  now: number,
  options?: {
    testConnectivity?: (input: {
      workspacePath: string;
      workspaceIdentity?: string;
      providerId: string;
      modelId: string;
      signal?: AbortSignal;
    }) => Promise<{ success: boolean; error?: { code?: string; message?: string } }>;
    allBriefs?: readonly ZaicodeSessionBrief[];
    signal?: AbortSignal;
    sweepGeneration?: number;
  },
): Promise<boolean> {
  const route = resolveSessionRouteIdentity(session);
  if (!route) return false;

  const targetRouteKey = buildRouteKey(route);

  if (
    options?.signal?.aborted ||
    (options?.sweepGeneration !== undefined && options.sweepGeneration !== supervisorSweepGeneration)
  ) {
    logger.warn("[zaicode] background supervisor probe aborted before dispatch", {
      sessionId: session.sessionId,
      route,
    });
    return false;
  }

  const health = getRouteHealth(route, now);
  if (health.state === "COOLDOWN") {
    return false;
  }
  if (health.state === "QUARANTINED" || health.state === "PERMANENTLY_INVALID") {
    setPersistedProbeOutcome(session.sessionId, {
      at: now,
      success: false,
      state: health.state,
      error: health.quarantineReason || `Route is ${health.state}`,
    });
    return false;
  }

  const probeToken = `${targetRouteKey}:${now}:${Math.random().toString(36).slice(2, 8)}`;
  let acquiredHalfOpen = false;
  if (health.state === "HALF_OPEN") {
    if (!permitHalfOpenProbe(route, probeToken)) {
      return false;
    }
    acquiredHalfOpen = true;
  }

  // Probe generation incremented ONLY after successfully acquiring probe ownership
  const routeProbeGen = (routeProbeGenerations.get(targetRouteKey) ?? 0) + 1;
  routeProbeGenerations.set(targetRouteKey, routeProbeGen);

  let probeResult: { success: boolean; error?: { code?: string; message?: string } } | null = null;
  let exceptionCaught: unknown = null;

  try {
    if (options?.testConnectivity) {
      probeResult = await options.testConnectivity({
        workspacePath: project.path,
        ...(project.identity ? { workspaceIdentity: project.identity } : {}),
        providerId: route.comboId,
        modelId: route.modelId,
        signal: options?.signal,
      });
    } else {
      const services = readZaicodeLocalServices();
      if (services?.providerSettingsService?.testModelConnectivity) {
        if (options?.signal?.aborted) {
          throw (options.signal as { reason?: unknown }).reason ?? new Error("Probe aborted");
        }
        const probePromise = services.providerSettingsService.testModelConnectivity({
          workspacePath: project.path,
          ...(project.identity ? { workspaceIdentity: project.identity } : {}),
          providerId: route.comboId,
          modelId: route.modelId,
        });
        if (options?.signal) {
          probeResult = await new Promise<{ success: boolean; error?: { code?: string; message?: string } }>((resolve, reject) => {
            const sig = options.signal!;
            const onAbort = () => {
              sig.removeEventListener("abort", onAbort);
              reject((sig as { reason?: unknown }).reason ?? new Error("Probe aborted"));
            };
            sig.addEventListener("abort", onAbort, { once: true });
            probePromise.then(
              (res) => {
                sig.removeEventListener("abort", onAbort);
                resolve(res);
              },
              (err) => {
                sig.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          });
        } else {
          probeResult = await probePromise;
        }
      }
    }
  } catch (error) {
    exceptionCaught = error;
    probeResult = {
      success: false,
      error: {
        code: "PROBE_EXCEPTION",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const isStale = routeProbeGenerations.get(targetRouteKey) !== routeProbeGen;
  if (
    options?.signal?.aborted ||
    isStale ||
    (options?.sweepGeneration !== undefined && options.sweepGeneration !== supervisorSweepGeneration)
  ) {
    if (acquiredHalfOpen) {
      relinquishHalfOpenProbe(route, undefined, Date.now(), probeToken);
    }
    logger.warn("[zaicode] background supervisor probe outcome discarded due to sweep cancellation/generation fence", {
      sessionId: session.sessionId,
      route,
      sweepGeneration: options?.sweepGeneration,
      currentGeneration: supervisorSweepGeneration,
      isStale,
    });
    return false;
  }

  const matchingSessions = options?.allBriefs?.filter((s) => {
    const r = resolveSessionRouteIdentity(s);
    return r && buildRouteKey(r) === targetRouteKey;
  }) ?? [session];

  if (probeResult?.success) {
    const settleNow = Date.now();
    recordRouteSuccess(route, settleNow);
    for (const s of matchingSessions) {
      clearPersistedProbeTime(s.sessionId);
      clearZaicodeQuotaWall(s.sessionId);
      setPersistedProbeOutcome(s.sessionId, {
        at: settleNow,
        success: true,
        state: "HEALTHY",
      });
    }
    logger.info("[zaicode] background supervisor probe succeeded: verified route health and cleared quota wall", {
      sessionId: session.sessionId,
      route,
      matchingSessionsCount: matchingSessions.length,
    });
    return true;
  }

  const errorCode = probeResult?.error?.code ?? (exceptionCaught ? "PROBE_EXCEPTION" : "PROBE_FAILED");
  const errorMessage = probeResult?.error?.message ?? (exceptionCaught instanceof Error ? exceptionCaught.message : "Connectivity check returned unverified");

  const failureNow = Date.now();
  recordRouteFailure(
    route,
    {
      code: errorCode,
      message: errorMessage,
    },
    failureNow,
  );
  const nextHealth = getRouteHealth(route, failureNow);
  const nextProbeTime = nextHealth.cooldownUntil ?? (failureNow + 60_000);
  for (const s of matchingSessions) {
    setPersistedProbeTime(s.sessionId, nextProbeTime);
    setPersistedProbeOutcome(s.sessionId, {
      at: failureNow,
      success: false,
      state: nextHealth.state,
      error: errorMessage,
    });
  }
  logger.warn("[zaicode] background supervisor probe failed: preserved quota wall and released HALF_OPEN", {
    sessionId: session.sessionId,
    route,
    state: nextHealth.state,
    error: errorMessage,
  });
  return false;
}

/**
 * Section 11: Consistent status projection for each session.
 * Eliminates "dead air" during provider outages, waiting, and cooldown periods.
 */
export function getZaicodeRecoveryStatus(
  brief: ZaicodeSessionBrief,
  options?: {
    retryLedger?: Record<string, ZaicodePendingRetry>;
    now?: number;
    routerUrl?: string;
  },
): {
  status: ZaicodeSessionRecoveryStatus;
  /** For logs and tests; the screen reads `why`. */
  reason?: string;
  why?: ZaicodeRecoveryReason;
  attempt?: number;
  lastFailedRoute?: string;
  selectedRoute?: string;
  nextAttemptTime?: number;
  nextProbeTime?: number;
  retryOwner?: string;
  workIdentity?: string;
} {
  const now = options?.now ?? Date.now();
  const ledgerEntry = options?.retryLedger?.[brief.sessionId] ?? useZaicodeRetryLedger.getState().pending[brief.sessionId];

  if (brief.running) {
    return { status: "RUNNING", workIdentity: brief.goalObjective ?? undefined };
  }
  if (zaicodeRecoveryClaimed(brief.sessionId, brief.updatedAt)) {
    return { status: "RECOVERING", workIdentity: brief.goalObjective ?? undefined };
  }
  if (brief.manuallyStopped || isZaicodeAutoRetryStoppedForSession(brief.sessionId)) {
    return { status: "STOPPED_BY_USER", reason: "Stopped by operator", why: zaicodeRecoveryReason("stopped"), workIdentity: brief.goalObjective ?? undefined };
  }
  if (brief.waiting) {
    const isAuth = Boolean(
      brief.failure &&
      isAuthorizationRefusal(brief.failure.code, brief.failure.reason),
    );
    return {
      status: isAuth ? "WAITING_AUTHORIZATION" : "WAITING_USER",
      reason: isAuth ? "Policy or authorization refusal" : "Waiting for user input",
      why: zaicodeRecoveryReason(isAuth ? "authorization" : "userInput"),
      workIdentity: brief.goalObjective ?? undefined,
    };
  }

  if (brief.failed) {
    const plan = planZaicodeReplayRecovery(brief);
    if (plan?.action === "block") {
      // A refused key is the provider's 401: the request was fine, the sign-in is not.
      const keyRefused = plan.rejected === true && brief.failure?.reason === "auth_failed";
      const status: ZaicodeSessionRecoveryStatus = keyRefused
        ? "WAITING_AUTHORIZATION"
        : plan.decision === "BLOCK_UNSAFE_WHOLE_TURN_REPLAY"
          ? "BLOCKED_UNSAFE_REPLAY"
          : plan.decision === "BLOCK_UNKNOWN_OUTCOME"
            ? "BLOCKED_UNKNOWN_OUTCOME"
            : plan.decision === "BLOCK_AUTHORIZATION"
              ? "WAITING_AUTHORIZATION"
              : "BLOCKED_UNSAFE_REPLAY";
      return {
        status,
        reason: plan.why,
        why: keyRefused
          ? zaicodeRecoveryReason("authorization")
          : zaicodeRecoveryReasonOf(plan.decision, plan.rejected),
        lastFailedRoute: brief.model ?? undefined,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }
    if (plan?.action === "wait") {
      const isQuota = isZaicodeQuotaWall(brief.sessionId);
      return {
        status: isQuota ? "WAITING_QUOTA_RESET" : "WAITING_PROVIDER",
        reason: plan.why,
        why: zaicodeRecoveryReasonOf(plan.decision),
        lastFailedRoute: brief.model ?? undefined,
        nextProbeTime: ledgerEntry?.nextAt ?? now + 120_000,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }

    // With the retry switched off nothing follows by itself, and nothing here may promise it.
    if (zaicodeRecoveryHold(brief, now)) {
      return { status: "DONE", workIdentity: brief.goalObjective ?? undefined };
    }
    if (isZaicodeNoRoute(brief.sessionId, brief.updatedAt)) {
      return {
        status: "WAITING_ROUTE",
        reason: "No connected model can take this request",
        why: zaicodeRecoveryReason("noRoute"),
        lastFailedRoute: brief.model ?? undefined,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }

    // Recoverable failure
    const attempts = zaicodeAutoRetryAttempts(brief.sessionId);
    const prefs = useZaicodeUiPrefs.getState();
    const limit = zaicodeRetryLimit(prefs.autoRetryMaxAttempts);

    // If route attempts are exhausted, check for fallback model
    if (attempts >= limit && brief.goalStatus === "active") {
      const fallback = pickZaicodeFallbackModel(null, brief.model ?? undefined, now);
      if (fallback) {
        return {
          status: "SWITCHING_ROUTE",
          reason: `Route ${brief.model ?? "current"} exhausted attempt budget (${attempts}/${limit}); switching route`,
          why: zaicodeRecoveryReason("attempts", { attempts, limit }),
          lastFailedRoute: brief.model ?? undefined,
          selectedRoute: `${fallback.providerId}/${fallback.modelId}`,
          workIdentity: brief.goalObjective ?? undefined,
        };
      }
      return {
        status: "WAITING_PROVIDER",
        reason: `Route attempt budget exhausted (${attempts}/${limit}); waiting for provider recovery`,
        why: zaicodeRecoveryReason("attempts", { attempts, limit }),
        lastFailedRoute: brief.model ?? undefined,
        nextProbeTime: now + 120_000,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }

    if (ledgerEntry) {
      return {
        status: "WAITING_RETRY",
        reason: ledgerEntry.reason ?? "Scheduled retry",
        why: zaicodeRecoveryReason("scheduled"),
        attempt: ledgerEntry.attempt,
        lastFailedRoute: brief.model ?? undefined,
        nextAttemptTime: ledgerEntry.nextAt,
        retryOwner: ledgerEntry.source,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }
  }

  if (brief.crashCut || brief.interrupted) {
    if (ledgerEntry) {
      return {
        status: "WAITING_RETRY",
        reason: "Cutoff recovery scheduled",
        why: zaicodeRecoveryReason("cutoff"),
        attempt: ledgerEntry.attempt,
        nextAttemptTime: ledgerEntry.nextAt,
        retryOwner: ledgerEntry.source,
        workIdentity: brief.goalObjective ?? undefined,
      };
    }
  }

  // T-505 R28: An active Auto Goal or queued session has unfinished canonical work;
  // do not project false DONE merely because the model is not currently executing.
  if (brief.goalStatus === "active" && !brief.manuallyStopped) {
    return {
      status: "RECOVERING",
      reason: "Auto Goal active; awaiting turn continuation",
      why: zaicodeRecoveryReason("goal"),
      workIdentity: brief.goalObjective ?? undefined,
    };
  }

  if (brief.queue && brief.queue.itemCount > 0 && !brief.manuallyStopped) {
    return {
      status: "RECOVERING",
      reason: `Queue has ${brief.queue.itemCount} pending item(s)`,
      why: zaicodeRecoveryReason("queue", { count: brief.queue.itemCount }),
      workIdentity: brief.goalObjective ?? undefined,
    };
  }

  return { status: "DONE", workIdentity: brief.goalObjective ?? undefined };
}

// Durable supervisor in-flight state across React remounts
const globalSupervisorInFlight = new Set<string>();
let globalSupervisorSweeping = false;

/**
 * Background supervisor mount. One per window.
 * Coordinates all automatic dispatches through a single priority-ordered sweep.
 */
export function useZaicodeBackgroundSupervisor(): void {
  const fileService = useOptionalBaseWorkspaceServices()?.fileService;

  useEffect(() => zaicodeHostExecutionLeaseBridge()?.onHostExecutionLeaseChanged?.(acceptHostExecutionLeaseChange), []);

  useEffect(() => {
    if (!fileService) return;

    const sweep = async () => {
      if (globalSupervisorSweeping) return;
      if (isZaicodeCleanupInProgress()) return;

      const retryLedger = useZaicodeRetryLedger.getState();
      if (retryLedger.halted) return;

      globalSupervisorSweeping = true;
      try {
        const briefs = useZaicodeSessionBriefs.getState().sessions;
        const homeRows = useZaicodeHomeProjects.getState().rows;
        const autoGoalState = useZaicodeAutoGoal.getState();
        const liveRuns = useZaicodeLiveRuns.getState().runs;
        forgetSettledZaicodeFailures(briefs);

        const projectKeysFiltered = Object.keys(homeRows).filter((k) => !homeRows[k]?.disabled);

        for (const projectKey of projectKeysFiltered) {
          try {
            const project = homeRows[projectKey];
            if (!project || project.disabled) continue;

            if (isHostExecutionInFlight(projectKey)) {
              logger.warn("[zaicode] background supervisor: host execution still in flight for project; isolating", {
                projectKey,
              });
              continue;
            }

            const nowTime = Date.now();
            const existingLease = globalProjectsInFlightLeases.get(projectKey);
            if (existingLease) {
              if (nowTime - existingLease.acquiredAt < PROJECT_SWEEP_TIMEOUT_MS) {
                logger.warn("[zaicode] background supervisor: prior sweep still in flight for project; isolating", {
                  projectKey,
                });
                continue;
              }
              // Watchdog recovery from hung prior sweep: bounded recovery, does not starve project forever
              logger.warn("[zaicode] background supervisor: recovering timed out / abandoned project sweep lease", {
                projectKey,
                hungDurationMs: nowTime - existingLease.acquiredAt,
              });
              try {
                existingLease.controller?.abort(new Error("Project sweep watchdog timeout"));
              } catch {
                // ignore
              }
              globalProjectsInFlightLeases.delete(projectKey);
            }

            const sweepGen = ++supervisorSweepGeneration;
            const sweepController = typeof AbortController !== "undefined" ? new AbortController() : undefined;
            globalProjectsInFlightLeases.set(projectKey, {
              acquiredAt: nowTime,
              generation: sweepGen,
              controller: sweepController,
            });

            const projectSweep = async () => {
              try {
                if (sweepController?.signal.aborted) return;
                const autoGoalOn = zaicodeAutoGoalEnabled(autoGoalState, projectKey);
                const ownSessions = briefs.filter((s) => s.projectKey === projectKey);
                // T-565: discover OUTBOX from a Host-owned read model driven by
                // this sweep -- no mounted ChatPromptEditor, no visibility gate.
                let outbox: ZaicodeSubOutboxSnapshot | null = null;
                try {
                  const model = acquireHostOutboxReadModel(project.path, fileService, globalThis, project.identity);
                  outbox = await model.readOnce();
                } catch (error) {
                  logger.warn("[zaicode] background supervisor: host OUTBOX read failed", {
                    projectKey,
                    error,
                  });
                }

                // Verified Probe execution: check if any session in cooldown has reached its scheduled probe time.
                // If a failed session lacks a scheduled probe, schedule it headlessly without requiring component mount.
                const now = Date.now();
                for (const session of ownSessions) {
                  const isQuotaOrCooldown =
                    isZaicodeQuotaWall(session.sessionId) ||
                    session.failure?.providerFailureClass === "quota" ||
                    (session.failure &&
                      /quota|rate_?limit|429/i.test(`${session.failure.code} ${session.failure.reason ?? ""}`));

                  if (isQuotaOrCooldown) {
                    const route = resolveSessionRouteIdentity(session);
                    const health = route ? getRouteHealth(route, now) : null;
                    const outcome = getPersistedProbeOutcome(session.sessionId);
                    const failureAt = session.failure?.at ?? 0;
                    const failureAlreadySettled =
                      (health?.state === "HEALTHY" &&
                        health.lastSuccessAt !== undefined &&
                        health.lastSuccessAt >= failureAt &&
                        !isZaicodeQuotaWall(session.sessionId)) ||
                      (outcome?.success === true && outcome.at >= failureAt);

                    if (!failureAlreadySettled) {
                      let probeAt = getPersistedProbeTime(session.sessionId);
                      if (!probeAt) {
                        probeAt = scheduleHeadlessProviderProbe(session, now, briefs);
                      }
                      if (probeAt && probeAt > 0 && now >= probeAt) {
                        await executeZaicodeProviderProbe(session, project, now, {
                          allBriefs: briefs,
                          signal: sweepController?.signal,
                          sweepGeneration: sweepGen,
                        });
                      }
                    } else {
                      clearPersistedProbeTime(session.sessionId);
                    }
                  }
                }

                const classification = classifyZaicodeProjectIdle(
                  projectKey,
                  briefs,
                  project.disabled,
                  autoGoalOn,
                  retryLedger.halted,
                  outbox,
                );

                // P0/P1: Primary work running or waiting
                if (classification.hasExecutablePrimaryWork && classification.state !== "PRIMARY_READY_TO_CONTINUE") {
                  return;
                }

                // P2: Recover MAIN work (failed/cutoff, not auto goal)
                if (classification.state === "PRIMARY_READY_TO_CONTINUE" && !classification.autoGoalEligible) {
                  const recoverableSession = findZaicodeRecoverableSession(ownSessions);
                  if (
                    recoverableSession &&
                    !globalSupervisorInFlight.has(recoverableSession.sessionId) &&
                    recoveryTurnHasCome(recoverableSession, now)
                  ) {
                    await dispatchBackgroundRecovery({
                      brief: recoverableSession,
                      projectKey,
                      project,
                      allBriefs: briefs,
                      inFlight: globalSupervisorInFlight,
                      liveRuns,
                      signal: sweepController?.signal,
                      sweepGeneration: sweepGen,
                    });
                  }
                  return;
                }

                // P3: Queue retry
                if (classification.queueReady) {
                  await dispatchQueueRetry({
                    projectKey,
                    project,
                    allBriefs: briefs,
                    ownSessions,
                    inFlight: globalSupervisorInFlight,
                    liveRuns,
                    halted: retryLedger.halted,
                    signal: sweepController?.signal,
                    sweepGeneration: sweepGen,
                  });
                  return;
                }

                // P4/P5: Auto Goal continuation
                if (classification.autoGoalEligible) {
                  await dispatchAutoGoalContinuation({
                    projectKey,
                    project,
                    ownSessions,
                    inFlight: globalSupervisorInFlight,
                    autoGoalOn,
                    halted: retryLedger.halted,
                    liveRuns,
                    signal: sweepController?.signal,
                    sweepGeneration: sweepGen,
                  });
                  return;
                }

                // P6: SubSAIPEN collect. T-628: automatic collect has its own
                // persisted preference (default OFF, per-project override) and
                // is independent of Auto Goal / Auto Retry / AUTO continuation.
                // The context-menu COLLECT button stays the explicit route.
                const autoSettings = useZaicodeAuditStore.getState();
                const autoPolicy = resolveZaicodeAutoPolicy(autoSettings, projectKey);
                const collectAllowed = zaicodeCanDispatchCollect({
                  workspaceKey: projectKey,
                  smartMode: autoPolicy.smartMode,
                  autoCollect: autoPolicy.autoCollect,
                  manual: false,
                });
                if (classification.collectEligible === true && outbox && collectAllowed) {
                  await dispatchCollect({
                    projectKey,
                    project,
                    outbox,
                    mainSessionId: classification.mainSessionId,
                    signal: sweepController?.signal,
                    sweepGeneration: sweepGen,
                  });
                  return;
                }
              } finally {
                const active = globalProjectsInFlightLeases.get(projectKey);
                if (active && active.generation === sweepGen) {
                  globalProjectsInFlightLeases.delete(projectKey);
                }
              }
            };

            let timeoutId: ReturnType<typeof setTimeout> | undefined;
            const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
              timeoutId = setTimeout(() => resolve({ timedOut: true }), PROJECT_SWEEP_TIMEOUT_MS);
              timeoutId.unref?.();
            });

            try {
              const res = await Promise.race([projectSweep(), timeoutPromise]);
              if (res && typeof res === "object" && "timedOut" in res) {
                logger.warn("[zaicode] background supervisor: project sweep timed out; isolating and continuing", {
                  projectKey,
                  timeoutMs: PROJECT_SWEEP_TIMEOUT_MS,
                });
                try {
                  sweepController?.abort(new Error("Project sweep timeout"));
                } catch {
                  // ignore
                }
                const active = globalProjectsInFlightLeases.get(projectKey);
                if (active && active.generation === sweepGen) {
                  globalProjectsInFlightLeases.delete(projectKey);
                }
              }
            } finally {
              if (timeoutId) clearTimeout(timeoutId);
            }
          } catch (projectError) {
            logger.error("[zaicode] background supervisor: project error isolated", {
              projectKey,
              // An Error object crosses to the log file as "{}".
              error: projectError instanceof Error ? projectError.message : String(projectError),
            });
          }
        }
      } finally {
        globalSupervisorSweeping = false;
      }
    };

    // SRC-373/T-522: desktop autonomy must not depend on a renderer timer.
    // When the Host owns the sweep cadence the renderer only reacts to a due
    // tick; the interval remains solely for runtimes with no Host surface, and
    // the projection is identical so both paths run the same sweep.
    const hostSweep = (
      typeof window === "undefined"
        ? null
        : (window as {
            zcode?: {
              onHostSweepDue?: (callback: (payload: { tick: number }) => void) => () => void;
            };
          }).zcode
    );
    if (hostSweep && typeof hostSweep.onHostSweepDue === "function") {
      const unsubscribe = hostSweep.onHostSweepDue(() => {
        void sweep();
      });
      // One immediate sweep keeps startup behaviour; the cadence is the Host's.
      void sweep();
      return () => {
        unsubscribe();
      };
    }

    const interval = setInterval(sweep, 15000);
    sweep();

    return () => {
      clearInterval(interval);
    };
  }, [fileService]);
}
