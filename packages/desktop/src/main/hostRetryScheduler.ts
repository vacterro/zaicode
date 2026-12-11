/* oxlint-disable eslint(max-lines) -- one Host authority owns episode state, durability and timers. */
/**
 * Host-owned durable retry scheduler (SRC-372/T-520 P0-D).
 *
 * Before this module the retry deadline lived in a React effect: the chat
 * AutoRetry hook armed `window.setTimeout`, the background supervisor armed a
 * 15 s `setInterval`, and a hidden / minimized / occluded / reloaded renderer
 * therefore decided whether an autonomous retry happened at all. Chromium
 * throttles those timers in the background, so the same failure retried on time
 * in the foreground and late (or never) in the background.
 *
 * The Host now owns the episode: its deadline, its attempt budget, its failure
 * classification and its provider cooldown are durable in the main process and
 * restored after a renderer reload or an app restart. Renderers report failures
 * and claim due episodes; they no longer own the clock. Claiming is fenced the
 * same way the execution lease is, so two windows cannot both dispatch one due
 * episode, and settlement only closes the owner's own claim.
 *
 * Durability fails closed like the lease store: a report or a status change is
 * only acknowledged after the new state is committed to disk.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  ZAICODE_HOST_RETRY_DEFAULT_MAX_ATTEMPTS,
  isZaicodeHostRetryTerminal,
  resolveZaicodeHostRetryDelay,
  zaicodeHostRetryFileSchema,
  type ZaicodeHostRetryEpisode,
  type ZaicodeHostRetryFile,
  type ZaicodeHostRetryReport,
  type ZaicodeHostRetryScheduleResult,
  type ZaicodeHostRetryStatus,
} from "@zcode/shared";

export interface HostRetrySchedulerLogger {
  warn(message: string, meta?: unknown): void;
  info?(message: string, meta?: unknown): void;
}

export type HostRetrySchedulerErrorCode =
  | "RETRY_STATE_UNAVAILABLE"
  | "UNKNOWN_RETRY_EPISODE"
  | "RETRY_EPISODE_NOT_DUE"
  | "RETRY_CLAIMED_BY_OTHER_OWNER"
  | "RETRY_EPISODE_TERMINAL";

export class HostRetrySchedulerError extends Error {
  readonly code: HostRetrySchedulerErrorCode;

  constructor(code: HostRetrySchedulerErrorCode, message: string) {
    super(message);
    this.name = "HostRetrySchedulerError";
    this.code = code;
  }
}

export interface HostRetrySchedulerOptions {
  filePath: string;
  now?: () => number;
  hostGeneration?: string;
  logger?: HostRetrySchedulerLogger;
  /** Called for every episode whose deadline has passed. */
  onDue?: (episode: ZaicodeHostRetryEpisode) => void;
  /** Injectable timer pair, so a test can count the Host's real wake-ups. */
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  /**
   * Cadence for re-announcing a due episode nobody claimed. A due episode is
   * announced once per redelivery window, never once per 0 ms timer, so a
   * renderer that is gone cannot put the main process into a hot loop.
   */
  redeliverMs?: number;
  /**
   * Bounded lifetime of a claim (SRC-383/T-542). Without it a claim left behind
   * by a renderer that died without a teardown event is permanent: the episode
   * never re-enters the due set. A live owner renews by claiming again, so a
   * long dispatch keeps its episode against exactly one owner.
   */
  claimLeaseMs?: number;
  /**
   * Host-authoritative owner liveness. At lease expiry a proven-live owner is
   * renewed; an absent owner is reconciled. Omit in pure scheduler consumers,
   * where no external owner can be proven alive.
   */
  ownerAlive?: (ownerId: string) => boolean;
}

/** Bounded re-announcement window for a due-but-unclaimed episode. */
export const ZAICODE_HOST_RETRY_REDELIVER_MS = 5_000;
/** Maximum time a claim may live without Host renewal. */
export const ZAICODE_HOST_RETRY_CLAIM_LEASE_MS = 15 * 60_000;

