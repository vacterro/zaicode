import { useEffect } from "react";
import { logger } from "../logger.js";
import { useZaicodeHomeProjects } from "./home/ZaicodeHomeFleet.js";
import { useZaicodeSessionBriefs, type ZaicodeSessionBrief } from "./zaicodeContinue.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import {
  isZaicodeAutoRetryLocal,
  isZaicodeAutoRetryStoppedForSession,
} from "./zaicodeAutoRetry.js";
import {
  isZaicodeQuotaWall,
  useZaicodeRetryLedger,
  zaicodeRetryDelayMs,
  zaicodeRetryLimit,
  zaicodeEffectiveAutoRetryFor,
} from "./zaicodeRetryPolicy.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { useZaicodeLiveRuns } from "./zaicodeLiveRuns.js";
import { createZaicodeFrameCoalescer } from "./zaicodeFrameCoalescer.js";
import {
  currentZaicodeRetrySafety,
  zaicodeRecoveryClaimed,
  type ZaicodeQueueRetryEpisode,
} from "./zaicodeRetrySafety.js";
import {
  classifyQueuePause,
  recordZaicodeQueueResumeAttempt,
  zaicodeQueueResumeAttempts,
} from "./zaicodeQueueAutoResume.js";
import { zaicodeReplaySafetyAllowsQueuePromotion } from "./zaicodeReplaySafety.js";
import { isZaicodeCleanupInProgress, isSessionRetired } from "./zaicodeCleanupFence.js";

/**
 * T-361: Authoritative background queue recovery watch.
 *
 * Ensures automatic queue recovery continues even when the operator navigates away,
 * unmounts the session pane, collapses the sidebar, or runs multiple sessions concurrently.
 * When a session pane is mounted and active, isZaicodeAutoRetryLocal(sessionId) yields ownership
 * to the open pane; when unmounted or hidden, this background watch manages the recovery timer.
 */

const SWEEP_MS = 15_000;

interface QueueWatch {
  timer: number;
}

export interface BackgroundQueueRetryCandidate {
  sessionId: string;
  projectKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  queueHeadId: string;
  attempts: number;
  pauseReasonCode: string | null;
  /** T-493: true when the brief, not an old episode, is what named this session. */
  discoveredFromBrief: boolean;
}

/**
 * T-493 (SAIHANDOFF 2026-11-04, handoff 1): the enumeration authority.
 *
 * The old picker walked `queueEpisodes` only -- episodes are written when the
 * engine classifies a pause, and the pane was the only thing that ever created
 * one. A hidden session whose queue newly paused on an error therefore had no
 * episode, never entered the candidate set, and only a pane mount armed recovery.
 *
 * Now the sessions-index projection is the authority: every error-paused queue
 * arrives through `brief.queue`, whatever is mounted. Episodes stay as the
 * durable per-head attempt budget, adopted when a session is admitted, never as
 * the discovery gate. A session with a queue but no episode is a first-class
 * candidate, and an episode whose head item no longer matches starts over.
 */
