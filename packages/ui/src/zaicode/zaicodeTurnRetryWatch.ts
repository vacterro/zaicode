import { useEffect } from "react";
import { toast } from "../components/ui/toast.js";
import { logger } from "../logger.js";
import { useZaicodeHomeProjects } from "./home/ZaicodeHomeFleet.js";
import {
  ZAICODE_CONTINUE_PLAIN_TEXT,
  ZAICODE_CONTINUE_SAIPEN_TEXT,
  describeZaicodeContinueCommand,
  useZaicodeSessionBriefs,
  type ZaicodeSessionBrief,
} from "./zaicodeContinue.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import {
  bumpZaicodeAutoRetryAttempt,
  clearZaicodeAutoRetryStoppedForSession,
  isZaicodeAutoRetryLocal,
  isZaicodeAutoRetryStoppedForSession,
  resetZaicodeAutoRetryAttempt,
  zaicodeAutoRetryAttempts,
} from "./zaicodeAutoRetry.js";
import {
  isZaicodeQuotaWall,
  useZaicodeRetryLedger,
  zaicodeRetryDelayMs,
  zaicodeRetryLimit,
} from "./zaicodeRetryPolicy.js";
import { claimZaicodeRecovery, releaseZaicodeRecovery, zaicodeRecoveryClaimed } from "./zaicodeRetrySafety.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { zaicodeEffectiveAutoRetryFor } from "./zaicodeRetryPolicy.js";
import { useZaicodeAutoContinue } from "./zaicodeAutoContinue.js";
import { useZaicodeLiveRuns } from "./zaicodeLiveRuns.js";

/**
 * Background auto-retry (SRC-051; SRC-082 gave it a leash): it only works while the
 * effective retry preference is ON and session/stop-all controls allow it, never on a session a
 * pane saw hit a quota wall, waits longer after every attempt, gives up after at most
 * ZAICODE_AUTO_RETRY_HARD_CAP attempts, and every scheduled knock is in the ledger the
 * sidebar shows, with one button that stops them all.
 *
 * Original (SRC-051): a turn that fails in a project nobody has
 * open retries on its own — the operator does not have to walk into the
 * project to arm the countdown. The open pane keeps its richer countdown
 * (useZaicodeAutoRetry, with "Retry now" / "Stop"); this host covers every
 * session the sidebar can see and is not the pane's job. Both share one
 * attempt budget per session, so they never double-fire, and both reset it
 * on the first clean finish.
 *
 * What it sends is the same "continue" decision the crash resume uses: the
 * session's unfinished goal again, else SAIPEN's `cc` (or "continue").
 */

/** A failed brief whose pane is closed stays put between brief pushes; sweep anyway. */
const SWEEP_MS = 15_000;

interface Watch {
  timer: number;
}

/**
 * T-487: is this brief a cut-off execution nobody owns any more? A process that
 * dies mid-turn leaves `crashCut` (tasks-index still "running" with nothing live,
 * or a goal still active) or `interrupted`, and NEITHER is `failed` -- which is
 * why a death used to wait for the operator to open the session (the pane's own
 * retry) or for the next app start (the one-shot crash resume). The continuous
 * sweep is the owner that was missing. Stop, waiting and live runs still veto.
 */
export function isZaicodeCutOffForRecovery(brief: ZaicodeSessionBrief): boolean {
  return Boolean(brief.crashCut || brief.interrupted) &&
    !brief.failed && !brief.running && !brief.waiting && !brief.manuallyStopped;
}


/** Pure: cut-off sessions the background host may pick up, oldest cut first. */
export function pickZaicodeBackgroundRecoverySessions(
  briefs: readonly ZaicodeSessionBrief[],
  options: {
    isLocal: (sessionId: string) => boolean;
    isProjectDisabled: (projectKey: string) => boolean;
    attemptsOf: (sessionId: string) => number;
    maxAttempts: number;
    mayAutoSend?: (sessionId: string) => boolean;
    isStopped?: (sessionId: string) => boolean;
    /** T-487: some owner already claimed this exact episode. */
    isClaimed?: (sessionId: string, updatedAt: number) => boolean;
  },
): ZaicodeSessionBrief[] {
  return briefs
    .filter(
      (brief) =>
        isZaicodeCutOffForRecovery(brief) &&
        !(options.isStopped?.(brief.sessionId) ?? false) &&
        !(options.isClaimed?.(brief.sessionId, brief.updatedAt) ?? false) &&
        !options.isLocal(brief.sessionId) &&
        !options.isProjectDisabled(brief.projectKey) &&
        (options.mayAutoSend?.(brief.sessionId) ?? true) &&
        options.attemptsOf(brief.sessionId) < options.maxAttempts,
    )
    .sort((left, right) => left.updatedAt - right.updatedAt);
}

