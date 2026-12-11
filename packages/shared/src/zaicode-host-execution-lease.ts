/**
 * ZAICODE Host execution lease: the Host-owned admission contract.
 *
 * SRC-358/T-510: the renderer used to admit autonomous dispatches with a
 * localStorage read-modify-write, which is not atomic across renderer windows
 * and cannot refuse a competing owner. This module is the shared vocabulary for
 * the replacement: the desktop main process owns one durable record per
 * project/session, decides admission by compare-and-admit, and every mutation
 * after admission carries the lease id as its fencing token.
 *
 * `commandId` is the stable execution episode identity: a second request with
 * the same project, session and command id is the same logical execution, and a
 * request with a different command id is a competing owner.
 */

import { z } from "zod";

export const ZAICODE_HOST_EXECUTION_LEASE_STATES = [
  /** Admitted by the Host, no acceptance reported yet. */
  "attempted",
  /** The renderer reported that the Host accepted the dispatch. */
  "accepted",
  /** The Host itself reported live execution; expiry never overrides this. */
  "executing",
  /** The Host reported a terminal execution. */
  "terminal",
  /** A superseded or post-restart claim, kept as an audit fact. */
  "reconciled",
  /** Released by the owner before any Host execution started. */
  "released",
] as const;

export type ZaicodeHostExecutionLeaseState = (typeof ZAICODE_HOST_EXECUTION_LEASE_STATES)[number];

export const ZAICODE_HOST_EXECUTION_LEASE_OUTCOMES = [
  "ADMITTED",
  "IDEMPOTENT",
  "REFUSED_ACTIVE",
  "REFUSED_EXECUTING",
  "REFUSED_STALE_OWNER",
  "RELEASED",
  "RELEASE_DEFERRED",
  "SETTLED",
  "ALREADY_SETTLED",
  "UNKNOWN_LEASE",
  /**
   * The terminal execution was never bound to a lease of this Host
   * (`markExecuting` without an execution identity). Nothing is settled: an
   * unbound execution is not proof that any lease ran (SRC-373 / T-521).
   */
  "NO_MATCHING_EXECUTION",
  /**
   * The authoritative durable state is corrupt, unreadable or could not be
   * committed. Nothing is admitted in this outcome: fail closed, never fall
   * back to an empty in-memory authority (SRC-372/T-520 P0-A).
   */
  "REFUSED_STATE_UNAVAILABLE",
] as const;

export type ZaicodeHostExecutionLeaseOutcome = (typeof ZAICODE_HOST_EXECUTION_LEASE_OUTCOMES)[number];

/** A Host-owned admission record. Times are epoch milliseconds. */
export interface ZaicodeHostExecutionLease {
  readonly leaseId: string;
  readonly projectKey: string;
  readonly sessionId: string;
  readonly commandId: string;
  /** Monotonic sweep generation of the requesting supervisor. */
  readonly sweepGeneration: number;
  /** Fencing identity of the renderer that owns this lease. */
  readonly ownerId: string;
  /** Host process generation that admitted it; a new generation reconciles leftovers. */
  readonly hostGeneration: string;
  state: ZaicodeHostExecutionLeaseState;
  readonly revision: number;
  readonly requestedAt: number;
  acceptedAt: number | null;
  settledAt: number | null;
  expiresAt: number;
  readonly ttlMs: number;
  /** The owner asked to release while the Host was still executing. */
  releaseRequested: boolean;
  /**
   * Execution identity this lease was bound to when the Host reported live
   * execution. A terminal event may only settle a lease whose binding it can
   * prove; an unbound lease is never settled by an execution (SRC-373 / T-521).
   */
  executionId: string | null;
  executionFencingToken: string | null;
  executionOwnerId: string | null;
}

export const zaicodeHostExecutionLeaseAdmitRequestSchema = z.strictObject({
  projectKey: z.string().min(1),
  sessionId: z.string().min(1),
  commandId: z.string().min(1),
  sweepGeneration: z.number().int().nonnegative(),
  ttlMs: z.number().int().positive().optional(),
});

export type ZaicodeHostExecutionLeaseAdmitRequest = z.infer<
  typeof zaicodeHostExecutionLeaseAdmitRequestSchema
>;