/**
 * Proven identity of the terminal execution a session settlement stands on
 * (SRC-385/T-539). A terminal that arrived late, or one for another owner's
 * dispatch, is not authority over retry work it never ran: the fence below is
 * how the Host refuses it without losing the recoverable episodes.
 */
export interface HostRetrySettleScope {
  /**
   * Instant the terminal was settled at. An episode reported or touched at or
   * after it is newer work than this terminal, so it survives.
   */
  terminalAt?: number;
  /**
   * Owner whose execution ended. A claim held by a different owner is that
   * owner's live dispatch, which this terminal did not run.
   */
  ownerId?: string;
}

export interface HostRetryScheduler {
  readonly hostGeneration: string;
  /** Durably schedules (or re-schedules) one episode and returns its deadline. */
  reportFailure(report: ZaicodeHostRetryReport): ZaicodeHostRetryScheduleResult;
  /** Atomic claim of a due episode; a second owner is refused. */
  claim(episodeId: string, ownerId: string): ZaicodeHostRetryEpisode;
  /** Terminal: the claim produced a result. Owner-fenced when a claim exists. */
  settle(episodeId: string, ownerId?: string): ZaicodeHostRetryEpisode;
  /** Terminal: user stop, AutoRetry off, or the episode was replaced. */
  cancel(episodeId: string, reason: string): ZaicodeHostRetryEpisode;
  /**
   * Terminal: the execution lifecycle observed a terminal attempt for this
   * session, so no further retry of it may remain schedulable (SRC-373/T-521).
   * `projectKey` narrows the scope to the settled lease's own project: a session
   * id is only unique inside a project, so settling every same-session episode
   * would close another project's work.
   */
  /**
   * Session settlement is bounded by the proven terminal (`scope`): without it
   * a stale terminal would close retry work reported after it ran, and a
   * terminal for one owner would close another owner's live dispatch.
   */
  settleSession(
    sessionId: string,
    reason: string,
    projectKey?: string,
    scope?: HostRetrySettleScope,
  ): ZaicodeHostRetryEpisode[];
  /**
   * Owner-death reconciliation (SRC-383/T-542): an owner that claimed a due
   * episode and then died leaves it `claimed`, which drops it out of the due
   * set for good and loses the retry. Every claim held by that owner returns to
   * `scheduled` with an immediate deadline and is announced again, so exactly
   * one live owner can claim it next. Another owner's claim is never touched.
   */
  reconcileOwner(ownerId: string, reason: string): ZaicodeHostRetryEpisode[];
  list(): ZaicodeHostRetryEpisode[];
  nextDeadline(): number | null;
  /** Restores durable deadlines and arms the Host timer. */
  start(): void;
  stop(): void;
}

const RETIRED_RETENTION_MS = 60 * 60 * 1000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function episodeKey(projectKey: string, sessionId: string, commandId: string): string {
  return `${projectKey}\u0000${sessionId}\u0000${commandId}`;
}

export function isZaicodeHostRetryScheduleFailure(
  value: unknown,
): value is HostRetrySchedulerError {
  return value instanceof HostRetrySchedulerError;
}

