/**
 * SRC-161:W2-002 — retry SAFETY has to outlive the renderer.
 *
 * A renderer reload (a crash, a dev reload, a reopened window) restarts the UI modules while the
 * host and its runtimes keep going. Every way the operator had of stopping the automatic senders
 * lived in module memory, so a reload silently re-armed all of them: "stop all", "stop this error",
 * the quota wall, and the per-session attempt budget came back as if nobody had ever said stop.
 * That is the SRC-082 hole again — knocking on an empty door with nowhere to turn it off — only
 * across a reload instead of across a session.
 *
 * These are safety facts, never preferences: machine-local runtime state, deliberately NOT part of
 * the Save All preference snapshot (a "stop" on this machine must not travel to another one, and a
 * profile must not resurrect it on a fresh install). Every entry is bounded, because this record is
 * read on every start.
 *
 * Ceiling: localStorage is the renderer's only durable channel here — the host has no endpoint for
 * this. A host-owned lease would be stronger (it would survive a profile wipe too); until such an
 * endpoint exists, this is what makes "I told it to stop" survive a reload.
 */

export const ZAICODE_RETRY_SAFETY_STORAGE_KEY = "zaicode-retry-safety-v1";

/** Attempts remembered per session across reloads. Bounded: the oldest sessions fall off. */
const ATTEMPT_LIMIT = 50;
/** Stopped-error keys, same ceiling as the live set. */
const STOPPED_LIMIT = 40;
/** Quota walls, same ceiling as the live map. */
const WALL_LIMIT = 200;
/** T-493: request-shaped failure records, one per session, bounded like the rest. */
const INVALID_REQUEST_LIMIT = 50;
/** T-517: live retry deadlines, one per session, bounded like the rest. */
const DEADLINE_LIMIT = 50;
/** T-517: consecutive never-left-the-client submit failures, one per session. */
const SUBMIT_FAILURE_LIMIT = 50;

export interface ZaicodeQueueRetryEpisode {
  sessionId: string;
  workspaceIdentity?: string;
  projectKey?: string;
  queueHeadId: string;
  episodeId?: string;
  attempts: number;
  lastReasonCode?: string | null;
  lastAttemptAt?: number;
  lastOutcome?: "pending" | "accepted" | "rejected" | "refused";
  retryEligible?: boolean;
  operatorStopped?: boolean;
}

export interface ZaicodeRetrySafetyRecord {
  /** The sidebar's stop-all: no automatic send goes out until the operator allows it again. */
  halted: boolean;
  /** Attempts already spent per session, so a reload does not hand out a fresh budget. */
  attempts: Record<string, number>;
  /** Error-paused queue resumes have a distinct budget, retained across renderer reload. */
  queueResumes: Record<string, number>;
  /** Explicit retry episodes for error-paused queue heads, retained across reload. */
  queueEpisodes?: Record<string, ZaicodeQueueRetryEpisode>;
  /** Errors the operator closed: their retry stays off after the reload. */
  stoppedErrors: string[];
  /** Session -> epoch ms of the quota wall, so a reload does not ask an exhausted account again. */
  quotaWalls: Record<string, number>;
  /**
   * T-487: one interrupted execution has exactly ONE admitted recovery owner.
   * Session -> the brief `updatedAt` (the episode) some owner already claimed, so
   * the continuous background watch and the startup crash resume never both send
   * for the same cut-off episode, and a renderer reload does not re-fire it.
   */
  recoveryClaims: Record<string, number>;
  /**
   * T-493 (handoff 2): bounded failure memory for request-shaped rejections. Keyed
   * by session, holding the request-shape fingerprint and the recovery decision
   * already spent, so the SAME rejected request is never resent unchanged for ever
   * and a renderer reload does not hand out a fresh budget. No request bodies here.
   */
  invalidRequests?: Record<string, ZaicodeInvalidRequestFailureRecord>;
  /**
   * T-517: the deadline a session's automatic retry is already waiting out, bound
   * to the error episode it belongs to. A countdown that lives only in a React
   * effect disappears the moment the pane unmounts, the tab switches or the window
   * reloads, and nothing re-arms it. This is the durable half of that deadline:
   * remounting the same episode resumes the remaining wait instead of restarting
   * it, and a deadline that has already passed is dropped rather than fired late.
   */
  retryDeadlines?: Record<string, ZaicodeRetryDeadline>;
  /**
   * T-517: submits that threw BEFORE a promise existed, so the request provably
   * never left this renderer. These are charged here rather than against
   * `attempts` (a dispatch budget must not be spent on sends that cost nothing to
   * repeat), but they still have to be bounded -- otherwise a surface that throws
   * on every call retries for ever with nothing ever counting against it.
   */
  submitFailures?: Record<string, number>;
}

