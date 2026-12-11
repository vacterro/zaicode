/**
 * ZAICODE Host-owned retry episodes (SRC-372/T-520 P0-D).
 *
 * Retry timing lived in React effects: a `window.setTimeout` in the chat
 * AutoRetry hook and a 15 s `setInterval` sweep in the background supervisor.
 * A hidden, minimized, occluded or reloaded renderer therefore owned the
 * decision of when an autonomous retry happens, and background throttling could
 * stretch or drop it. This module is the shared vocabulary for the replacement:
 * the desktop main process stores the episode, its next deadline and its failure
 * classification durably, restores them after a reload or restart, and tells the
 * renderer when an episode is due. The renderer becomes a projection that
 * dispatches only after it claims the due episode through the Host.
 */

import { z } from "zod";

export const ZAICODE_HOST_RETRY_FAILURE_KINDS = [
  /** Transient transport/provider failure: retry with backoff. */
  "transient",
  /** Provider rate limit: `retryAfterMs` is authoritative. */
  "rate_limit",
  /** Quota exhausted: wait for the cooldown, never spam. */
  "quota",
  /** Permanent refusal (invalid request): never retried. */
  "permanent",
  /** Authorization problem: blocked until the operator acts. */
  "auth",
] as const;

export type ZaicodeHostRetryFailureKind = (typeof ZAICODE_HOST_RETRY_FAILURE_KINDS)[number];

export const ZAICODE_HOST_RETRY_STATUSES = [
  /** Waiting for `nextAt`. */
  "scheduled",
  /** A renderer claimed the due episode and is dispatching it. */
  "claimed",
  /** Terminal: the retry produced a result. */
  "settled",
  /** Terminal: user stop, AutoRetry off, or episode replaced. */
  "cancelled",
  /** Terminal: a permanent/auth failure; no further attempts. */
  "blocked",
] as const;

export type ZaicodeHostRetryStatus = (typeof ZAICODE_HOST_RETRY_STATUSES)[number];

export interface ZaicodeHostRetryEpisode {
  readonly episodeId: string;
  readonly projectKey: string;
  readonly sessionId: string;
  readonly commandId: string;
  /** Attempts already scheduled by the Host for this episode. */
  readonly attempts: number;
  /** Absolute deadline; the Host, not the renderer, owns it. */
  readonly nextAt: number;
  readonly reason: string;
  readonly failureKind: ZaicodeHostRetryFailureKind;
  readonly retryAfterMs: number | null;
  readonly maxAttempts: number;
  status: ZaicodeHostRetryStatus;
  /** The renderer that claimed the due episode, if any. */
  ownerId: string | null;
  readonly createdAt: number;
  updatedAt: number;
  readonly lastFailureAt: number;
}

export interface ZaicodeHostRetryScheduleResult {
  episode: ZaicodeHostRetryEpisode;
  /** True when this report only refreshed the deadline of the same episode. */
  repeated: boolean;
}

export const zaicodeHostRetryFailureKindSchema = z.enum(ZAICODE_HOST_RETRY_FAILURE_KINDS);

export const zaicodeHostRetryReportSchema = z.strictObject({
  projectKey: z.string().min(1),
  sessionId: z.string().min(1),
  commandId: z.string().min(1),
  reason: z.string().min(1),
  failureKind: zaicodeHostRetryFailureKindSchema,
  retryAfterMs: z.number().int().nonnegative().optional(),
  maxAttempts: z.number().int().positive().optional(),
  baseDelayMs: z.number().int().positive().optional(),
});

export type ZaicodeHostRetryReport = z.infer<typeof zaicodeHostRetryReportSchema>;

export const zaicodeHostRetryEpisodeSchema = z.strictObject({
  episodeId: z.string().min(1),
  projectKey: z.string().min(1),
  sessionId: z.string().min(1),
  commandId: z.string().min(1),
  attempts: z.number().int().nonnegative(),
  nextAt: z.number().nonnegative(),
  reason: z.string(),
  failureKind: zaicodeHostRetryFailureKindSchema,
  retryAfterMs: z.number().int().nonnegative().nullable(),
  maxAttempts: z.number().int().positive(),
  status: z.enum(ZAICODE_HOST_RETRY_STATUSES),
  ownerId: z.string().nullable(),
  createdAt: z.number().nonnegative(),
  updatedAt: z.number().nonnegative(),
  lastFailureAt: z.number().nonnegative(),
});

export interface ZaicodeHostRetryFile {
  schemaVersion: 1;
  hostGeneration: string;
  episodes: ZaicodeHostRetryEpisode[];
}

export const zaicodeHostRetryFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  hostGeneration: z.string().min(1),
  episodes: z.array(zaicodeHostRetryEpisodeSchema),
});

export const zaicodeHostRetryClaimSchema = z.strictObject({
  episodeId: z.string().min(1),
});

export type ZaicodeHostRetryClaim = z.infer<typeof zaicodeHostRetryClaimSchema>;

export const ZAICODE_HOST_RETRY_DEFAULT_MAX_ATTEMPTS = 8;
export const ZAICODE_HOST_RETRY_BASE_DELAY_MS = 15_000;
export const ZAICODE_HOST_RETRY_MAX_DELAY_MS = 5 * 60_000;

/** Bounded exponential backoff; a provider Retry-After can only lengthen it. */
export function resolveZaicodeHostRetryDelay(input: {
  attempts: number;
  failureKind: ZaicodeHostRetryFailureKind;
  retryAfterMs?: number | null;
  baseDelayMs?: number;
}): number {
  const base = input.baseDelayMs ?? ZAICODE_HOST_RETRY_BASE_DELAY_MS;
  if (input.failureKind === "quota") {
    const cooldown = Math.max(input.retryAfterMs ?? 0, ZAICODE_HOST_RETRY_MAX_DELAY_MS);
    return Math.min(cooldown, ZAICODE_HOST_RETRY_MAX_DELAY_MS);
  }
  const exponential = base * 2 ** Math.max(input.attempts - 1, 0);
  const bounded = Math.min(exponential, ZAICODE_HOST_RETRY_MAX_DELAY_MS);
  return Math.max(bounded, input.retryAfterMs ?? 0);
}

/** Episodes that never produce another attempt. */
export function isZaicodeHostRetryTerminal(episode: ZaicodeHostRetryEpisode): boolean {
  return (
    episode.status === "settled" || episode.status === "cancelled" || episode.status === "blocked"
  );
}