export const zaicodeHostExecutionLeaseMutationRequestSchema = z.strictObject({
  leaseId: z.string().min(1),
  /**
   * Optional execution binding, so a producer that knows the executor's run id
   * can bind the attempt at `markExecuting` time. Absent means "no binding":
   * the lease is then never settled by an execution event.
   */
  executionId: z.string().min(1).optional(),
  fencingToken: z.string().min(1).optional(),
});

export type ZaicodeHostExecutionLeaseMutationRequest = z.infer<
  typeof zaicodeHostExecutionLeaseMutationRequestSchema
>;

/** The identity an execution must present to settle its own lease. */
export const zaicodeHostExecutionSettlementRequestSchema = z.strictObject({
  sessionId: z.string().min(1),
  executionId: z.string().min(1),
  ownerId: z.string().min(1),
  fencingToken: z.string().min(1),
  projectKey: z.string().min(1).optional(),
  leaseId: z.string().min(1).optional(),
});

export type ZaicodeHostExecutionSettlementRequest = z.infer<
  typeof zaicodeHostExecutionSettlementRequestSchema
>;

export const zaicodeHostExecutionLeaseSchema = z.strictObject({
  leaseId: z.string().min(1),
  projectKey: z.string().min(1),
  sessionId: z.string().min(1),
  commandId: z.string().min(1),
  sweepGeneration: z.number().int().nonnegative(),
  ownerId: z.string().min(1),
  hostGeneration: z.string().min(1),
  state: z.enum(ZAICODE_HOST_EXECUTION_LEASE_STATES),
  revision: z.number().int().nonnegative(),
  requestedAt: z.number().nonnegative(),
  acceptedAt: z.number().nonnegative().nullable(),
  settledAt: z.number().nonnegative().nullable(),
  expiresAt: z.number().nonnegative(),
  ttlMs: z.number().int().positive(),
  releaseRequested: z.boolean(),
  // Defaulted so a durable file written before the execution binding existed
  // still loads; an absent binding means the lease is never settled by an
  // execution event.
  executionId: z.string().min(1).nullable().default(null),
  executionFencingToken: z.string().min(1).nullable().default(null),
  executionOwnerId: z.string().min(1).nullable().default(null),
});

export interface ZaicodeHostExecutionLeaseResult {
  outcome: ZaicodeHostExecutionLeaseOutcome;
  lease: ZaicodeHostExecutionLease | null;
}

export const zaicodeHostExecutionLeaseResultSchema = z.strictObject({
  outcome: z.enum(ZAICODE_HOST_EXECUTION_LEASE_OUTCOMES),
  lease: zaicodeHostExecutionLeaseSchema.nullable(),
});

export interface ZaicodeHostExecutionLeaseFile {
  schemaVersion: 1;
  hostGeneration: string;
  leases: ZaicodeHostExecutionLease[];
}

export const zaicodeHostExecutionLeaseFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  hostGeneration: z.string().min(1),
  leases: z.array(zaicodeHostExecutionLeaseSchema),
});

/** Default admission window, kept equal to the renderer's sweep budget. */
export const ZAICODE_HOST_EXECUTION_LEASE_DEFAULT_TTL_MS = 60_000;

/**
 * Durable-state health of the Host lease authority. `absent` is a legitimate
 * first run; `unavailable` is corrupt, unreadable or uncommitted state and
 * blocks every admission until an explicit recovery quarantines it.
 */
export const ZAICODE_HOST_EXECUTION_LEASE_STATE_STATUSES = [
  "absent",
  "loaded",
  "unavailable",
] as const;

export type ZaicodeHostExecutionLeaseStateStatus =
  (typeof ZAICODE_HOST_EXECUTION_LEASE_STATE_STATUSES)[number];

export interface ZaicodeHostExecutionLeaseStateInfo {
  status: ZaicodeHostExecutionLeaseStateStatus;
  filePath: string;
  lastError: string | null;
  /** Where an explicit recovery moved unreadable state, if it did. */
  quarantinedFile: string | null;
}

/** An admitted lease is live; `executing` is live regardless of expiry. */
export function isZaicodeHostExecutionLeaseActive(lease: ZaicodeHostExecutionLease): boolean {
  return lease.state === "attempted" || lease.state === "accepted" || lease.state === "executing";
}