/** T-517: one session's live automatic-retry deadline and the episode it belongs to. */
export interface ZaicodeRetryDeadline {
  /** Epoch ms the next automatic attempt is due. */
  at: number;
  /** The error episode this deadline belongs to; a different episode starts a new wait. */
  episode: string;
  /**
   * The wait this deadline was set from. A deadline is only resumed while the thing
   * that produced it still holds: when a fallback route becomes ready, or a
   * trustworthy Retry-After arrives, the basis of the wait changes and a new full
   * delay must start instead of resuming the stale one.
   */
  delay: number;
}

/** T-493: what one session's request-shaped failure memory holds. */
export interface ZaicodeInvalidRequestFailureRecord {
  /** Request-shape fingerprint (route + shape facts, never content). */
  fingerprint: string;
  rootCause: string;
  decision: string;
  attempts: number;
  lastOutcome: "pending" | "accepted" | "rejected" | "blocked";
  lastAttemptAt: number;
}

const EMPTY: ZaicodeRetrySafetyRecord = { halted: false, attempts: {}, queueResumes: {}, stoppedErrors: [], quotaWalls: {}, recoveryClaims: {}, invalidRequests: {}, retryDeadlines: {}, submitFailures: {} };

function bounded<T>(entries: [string, T][], limit: number): Record<string, T> {
  return Object.fromEntries(entries.slice(Math.max(0, entries.length - limit)));
}