export function createHostRetryScheduler(options: HostRetrySchedulerOptions): HostRetryScheduler {
  const now = options.now ?? Date.now;
  const hostGeneration = options.hostGeneration ?? randomUUID();
  const logger = options.logger;
  const scheduleTimer = options.setTimeout ?? setTimeout;
  const cancelTimer = options.clearTimeout ?? clearTimeout;
  const ownerAlive = options.ownerAlive;
  const redeliverMs =
    options.redeliverMs !== undefined && options.redeliverMs > 0
      ? options.redeliverMs
      : ZAICODE_HOST_RETRY_REDELIVER_MS;
  const claimLeaseMs =
    options.claimLeaseMs !== undefined && options.claimLeaseMs > 0
      ? options.claimLeaseMs
      : ZAICODE_HOST_RETRY_CLAIM_LEASE_MS;
  const episodes = new Map<string, ZaicodeHostRetryEpisode>();
  let loaded = false;
  let unavailable = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  /** Wall time a deadline was last announced, bounding redelivery per episode. */
  const announcedAt = new Map<string, number>();

  const writeFile = (): void => {
    const retentionFloor = now() - RETIRED_RETENTION_MS;
    const retained = [...episodes.values()].filter(
      (episode) => !isZaicodeHostRetryTerminal(episode) || episode.updatedAt >= retentionFloor,
    );
    const file: ZaicodeHostRetryFile = { schemaVersion: 1, hostGeneration, episodes: retained };
    const temporary = `${options.filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(options.filePath), { recursive: true });
      const handle = openSync(temporary, "w");
      try {
        writeSync(handle, `${JSON.stringify(file, null, 2)}\n`, null, "utf8");
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(temporary, options.filePath);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // a torn temp file is not authoritative state
      }
      logger?.warn("[zaicode] host retry state could not be committed", {
        filePath: options.filePath,
        error: errorText(error),
      });
      throw new HostRetrySchedulerError(
        "RETRY_STATE_UNAVAILABLE",
        `host retry state could not be committed: ${errorText(error)}`,
      );
    }
  };

  /** Episodes that came from another Host generation, whose claims are all dead. */
  const previousGenerationEpisodes = new Set<string>();
  /** A previous Host claim is dead immediately; current claims get one bounded lease. */
  const claimLeaseExpired = (episode: ZaicodeHostRetryEpisode, at: number): boolean =>
    previousGenerationEpisodes.has(episode.episodeId) || episode.updatedAt + claimLeaseMs <= at;

  const snapshot = (): Map<string, ZaicodeHostRetryEpisode> => new Map(episodes);
  const restore = (previous: Map<string, ZaicodeHostRetryEpisode>): void => {
    episodes.clear();
    for (const [key, value] of previous) episodes.set(key, value);
  };

  const commit = (previous: Map<string, ZaicodeHostRetryEpisode>): void => {
    try {
      writeFile();
    } catch (error) {
      restore(previous);
      throw error;
    }
  };

  const load = (): void => {
    if (loaded) return;
    loaded = true;
    let raw: string;
    try {
      raw = readFileSync(options.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      unavailable = true;
      logger?.warn("[zaicode] host retry state could not be read", {
        filePath: options.filePath,
        error: errorText(error),
      });
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      unavailable = true;
      logger?.warn("[zaicode] host retry state is not JSON; retry scheduling is refused", {
        filePath: options.filePath,
        error: errorText(error),
      });
      return;
    }
    const parsed = zaicodeHostRetryFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      unavailable = true;
      logger?.warn("[zaicode] host retry state failed validation; retry scheduling is refused", {
        filePath: options.filePath,
        issues: parsed.error.issues.length,
      });
      return;
    }
    const fromPreviousHost = parsed.data.hostGeneration !== hostGeneration;
    for (const episode of parsed.data.episodes) {
      episodes.set(episode.episodeId, episode);
      if (fromPreviousHost && episode.status === "claimed") {
        previousGenerationEpisodes.add(episode.episodeId);
      }
    }
  };

  const requireUsable = (): void => {
    load();
    if (unavailable) {
      throw new HostRetrySchedulerError(
        "RETRY_STATE_UNAVAILABLE",
        "host retry state is unavailable; no retry is scheduled",
      );
    }
  };

  const dueEpisodes = (): ZaicodeHostRetryEpisode[] => {
    const at = now();
    return [...episodes.values()]
      .filter((episode) => episode.status === "scheduled" && episode.nextAt <= at)
      .sort((left, right) => left.nextAt - right.nextAt);
  };

  /**
   * Owner-death reconciliation that needs no teardown event (SRC-383/T-542).
   * Every claim carries one bounded lease. When it lapses the Host decides with
   * its liveness probe: a provably live owner is renewed durably, so a slow
   * dispatch is never stolen, and an owner that is gone has its episode back in
   * the due set instead of being lost for ever.
   */
  const reclaimElapsedClaims = (): number => {
    const at = now();
    const elapsed = [...episodes.values()].filter(
      (episode) => episode.status === "claimed" && claimLeaseExpired(episode, at),
    );
    if (elapsed.length === 0) return 0;
    const previous = snapshot();
    for (const episode of elapsed) {
      const owner = episode.ownerId;
      if (
        !previousGenerationEpisodes.has(episode.episodeId) &&
        owner !== null &&
        ownerAlive?.(owner)
      ) {
        // Renewal: the same owner keeps the episode it is already dispatching.
        episodes.set(episode.episodeId, { ...episode, updatedAt: at });
        previousGenerationEpisodes.delete(episode.episodeId);
        continue;
      }
      episodes.set(episode.episodeId, {
        ...episode,
        status: "scheduled",
        ownerId: null,
        nextAt: Math.min(episode.nextAt, at),
        updatedAt: at,
      });
      announcedAt.delete(episode.episodeId);
    }
    commit(previous);
    return elapsed.length;
  };

  /** Sweeps elapsed claims without letting a durable failure break the caller. */
  const sweepElapsedClaims = (): void => {
    try {
      reclaimElapsedClaims();
    } catch (error) {
      logger?.warn("[zaicode] host retry elapsed claims could not be reclaimed", {
        error: errorText(error),
      });
    }
  };

  const arm = (): void => {
    sweepElapsedClaims();
    if (timer) {
      cancelTimer(timer);
      timer = null;
    }
    if (!running) return;
    const at = now();
    const due = dueEpisodes();
    const readyToAnnounce = due.some((episode) => {
      const lastAt = announcedAt.get(episode.episodeId);
      return lastAt === undefined || lastAt + redeliverMs <= at;
    });
    // An overdue deadline with a delivery pending is announced at once. Once
    // delivered, the same episode is re-announced only on a bounded cadence,
    // so a renderer that never claims cannot spin the main process.
    if (readyToAnnounce) {
      timer = scheduleTimer(() => {
        timer = null;
        tick();
      }, 0);
      timer.unref?.();
      return;
    }
    const redeliveryDeadline = due
      .map((episode) => (announcedAt.get(episode.episodeId) ?? at) + redeliverMs)
      .reduce((left, right) => Math.min(left, right), Number.POSITIVE_INFINITY);
    const futureDeadline = [...episodes.values()]
      .filter((episode) => episode.status === "scheduled" && episode.nextAt > at)
      .map((episode) => episode.nextAt)
      .reduce((left, right) => Math.min(left, right), Number.POSITIVE_INFINITY);
    const claimDeadline = [...episodes.values()]
      .filter((episode) => episode.status === "claimed")
      .map((episode) =>
        previousGenerationEpisodes.has(episode.episodeId) ? at : episode.updatedAt + claimLeaseMs,
      )
      .reduce((left, right) => Math.min(left, right), Number.POSITIVE_INFINITY);
    const deadline = Math.min(redeliveryDeadline, futureDeadline, claimDeadline);
    if (deadline === Number.POSITIVE_INFINITY) return;
    timer = scheduleTimer(() => {
      timer = null;
      tick();
    }, deadline - at);
    timer.unref?.();
  };

  const tick = (): void => {
    sweepElapsedClaims();
    const due = dueEpisodes();
    const at = now();
    for (const episode of due) {
      const lastAt = announcedAt.get(episode.episodeId);
      if (lastAt !== undefined && lastAt + redeliverMs > at) continue;
      announcedAt.set(episode.episodeId, at);
      try {
        options.onDue?.(episode);
      } catch (error) {
        logger?.warn("[zaicode] host retry due handler failed", {
          episodeId: episode.episodeId,
          error: errorText(error),
        });
      }
    }
    arm();
  };

  return {
    hostGeneration,

    reportFailure(report) {
      requireUsable();
      const at = now();
      const key = episodeKey(report.projectKey, report.sessionId, report.commandId);
      const existing = episodes.get(key);
      const previous = snapshot();
      const maxAttempts =
        report.maxAttempts ?? existing?.maxAttempts ?? ZAICODE_HOST_RETRY_DEFAULT_MAX_ATTEMPTS;
      const attempts = (existing?.attempts ?? 0) + 1;
      const retryAfterMs = report.retryAfterMs ?? null;
      const permanent = report.failureKind === "permanent" || report.failureKind === "auth";
      const status: ZaicodeHostRetryStatus = permanent
        ? "blocked"
        : attempts >= maxAttempts
          ? "blocked"
          : "scheduled";
      const delay = permanent
        ? 0
        : resolveZaicodeHostRetryDelay({
            attempts,
            failureKind: report.failureKind,
            retryAfterMs,
            ...(report.baseDelayMs ? { baseDelayMs: report.baseDelayMs } : {}),
          });
      const episode: ZaicodeHostRetryEpisode = {
        episodeId: key,
        projectKey: report.projectKey,
        sessionId: report.sessionId,
        commandId: report.commandId,
        attempts,
        nextAt: permanent ? at : at + delay,
        reason: report.reason,
        failureKind: report.failureKind,
        retryAfterMs,
        maxAttempts,
        status,
        ownerId: null,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
        lastFailureAt: at,
      };
      episodes.set(key, episode);
      announcedAt.delete(key);
      commit(previous);
      arm();
      return { episode, repeated: Boolean(existing) };
    },

    claim(episodeId, ownerId) {
      requireUsable();
      const episode = episodes.get(episodeId);
      if (!episode) {
        throw new HostRetrySchedulerError("UNKNOWN_RETRY_EPISODE", "unknown retry episode");
      }
      if (isZaicodeHostRetryTerminal(episode)) {
        throw new HostRetrySchedulerError("RETRY_EPISODE_TERMINAL", `episode is ${episode.status}`);
      }
      const at = now();
      // Renewal: the renderer already dispatching this episode keeps it, and
      // extends its lease. Without renewal a long dispatch would lose the
      // episode to a second window.
      if (
        episode.status === "claimed" &&
        episode.ownerId === ownerId &&
        !previousGenerationEpisodes.has(episodeId)
      ) {
        const previous = snapshot();
        const renewed: ZaicodeHostRetryEpisode = {
          ...episode,
          updatedAt: at,
        };
        episodes.set(episodeId, renewed);
        commit(previous);
        arm();
        return renewed;
      }
      // Another owner with a current lease -- or one the Host can still prove
      // alive at lease expiry -- keeps the claim. A dead/lapsed owner yields it.
      if (
        episode.status === "claimed" &&
        (!claimLeaseExpired(episode, at) ||
          (!previousGenerationEpisodes.has(episodeId) &&
            episode.ownerId !== null &&
            Boolean(ownerAlive?.(episode.ownerId))))
      ) {
        throw new HostRetrySchedulerError(
          "RETRY_CLAIMED_BY_OTHER_OWNER",
          "another renderer already claimed this retry",
        );
      }
      if (episode.status === "scheduled" && episode.nextAt > at) {
        throw new HostRetrySchedulerError("RETRY_EPISODE_NOT_DUE", "retry is not due yet");
      }
      const previous = snapshot();
      const claimed: ZaicodeHostRetryEpisode = {
        ...episode,
        // A takeover re-offers the episode at once, never at a deadline nobody
        // remembers when the owner died.
        nextAt: Math.min(episode.nextAt, at),
        status: "claimed",
        ownerId,
        updatedAt: at,
      };
      episodes.set(episodeId, claimed);
      previousGenerationEpisodes.delete(episodeId);
      announcedAt.delete(episodeId);
      commit(previous);
      arm();
      return claimed;
    },

    settle(episodeId, ownerId) {
      requireUsable();
      const episode = episodes.get(episodeId);
      if (!episode) {
        throw new HostRetrySchedulerError("UNKNOWN_RETRY_EPISODE", "unknown retry episode");
      }
      if (episode.ownerId && ownerId && episode.ownerId !== ownerId) {
        throw new HostRetrySchedulerError(
          "RETRY_CLAIMED_BY_OTHER_OWNER",
          "only the claiming renderer can settle this retry",
        );
      }
      const previous = snapshot();
      const settled: ZaicodeHostRetryEpisode = {
        ...episode,
        status: "settled",
        updatedAt: now(),
      };
      episodes.set(episodeId, settled);
      commit(previous);
      arm();
      return settled;
    },

    cancel(episodeId, reason) {
      requireUsable();
      const episode = episodes.get(episodeId);
      if (!episode) {
        throw new HostRetrySchedulerError("UNKNOWN_RETRY_EPISODE", "unknown retry episode");
      }
      const previous = snapshot();
      const cancelled: ZaicodeHostRetryEpisode = {
        ...episode,
        status: "cancelled",
        reason,
        updatedAt: now(),
      };
      episodes.set(episodeId, cancelled);
      announcedAt.delete(episodeId);
      commit(previous);
      arm();
      return cancelled;
    },

    settleSession(sessionId, reason, projectKey, scope) {
      requireUsable();
      const settled: ZaicodeHostRetryEpisode[] = [];
      const previous = snapshot();
      const at = now();
      const terminalAt = scope?.terminalAt ?? null;
      const terminalOwner = scope?.ownerId ?? null;
      for (const [key, episode] of episodes) {
        if (episode.sessionId !== sessionId) continue;
        if (projectKey !== undefined && episode.projectKey !== projectKey) continue;
        if (isZaicodeHostRetryTerminal(episode)) continue;
        // Newer-than-the-terminal work is not this terminal's: a failure reported
        // after the execution ended, or an episode touched strictly since (a
        // renewal, a claim), is work the operator still expects to run. A renewal
        // at the terminal's own instant is the dispatch it ended, so it closes.
        if (
          terminalAt !== null &&
          (episode.lastFailureAt >= terminalAt || episode.updatedAt > terminalAt)
        ) {
          continue;
        }
        // A claim held by a different owner is that owner's dispatch: the terminal
        // that ends one owner's execution closes no other window's work.
        if (
          terminalOwner !== null &&
          episode.ownerId !== null &&
          episode.ownerId !== terminalOwner
        ) {
          continue;
        }
        const next: ZaicodeHostRetryEpisode = {
          ...episode,
          status: "settled",
          reason,
          updatedAt: at,
        };
        episodes.set(key, next);
        settled.push(next);
      }
      if (settled.length === 0) return settled;
      commit(previous);
      for (const episode of settled) announcedAt.delete(episode.episodeId);
      arm();
      return settled;
    },

    reconcileOwner(ownerId, reason) {
      requireUsable();
      const reconciled: ZaicodeHostRetryEpisode[] = [];
      const previous = snapshot();
      const at = now();
      for (const [key, episode] of episodes) {
        if (episode.status !== "claimed") continue;
        if (episode.ownerId !== ownerId) continue;
        const next: ZaicodeHostRetryEpisode = {
          ...episode,
          status: "scheduled",
          ownerId: null,
          nextAt: at,
          updatedAt: at,
        };
        episodes.set(key, next);
        reconciled.push(next);
      }
      if (reconciled.length === 0) return reconciled;
      commit(previous);
      for (const episode of reconciled) announcedAt.delete(episode.episodeId);
      logger?.info?.("[zaicode] host retry claims reconciled after owner loss", {
        ownerId,
        reason,
        episodeIds: reconciled.map((episode) => episode.episodeId),
      });
      arm();
      return reconciled;
    },

    list() {
      load();
      return [...episodes.values()];
    },

    nextDeadline() {
      load();
      const scheduled = [...episodes.values()]
        .filter((episode) => episode.status === "scheduled")
        .map((episode) => episode.nextAt)
        .sort((left, right) => left - right);
      return scheduled[0] ?? null;
    },

    start() {
      running = true;
      requireUsable();
      const restored = [...episodes.values()].filter((episode) => episode.status === "scheduled");
      if (restored.length > 0) {
        logger?.info?.("[zaicode] host retry deadlines restored", { count: restored.length });
      }
      arm();
    },

    stop() {
      running = false;
      if (timer) {
        cancelTimer(timer);
        timer = null;
      }
    },
  };
}