export function pickZaicodeBackgroundQueueRetrySessions(
  episodes: Record<string, ZaicodeQueueRetryEpisode>,
  briefs: readonly ZaicodeSessionBrief[],
  options: {
    isLocal: (sessionId: string) => boolean;
    isStopped: (sessionId: string) => boolean;
    isProjectDisabled: (projectKey: string) => boolean;
    maxAttempts: number;
    mayAutoSend: (projectKey: string, sessionId: string) => boolean;
    isQuotaWall: (sessionId: string) => boolean;
  },
): BackgroundQueueRetryCandidate[] {
  const briefsById = new Map(briefs.map((b) => [b.sessionId, b]));
  const candidates: BackgroundQueueRetryCandidate[] = [];
  // Union, ordered by session id so the sweep is deterministic: every session the
  // live projection shows with an error-paused queue, plus every session an old
  // episode still remembers (so a queue the projection stopped reporting -- a
  // dropped connection, a hidden project -- does not silently lose its budget).
  const sessionIds = new Set<string>([...Object.keys(episodes), ...briefsById.keys()]);

  for (const sessionId of sessionIds) {
    const episode = episodes[sessionId];
    const brief = briefsById.get(sessionId);
    const queue = brief?.queue;
    // The projection is the authority. No queue view (a scope not subscribed yet,
    // or an episode whose session the sidebar no longer lists) proves nothing, and
    // resuming blind is exactly what T-493 forbids -- wait for the projection.
    if (!queue || queue.itemCount === 0 || queue.autoDrain) continue;

    if (isSessionRetired(sessionId)) continue;
    if (options.isLocal(sessionId)) continue;
    if (options.isStopped(sessionId)) continue;
    if (options.isQuotaWall(sessionId)) continue;
    // The current turn must settle first: a live turn owns the queue, and the
    // operator's own pause/stop decisions are read from the same projection.
    if (brief?.running || brief?.waiting || brief?.manuallyStopped) continue;

    const projectKey = brief?.projectKey ?? episode?.projectKey ?? "";
    const workspacePath = brief?.workspacePath?.trim() ?? "";
    const workspaceIdentity = brief?.workspaceIdentity ?? episode?.workspaceIdentity;
    // Fail closed: never dispatch a resume for a session whose workspace this
    // window cannot name. An empty path used to reach `zaicodeContinueHandleFor`
    // and there is no correct project to send into.
    if (!projectKey || !workspacePath) continue;
    if (options.isProjectDisabled(projectKey)) continue;
    if (!options.mayAutoSend(projectKey, sessionId)) continue;

    const classification = classifyQueuePause({
      pauseReason: queue.pauseReason ?? "error",
      pauseOrigin: queue.pauseOrigin ?? "system",
      pauseReasonCode: queue.pauseReasonCode ?? null,
    });
    if (classification !== "transient") continue;
    // Exclude sessions where recovery is actively claimed/pending to prevent races between recovery and queue
    if (brief && zaicodeRecoveryClaimed(sessionId, brief.updatedAt)) continue;
    if (!zaicodeReplaySafetyAllowsQueuePromotion(brief?.failure)) continue;

    const queueHeadId = queue.headItemId ?? episode?.queueHeadId ?? "unknown";
    // A new head item is a new episode: its own budget, not the old one's.
    const sameHead = episode !== undefined && episode.queueHeadId === queueHeadId;
    const attempts = sameHead ? (episode.attempts ?? 0) : 0;
    if (attempts >= options.maxAttempts) continue;

    candidates.push({
      sessionId,
      projectKey,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      queueHeadId,
      attempts,
      pauseReasonCode: queue.pauseReasonCode ?? episode?.lastReasonCode ?? null,
      discoveredFromBrief: episode === undefined,
    });
  }

  return candidates;
}