export function readZaicodeRetrySafety(): ZaicodeRetrySafetyRecord {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(ZAICODE_RETRY_SAFETY_STORAGE_KEY);
  } catch {
    // Storage disabled (private mode, no window): the in-memory state is all there is.
    return { ...EMPTY };
  }
  if (!raw) return { ...EMPTY };
  try {
    const parsed = JSON.parse(raw) as Partial<ZaicodeRetrySafetyRecord>;
    const attempts = parsed.attempts && typeof parsed.attempts === "object" ? parsed.attempts : {};
    const queueResumes = parsed.queueResumes && typeof parsed.queueResumes === "object" ? parsed.queueResumes : {};
    const rawEpisodes = parsed.queueEpisodes && typeof parsed.queueEpisodes === "object" ? parsed.queueEpisodes : {};
    const queueEpisodes: Record<string, ZaicodeQueueRetryEpisode> = {};
    for (const [k, v] of Object.entries(rawEpisodes)) {
      if (v && typeof v === "object" && typeof (v as any).queueHeadId === "string" && typeof (v as any).attempts === "number") {
        queueEpisodes[k] = v as ZaicodeQueueRetryEpisode;
      }
    }
    const walls = parsed.quotaWalls && typeof parsed.quotaWalls === "object" ? parsed.quotaWalls : {};
    const claims = parsed.recoveryClaims && typeof parsed.recoveryClaims === "object" ? parsed.recoveryClaims : {};
    const rawInvalid = parsed.invalidRequests && typeof parsed.invalidRequests === "object" ? parsed.invalidRequests : {};
    const invalidRequests: Record<string, ZaicodeInvalidRequestFailureRecord> = {};
    for (const [k, v] of Object.entries(rawInvalid)) {
      const record = v as Partial<ZaicodeInvalidRequestFailureRecord> | null;
      if (
        record &&
        typeof record === "object" &&
        typeof record.fingerprint === "string" &&
        typeof record.attempts === "number" &&
        Number.isFinite(record.attempts)
      ) {
        invalidRequests[k] = {
          fingerprint: record.fingerprint,
          rootCause: typeof record.rootCause === "string" ? record.rootCause : "UNKNOWN_INVALID_REQUEST",
          decision: typeof record.decision === "string" ? record.decision : "BLOCK_UNKNOWN",
          attempts: record.attempts,
          lastOutcome: record.lastOutcome === "accepted" || record.lastOutcome === "rejected" || record.lastOutcome === "blocked" ? record.lastOutcome : "pending",
          lastAttemptAt: typeof record.lastAttemptAt === "number" && Number.isFinite(record.lastAttemptAt) ? record.lastAttemptAt : 0,
        };
      }
    }
    return {
      halted: parsed.halted === true,
      attempts: Object.fromEntries(
        Object.entries(attempts)
          .filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0)
          .slice(-ATTEMPT_LIMIT),
      ),
      queueResumes: Object.fromEntries(
        Object.entries(queueResumes)
          .filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0)
          .slice(-ATTEMPT_LIMIT),
      ),
      queueEpisodes: bounded(Object.entries(queueEpisodes), ATTEMPT_LIMIT),
      stoppedErrors: Array.isArray(parsed.stoppedErrors)
        ? parsed.stoppedErrors.filter((key): key is string => typeof key === "string" && key.length > 0).slice(-STOPPED_LIMIT)
        : [],
      quotaWalls: Object.fromEntries(
        Object.entries(walls)
          .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
          .slice(-WALL_LIMIT),
      ),
      recoveryClaims: Object.fromEntries(
        Object.entries(claims)
          .filter(([, value]) => typeof value === "number" && Number.isFinite(value))
          .slice(-ATTEMPT_LIMIT),
      ),
      invalidRequests: bounded(Object.entries(invalidRequests), INVALID_REQUEST_LIMIT),
      retryDeadlines: bounded(
        Object.entries(parsed.retryDeadlines && typeof parsed.retryDeadlines === "object" ? parsed.retryDeadlines : {}).filter(
          ([, value]) => value && typeof value === "object" && typeof (value as ZaicodeRetryDeadline).at === "number" && Number.isFinite((value as ZaicodeRetryDeadline).at) && typeof (value as ZaicodeRetryDeadline).episode === "string" && typeof (value as ZaicodeRetryDeadline).delay === "number",
        ) as [string, ZaicodeRetryDeadline][],
        DEADLINE_LIMIT,
      ),
      submitFailures: Object.fromEntries(
        Object.entries(parsed.submitFailures && typeof parsed.submitFailures === "object" ? parsed.submitFailures : {})
          .filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0)
          .slice(-SUBMIT_FAILURE_LIMIT),
      ),
    };
  } catch {
    // A record we cannot read is not a reason to fail: the safe reading is the empty one.
    return { ...EMPTY };
  }
}

let cache: ZaicodeRetrySafetyRecord | null = null;

/** The record as this renderer currently holds it (loaded once, then updated in place). */
export function currentZaicodeRetrySafety(): ZaicodeRetrySafetyRecord {
  cache ??= readZaicodeRetrySafety();
  return cache;
}