/** Pure: failed sessions the background host may pick up. */
export function pickZaicodeBackgroundRetrySessions(
  briefs: readonly ZaicodeSessionBrief[],
  options: {
    isLocal: (sessionId: string) => boolean;
    isProjectDisabled: (projectKey: string) => boolean;
    attemptsOf: (sessionId: string) => number;
    maxAttempts: number;
    /** The session's own mode, stop-all and retry preference allow this session. */
    mayAutoSend?: (sessionId: string) => boolean;
    /** A pane saw this session hit a quota wall: asking again does not lift it. */
    isQuotaWall?: (sessionId: string) => boolean;
    /** The operator stopped this failed episode, including before a renderer reload. */
    isStopped?: (sessionId: string) => boolean;
  },
): ZaicodeSessionBrief[] {
  return briefs.filter(
    (brief) =>
      brief.failed &&
      !(options.isStopped?.(brief.sessionId) ?? false) &&
      !brief.running &&
      !brief.waiting &&
      !options.isLocal(brief.sessionId) &&
      !options.isProjectDisabled(brief.projectKey) &&
      (options.mayAutoSend?.(brief.sessionId) ?? true) &&
      !(options.isQuotaWall?.(brief.sessionId) ?? false) &&
      options.attemptsOf(brief.sessionId) < options.maxAttempts,
  );
}