export function useZaicodeQueueRetryWatch(): void {
  useEffect(() => {
    const watches = new Map<string, QueueWatch>();
    const inFlight = new Set<string>();

    const clearWatch = (sessionId: string) => {
      const watch = watches.get(sessionId);
      if (watch) {
        window.clearTimeout(watch.timer);
        watches.delete(sessionId);
      }
      useZaicodeRetryLedger.getState().clear(sessionId);
    };

    const fire = (candidate: BackgroundQueueRetryCandidate) => {
      watches.delete(candidate.sessionId);
      useZaicodeRetryLedger.getState().clear(candidate.sessionId);

      if (
        isZaicodeCleanupInProgress() ||
        isSessionRetired(candidate.sessionId) ||
        isZaicodeAutoRetryLocal(candidate.sessionId) ||
        isZaicodeAutoRetryStoppedForSession(candidate.sessionId) ||
        isZaicodeQuotaWall(candidate.sessionId) ||
        !zaicodeEffectiveAutoRetryFor(candidate.projectKey, candidate.sessionId).enabled
      ) {
        return;
      }

      const prefs = useZaicodeUiPrefs.getState();
      const currentAttempts = zaicodeQueueResumeAttempts(candidate.sessionId);
      if (currentAttempts >= zaicodeRetryLimit(prefs.autoRetryMaxAttempts)) return;

      const handle = zaicodeContinueHandleFor({
        key: candidate.projectKey,
        path: candidate.workspacePath,
        ...(candidate.workspaceIdentity ? { identity: candidate.workspaceIdentity } : {}),
      });
      if (!handle || !handle.resumeQueue) {
        logger.warn("[zaicode] background queue auto-resume: project handle not available", {
          sessionId: candidate.sessionId,
        });
        return;
      }

      inFlight.add(candidate.sessionId);
      // T-493: the episode is adopted HERE, at admission, not by a pane. A hidden
      // session's first recovery attempt is what writes its durable episode, so the
      // budget exists even though no pane ever saw the pause.
      const nextAttempts = recordZaicodeQueueResumeAttempt(candidate.sessionId, {
        projectKey: candidate.projectKey,
        workspaceIdentity: candidate.workspaceIdentity,
        queueHeadId: candidate.queueHeadId,
        attempts: currentAttempts + 1,
        pauseReasonCode: candidate.pauseReasonCode,
        lastOutcome: "pending",
      });

      logger.info("[zaicode] background queue auto-resume dispatched", {
        sessionId: candidate.sessionId,
        queueHeadId: candidate.queueHeadId,
        attempt: nextAttempts,
        discoveredFromBrief: candidate.discoveredFromBrief,
      });

      void handle
        .resumeQueue(candidate.sessionId)
        .then(() => {
          // setAutoDrain ACK is permission to drain, never proof that promotion
          // happened (T-360). Mark the episode accepted-pending; the projection
          // remains the authority, and a queue still paused next sweep keeps the
          // episode and its budget so the attempt is retried, not silently lost.
          recordZaicodeQueueResumeAttempt(candidate.sessionId, {
            projectKey: candidate.projectKey,
            workspaceIdentity: candidate.workspaceIdentity,
            queueHeadId: candidate.queueHeadId,
            attempts: nextAttempts,
            pauseReasonCode: candidate.pauseReasonCode,
            lastOutcome: "accepted",
          });
        })
        .catch((error: unknown) => {
          logger.warn("[zaicode] background queue auto-resume failed to send", {
            sessionId: candidate.sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
          // The attempt never left this window: release the budget slot so the next
          // sweep can try again instead of burning it on a transport failure.
          recordZaicodeQueueResumeAttempt(candidate.sessionId, {
            projectKey: candidate.projectKey,
            workspaceIdentity: candidate.workspaceIdentity,
            queueHeadId: candidate.queueHeadId,
            attempts: Math.max(0, currentAttempts),
            pauseReasonCode: candidate.pauseReasonCode,
            lastOutcome: "rejected",
          });
        })
        .finally(() => {
          inFlight.delete(candidate.sessionId);
        });
    };

    const sweep = () => {
      if (isZaicodeCleanupInProgress()) return;
      const prefs = useZaicodeUiPrefs.getState();
      const briefs = useZaicodeSessionBriefs.getState().sessions;
      const safety = currentZaicodeRetrySafety();
      const episodes = safety.queueEpisodes ?? {};

      const candidates = pickZaicodeBackgroundQueueRetrySessions(episodes, briefs, {
        isLocal: isZaicodeAutoRetryLocal,
        isStopped: isZaicodeAutoRetryStoppedForSession,
        isProjectDisabled: (projectKey) => Boolean(useZaicodeHomeProjects.getState().rows[projectKey]?.disabled),
        maxAttempts: zaicodeRetryLimit(prefs.autoRetryMaxAttempts),
        mayAutoSend: (projectKey, sessionId) =>
          !useZaicodeLiveRuns.getState().runs[sessionId] &&
          zaicodeEffectiveAutoRetryFor(projectKey, sessionId).enabled,
        isQuotaWall: isZaicodeQuotaWall,
      });

      const candidateIds = new Set(candidates.map((c) => c.sessionId));
      for (const sessionId of [...watches.keys()]) {
        if (!candidateIds.has(sessionId)) clearWatch(sessionId);
      }

      for (const candidate of candidates) {
        if (watches.has(candidate.sessionId) || inFlight.has(candidate.sessionId)) continue;

        const delay = zaicodeRetryDelayMs(prefs.autoRetryIntervalSec);
        const timer = window.setTimeout(() => fire(candidate), delay);
        watches.set(candidate.sessionId, { timer });
        useZaicodeRetryLedger.getState().set({
          sessionId: candidate.sessionId,
          title: "queued message",
          nextAt: Date.now() + delay,
          attempt: candidate.attempts + 1,
          source: "background",
        });
      }
    };

    // SRC-610:R015: store writes ask for a sweep; one sweep per frame answers them all.
    const coalesced = createZaicodeFrameCoalescer(sweep);
    const requestSweep = () => coalesced.request();
    const unsubscribeBriefs = useZaicodeSessionBriefs.subscribe(requestSweep);
    const unsubscribePrefs = useZaicodeUiPrefs.subscribe(requestSweep);
    const unsubscribeLive = useZaicodeLiveRuns.subscribe(requestSweep);
    const unsubscribeHalt = useZaicodeRetryLedger.subscribe((state, previous) => {
      if (state.halted !== previous.halted) requestSweep();
    });
    const interval = window.setInterval(sweep, SWEEP_MS);
    sweep();

    return () => {
      unsubscribeBriefs();
      unsubscribePrefs();
      unsubscribeLive();
      unsubscribeHalt();
      coalesced.dispose();
      window.clearInterval(interval);
      for (const sessionId of [...watches.keys()]) clearWatch(sessionId);
    };
  }, []);
}