export function writeZaicodeRetrySafety(patch: Partial<ZaicodeRetrySafetyRecord>): void {
  const next: ZaicodeRetrySafetyRecord = { ...currentZaicodeRetrySafety(), ...patch };
  next.attempts = bounded(Object.entries(next.attempts), ATTEMPT_LIMIT);
  next.queueResumes = bounded(Object.entries(next.queueResumes), ATTEMPT_LIMIT);
  if (next.queueEpisodes) {
    next.queueEpisodes = bounded(Object.entries(next.queueEpisodes), ATTEMPT_LIMIT);
  }
  next.quotaWalls = bounded(Object.entries(next.quotaWalls), WALL_LIMIT);
  next.recoveryClaims = bounded(Object.entries(next.recoveryClaims ?? {}), ATTEMPT_LIMIT);
  next.invalidRequests = bounded(Object.entries(next.invalidRequests ?? {}), INVALID_REQUEST_LIMIT);
  next.retryDeadlines = bounded(Object.entries(next.retryDeadlines ?? {}), DEADLINE_LIMIT);
  next.submitFailures = Object.fromEntries(
    Object.entries(next.submitFailures ?? {})
      .filter(([, value]) => typeof value === "number" && Number.isFinite(value) && value > 0)
      .slice(-SUBMIT_FAILURE_LIMIT),
  );
  next.stoppedErrors = next.stoppedErrors.slice(-STOPPED_LIMIT);
  cache = next;
  try {
    localStorage.setItem(ZAICODE_RETRY_SAFETY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // The in-memory copy still holds for this renderer's lifetime.
  }
}

/** Forgets everything: the operator re-enabled the senders, or a test needs a clean sheet. */
export function clearZaicodeRetrySafety(): void {
  cache = { ...EMPTY, attempts: {}, queueResumes: {}, stoppedErrors: [], quotaWalls: {}, recoveryClaims: {}, invalidRequests: {}, retryDeadlines: {}, submitFailures: {} };
  try {
    localStorage.removeItem(ZAICODE_RETRY_SAFETY_STORAGE_KEY);
  } catch {
    // Nothing to remove.
  }
}

// ---------------------------------------------------------------- T-493 failure memory

/** Reads one session's request-shaped failure record, if it has one. */
export function zaicodeInvalidRequestFailure(
  sessionId: string,
): ZaicodeInvalidRequestFailureRecord | undefined {
  return currentZaicodeRetrySafety().invalidRequests?.[sessionId];
}

/**
 * Records one request-shaped failure attempt. A record for a DIFFERENT fingerprint
 * (a new request shape, or a new route) starts a fresh budget: an isolated
 * request-shape error must not poison the session for ever. Returns the stored
 * record, INCLUDING whether the budget for this exact fingerprint is exhausted.
 */
export function recordZaicodeInvalidRequestFailure(params: {
  sessionId: string;
  fingerprint: string;
  rootCause: string;
  decision: string;
  lastOutcome: ZaicodeInvalidRequestFailureRecord["lastOutcome"];
  maxAttempts: number;
}): { record: ZaicodeInvalidRequestFailureRecord; budgetExhausted: boolean } {
  const existing = currentZaicodeRetrySafety().invalidRequests?.[params.sessionId];
  const sameFingerprint = existing?.fingerprint === params.fingerprint;
  const attempts = sameFingerprint ? existing.attempts + 1 : 1;
  const record: ZaicodeInvalidRequestFailureRecord = {
    fingerprint: params.fingerprint,
    rootCause: params.rootCause,
    decision: params.decision,
    attempts,
    lastOutcome: params.lastOutcome,
    lastAttemptAt: Date.now(),
  };
  writeZaicodeRetrySafety({
    invalidRequests: { ...currentZaicodeRetrySafety().invalidRequests, [params.sessionId]: record },
  });
  return { record, budgetExhausted: attempts >= params.maxAttempts };
}

/** Forgets a session's failure memory (a clean finish, or a new validated request). */
export function clearZaicodeInvalidRequestFailure(sessionId: string): void {
  const current = currentZaicodeRetrySafety().invalidRequests ?? {};
  if (!(sessionId in current)) return;
  const { [sessionId]: _dropped, ...rest } = current;
  writeZaicodeRetrySafety({ invalidRequests: rest });
}

/**
 * T-487: exactly-once recovery ownership. A recovery claim is keyed by the
 * session AND the brief `updatedAt` of the cut-off episode it belongs to, so a
 * genuinely new interruption (a new episode) is a new claim while the same one
 * is never recovered twice -- by another owner, another window, or after a
 * renderer reload. Returns false when this episode is already claimed.
 */
export function claimZaicodeRecovery(sessionId: string, episodeUpdatedAt: number): boolean {
  if (!sessionId || episodeUpdatedAt === undefined || episodeUpdatedAt === null) return false;
  const claims = currentZaicodeRetrySafety().recoveryClaims ?? {};
  if (claims[sessionId] !== undefined && claims[sessionId] === episodeUpdatedAt) return false;
  writeZaicodeRetrySafety({ recoveryClaims: { ...claims, [sessionId]: episodeUpdatedAt } });
  return true;
}

/** True while some owner holds the recovery claim for this exact episode. */
export function zaicodeRecoveryClaimed(sessionId: string, episodeUpdatedAt: number): boolean {
  if (!sessionId || episodeUpdatedAt === undefined || episodeUpdatedAt === null) return false;
  const claimed = (currentZaicodeRetrySafety().recoveryClaims ?? {})[sessionId];
  return claimed !== undefined && claimed === episodeUpdatedAt;
}

/** Releases a claim (the attempt failed to dispatch, or the episode ended). */
export function releaseZaicodeRecovery(sessionId: string): void {
  const claims = currentZaicodeRetrySafety().recoveryClaims ?? {};
  if (!(sessionId in claims)) return;
  const { [sessionId]: _dropped, ...rest } = claims;
  writeZaicodeRetrySafety({ recoveryClaims: rest });
}

// ------------------------------------------------------- T-517 durable retry deadline

/**
 * Remembers when this session's next automatic attempt is due, and for which
 * error episode. Called when a countdown is armed and whenever it is re-armed,
 * so the pane that remounts (a tab switch, a reload, a reopened window) resumes
 * the same wait instead of inventing a fresh one.
 */
export function setZaicodeRetryDeadline(sessionId: string, at: number, episode: string, delay: number): void {
  if (!sessionId || !Number.isFinite(at) || !Number.isFinite(delay)) return;
  writeZaicodeRetrySafety({
    retryDeadlines: { ...(currentZaicodeRetrySafety().retryDeadlines ?? {}), [sessionId]: { at, episode, delay } },
  });
}

/**
 * The durable deadline for this session, but only while it belongs to the episode
 * being retried, was set from the wait now being computed, and has not already
 * elapsed. A deadline for another episode, one from a different wait, or one in the
 * past, is not a countdown to resume -- it is dropped so the caller waits out a
 * fresh, full delay rather than firing an attempt late or on a stale basis.
 */
export function readZaicodeRetryDeadline(sessionId: string, episode: string, delay: number): number | null {
  const entry = currentZaicodeRetrySafety().retryDeadlines?.[sessionId];
  if (!entry || entry.episode !== episode || entry.delay !== delay) return null;
  if (!(entry.at > Date.now())) return null;
  return entry.at;
}

/** Drops the deadline: the attempt went out, the operator stopped it, or the error moved on. */
export function clearZaicodeRetryDeadline(sessionId: string): void {
  const current = currentZaicodeRetrySafety().retryDeadlines ?? {};
  if (!(sessionId in current)) return;
  const { [sessionId]: _dropped, ...rest } = current;
  writeZaicodeRetrySafety({ retryDeadlines: rest });
}

/**
 * Charges one submit that provably never left the client and reports the running
 * total, so the caller stops re-arming when the surface throws for ever.
 */
export function bumpZaicodeSubmitFailure(sessionId: string): number {
  const current = currentZaicodeRetrySafety().submitFailures ?? {};
  const next = (current[sessionId] ?? 0) + 1;
  writeZaicodeRetrySafety({ submitFailures: { ...current, [sessionId]: next } });
  return next;
}

/** Forgets them: a submit finally produced a promise, or the episode changed. */
export function clearZaicodeSubmitFailures(sessionId: string): void {
  const current = currentZaicodeRetrySafety().submitFailures ?? {};
  if (!(sessionId in current)) return;
  const { [sessionId]: _dropped, ...rest } = current;
  writeZaicodeRetrySafety({ submitFailures: rest });
}