/** Mount once (ZaicodeAppRuntime), like the crash resume. */
export function useZaicodeTurnRetryWatch(): void {
  useEffect(() => {
    const watches = new Map<string, Watch>();
    const inFlight = new Set<string>();
    const acceptedFailures = new Map<string, number>();

    const clearWatch = (sessionId: string) => {
      const watch = watches.get(sessionId);
      if (watch) {
        window.clearTimeout(watch.timer);
        watches.delete(sessionId);
      }
      useZaicodeRetryLedger.getState().clear(sessionId);
    };

    /**
     * T-487: the one tail both recovery kinds share -- take a live brief, prove
     * it is still the episode we scheduled for, claim it (durably for a cut-off,
     * in memory for a failure), then continue through the canonical send path.
     * `isStillEligible` is the per-kind liveness proof.
     */
    const dispatchContinue = (
      brief: ZaicodeSessionBrief,
      kind: "failed" | "cutoff",
      isStillEligible: (live: ZaicodeSessionBrief) => boolean,
    ) => {
      watches.delete(brief.sessionId);
      useZaicodeRetryLedger.getState().clear(brief.sessionId);
      const prefs = useZaicodeUiPrefs.getState();
      // The gate is asked again at the moment of sending, not only when the timer was set.
      if (!zaicodeEffectiveAutoRetryFor(brief.projectKey, brief.sessionId).enabled || isZaicodeQuotaWall(brief.sessionId) || isZaicodeAutoRetryStoppedForSession(brief.sessionId)) return;
      const current = useZaicodeSessionBriefs.getState().sessions.find((item) => item.sessionId === brief.sessionId);
      if (!current || !isStillEligible(current) || useZaicodeLiveRuns.getState().runs[current.sessionId] || isZaicodeAutoRetryLocal(current.sessionId)) return;
      if (inFlight.has(current.sessionId)) return;
      if (kind === "failed" && acceptedFailures.get(current.sessionId) === current.updatedAt) return;
      const project = useZaicodeHomeProjects.getState().rows[current.projectKey];
      if (project?.disabled || zaicodeAutoRetryAttempts(current.sessionId) >= zaicodeRetryLimit(prefs.autoRetryMaxAttempts)) return;
      // T-487: exactly-once. A cut-off episode is claimed durably (survives a
      // reload and a second window); a failure keeps its in-memory latch. Claimed
      // only once every gate above has admitted the send -- a claim taken and then
      // refused by the project/attempt gate would strand the episode unrecoverable.
      if (kind === "cutoff" && !claimZaicodeRecovery(current.sessionId, current.updatedAt)) return;
      const hasSaipen = project?.hasSaipen ?? false;
      const unfinishedGoal =
        current.goalObjective && (current.goalStatus === "active" || current.goalStatus === "paused");
      const command = unfinishedGoal && !hasSaipen
        ? { kind: "goal" as const, objective: current.goalObjective! }
        : {
            kind: "text" as const,
            text: hasSaipen ? ZAICODE_CONTINUE_SAIPEN_TEXT : ZAICODE_CONTINUE_PLAIN_TEXT,
          };
      const line = `${current.title} → ${describeZaicodeContinueCommand(command)}`;
      const handle = zaicodeContinueHandleFor({
        key: current.projectKey,
        path: current.workspacePath,
        ...(current.workspaceIdentity ? { identity: current.workspaceIdentity } : {}),
      });
      if (!handle) {
        logger.warn("[zaicode] background recovery: project not connected", { sessionId: current.sessionId, kind });
        if (kind === "cutoff") releaseZaicodeRecovery(current.sessionId);
        return;
      }
      bumpZaicodeAutoRetryAttempt(current.sessionId);
      const attempt = zaicodeAutoRetryAttempts(current.sessionId);
      inFlight.add(current.sessionId);
      logger.info("[zaicode] background recovery", { sessionId: current.sessionId, attempt, kind });
      toast(
        kind === "cutoff"
          ? `Auto-continue after a cut-off (attempt ${attempt}): ${line}`
          : `Auto-retry (attempt ${attempt}): ${line}`,
        { durationMs: 6000 },
      );
      void handle
        .send(current.sessionId, command, {
          idleOnly: true,
          commandId: `${kind === "cutoff" ? "auto-recover" : "auto-retry"}-${current.sessionId}-${current.updatedAt}`,
          canDispatch: () => {
            const latest = useZaicodeSessionBriefs.getState().sessions.find((item) => item.sessionId === current.sessionId);
            if (!latest || latest.updatedAt !== current.updatedAt || !isStillEligible(latest)) return false;
            return !useZaicodeLiveRuns.getState().runs[current.sessionId] && !isZaicodeAutoRetryLocal(current.sessionId) &&
              !isZaicodeAutoRetryStoppedForSession(current.sessionId) &&
              zaicodeEffectiveAutoRetryFor(current.projectKey, current.sessionId).enabled && !isZaicodeQuotaWall(current.sessionId);
          },
        })
        .then(() => { if (kind === "failed") acceptedFailures.set(current.sessionId, current.updatedAt); })
        .catch((error: unknown) => {
          logger.warn("[zaicode] background recovery failed to submit", {
            sessionId: current.sessionId,
            kind,
            error: error instanceof Error ? error.message : String(error),
          });
          // A cut-off whose send never left is not recovered: free the claim so a
          // later sweep (or the startup resume) may try again.
          if (kind === "cutoff") releaseZaicodeRecovery(current.sessionId);
        })
        .finally(() => inFlight.delete(current.sessionId));
    };

    const fire = (brief: ZaicodeSessionBrief) =>
      dispatchContinue(brief, "failed", (live) =>
        Boolean(live.failed && !live.running && !live.waiting && !live.manuallyStopped));

    // T-487: a cut-off execution the pane never saw. Same tail, its own liveness proof.
    const fireRecovery = (brief: ZaicodeSessionBrief) =>
      dispatchContinue(brief, "cutoff", (live) =>
        isZaicodeCutOffForRecovery(live) && live.updatedAt === brief.updatedAt);


    const sweep = () => {
      const prefs = useZaicodeUiPrefs.getState();
      const briefs = useZaicodeSessionBriefs.getState().sessions;
      // SRC-135: the switch answers per project, so the gate needs each session's project.
      const briefsById = new Map(briefs.map((brief) => [brief.sessionId, brief]));
      for (const id of acceptedFailures.keys()) if (!briefsById.has(id)) acceptedFailures.delete(id);
      for (const brief of briefs) {
        // 新的运行事实才能撤掉旧错误的停止；刷新同一个失败摘要不能重新授权发送。
        if (brief.running && !brief.failed) clearZaicodeAutoRetryStoppedForSession(brief.sessionId);
        if (!brief.failed || acceptedFailures.get(brief.sessionId) !== brief.updatedAt) acceptedFailures.delete(brief.sessionId);
        if (!brief.failed && !brief.running && !brief.waiting && !brief.interrupted && !brief.crashCut) {
          resetZaicodeAutoRetryAttempt(brief.sessionId);
        }
      }
      const failedNow = pickZaicodeBackgroundRetrySessions(briefs, {
        isLocal: isZaicodeAutoRetryLocal,
        isProjectDisabled: (projectKey) => Boolean(useZaicodeHomeProjects.getState().rows[projectKey]?.disabled),
        attemptsOf: zaicodeAutoRetryAttempts,
        maxAttempts: zaicodeRetryLimit(prefs.autoRetryMaxAttempts),
        mayAutoSend: (sessionId) => {
          const brief = briefsById.get(sessionId);
          return Boolean(brief && !brief.manuallyStopped && !useZaicodeLiveRuns.getState().runs[sessionId] &&
            acceptedFailures.get(sessionId) !== brief.updatedAt &&
            zaicodeEffectiveAutoRetryFor(brief.projectKey, sessionId).enabled);
        },
        isQuotaWall: isZaicodeQuotaWall,
        isStopped: isZaicodeAutoRetryStoppedForSession,
      });
      const failedIds = new Set(failedNow.map((brief) => brief.sessionId));
      // T-487: cut-off sessions the pane never saw. Same leash, same ledger, same
      // batch. The durable claim keeps this from colliding with the startup
      // crash resume and with a second window.
      const cutoffNow = pickZaicodeBackgroundRecoverySessions(briefs, {
        isLocal: isZaicodeAutoRetryLocal,
        isProjectDisabled: (projectKey) => Boolean(useZaicodeHomeProjects.getState().rows[projectKey]?.disabled),
        attemptsOf: zaicodeAutoRetryAttempts,
        maxAttempts: zaicodeRetryLimit(prefs.autoRetryMaxAttempts),
        mayAutoSend: (sessionId) => {
          const brief = briefsById.get(sessionId);
          return Boolean(brief && !useZaicodeLiveRuns.getState().runs[sessionId] &&
            zaicodeEffectiveAutoRetryFor(brief.projectKey, sessionId).enabled);
        },
        isStopped: isZaicodeAutoRetryStoppedForSession,
        isClaimed: zaicodeRecoveryClaimed,
      });
      const scheduledIds = new Set([...failedIds, ...cutoffNow.map((brief) => brief.sessionId)]);
      // Retired watches: the session recovered, vanished, or its pane took over.
      for (const sessionId of [...watches.keys()]) {
        if (!scheduledIds.has(sessionId)) clearWatch(sessionId);
      }
      // The startup crash resume owns `crashCut` at app start; the continuous
      // pass owns it from then on -- one claim, so they never both send.
      for (const brief of failedNow) {
        if (watches.has(brief.sessionId) || inFlight.has(brief.sessionId)) continue;
        const attempts = zaicodeAutoRetryAttempts(brief.sessionId);
        // T-302: one nominal interval per attempt; attempts still governs the budget, not the wait.
        const delay = zaicodeRetryDelayMs(prefs.autoRetryIntervalSec);
        const timer = window.setTimeout(() => fire(brief), delay);
        watches.set(brief.sessionId, { timer });
        useZaicodeRetryLedger.getState().set({
          sessionId: brief.sessionId,
          title: brief.title,
          nextAt: Date.now() + delay,
          attempt: attempts + 1,
          source: "background",
        });
      }
      for (const brief of cutoffNow) {
        if (watches.has(brief.sessionId) || inFlight.has(brief.sessionId)) continue;
        const attempts = zaicodeAutoRetryAttempts(brief.sessionId);
        const delay = zaicodeRetryDelayMs(prefs.autoRetryIntervalSec);
        const timer = window.setTimeout(() => fireRecovery(brief), delay);
        watches.set(brief.sessionId, { timer });
        useZaicodeRetryLedger.getState().set({
          sessionId: brief.sessionId,
          title: brief.title,
          nextAt: Date.now() + delay,
          attempt: attempts + 1,
          source: "background",
        });
      }
    };

    const unsubscribe = useZaicodeSessionBriefs.subscribe(sweep);
    const unsubscribePrefs = useZaicodeUiPrefs.subscribe(sweep);
    const unsubscribeSession = useZaicodeAutoContinue.subscribe(sweep);
    const unsubscribeLive = useZaicodeLiveRuns.subscribe(sweep);
    const unsubscribeHalt = useZaicodeRetryLedger.subscribe((state, previous) => { if (state.halted !== previous.halted) sweep(); });
    const interval = window.setInterval(sweep, SWEEP_MS);
    sweep();
    return () => {
      unsubscribe();
      unsubscribePrefs();
      unsubscribeSession();
      unsubscribeLive();
      unsubscribeHalt();
      window.clearInterval(interval);
      for (const sessionId of [...watches.keys()]) clearWatch(sessionId);
    };
  }, []);
}
