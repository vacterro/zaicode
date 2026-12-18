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
import { canRecoverZaicodeSession, zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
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
import { zaicodeRecoveryProvenance } from "./zaicodeRecoveryProvenance.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { zaicodeEffectiveAutoRetryFor } from "./zaicodeRetryPolicy.js";
import { useZaicodeAutoContinue } from "./zaicodeAutoContinue.js";
import { useZaicodeLiveRuns } from "./zaicodeLiveRuns.js";
import { createZaicodeFrameCoalescer } from "./zaicodeFrameCoalescer.js";
import { zaicodeInvalidRequestVerdictFor } from "./zaicodeInvalidRequestRecovery.js";
import {
  dispatchZaicodeReplayRecovery,
  isZaicodeReplayRecoverySend,
  planZaicodeReplayRecovery,
  zaicodeReplayRecoveryAllowsContinuation,
} from "./zaicodeReplayRecovery.js";
import {
  recordZaicodeInvalidRequestFailure,
  zaicodeInvalidRequestFailure,
} from "./zaicodeRetrySafety.js";
import { zaicodeActiveText } from "../i18n/activeText.js";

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
 * T46: so does a paused goal. The operator's Stop or a blocked verdict parked it;
 * a technical interruption leaves the goal active, and only that one is recovered.
 */
export function isZaicodeCutOffForRecovery(brief: ZaicodeSessionBrief): boolean {
  if (brief.goalStatus === "paused" && !brief.crashCut) return false;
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
    /**
     * T-493 (handoff 2): a request-shaped rejection is not a hiccup. `false` means
     * this episode may not be re-sent as-is -- either the verdict forbids it (a
     * policy refusal, a rejected credential, an unnameable rejection) or its
     * request-shape budget is spent. Absent = not a request-shaped failure.
     */
    mayReplayFailure?: (brief: ZaicodeSessionBrief) => boolean;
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
      (options.mayReplayFailure?.(brief) ?? true) &&
      options.attemptsOf(brief.sessionId) < options.maxAttempts,
  );
}

/**
 * T-493 (handoff 2): may this failed episode be answered with the plain
 * continuation this owner sends?
 *
 * A request-shaped rejection is not a hiccup. The verdict decides: a repairable
 * one is the pane's job (it knows how to rebuild the request and switch the
 * route), so this background owner must not paper over it with a blind
 * "continue"; a forbidden one must be reported, never sent. The verdict is asked
 * again at every sweep, and a spent per-fingerprint budget closes it for good.
 * Anything that is not request-shaped is left exactly as it was.
 */
export function zaicodeBackgroundRetryMayReplay(brief: ZaicodeSessionBrief): boolean {
  // T-500: a committed turn may never be answered by re-sending the turn. T-505: but a
  // committed turn with a proven durable checkpoint IS recovered -- by ONE continuation,
  // not a resend -- so the replay-recovery plan admits its send branches here. A committed
  // turn with no recoverable checkpoint still refuses, unchanged.
  if (!zaicodeReplayRecoveryAllowsContinuation(brief)) return false;
  const verdict = zaicodeInvalidRequestVerdictFor(brief);
  if (!verdict) return true;
  if (verdict.classification.decision === "RETRY_IDENTICAL_TRANSIENT") return true;
  if (!verdict.mayAct) return false;
  const spent = zaicodeInvalidRequestFailure(brief.sessionId);
  return spent === undefined || spent.fingerprint !== verdict.fingerprint;
}

/** Mount once (ZaicodeAppRuntime), like the crash resume. */
export function useZaicodeTurnRetryWatch(): void {
  useEffect(() => {
    const watches = new Map<string, Watch>();
    const inFlight = new Set<string>();
    const acceptedFailures = new Map<string, number>();
    let disposed = false;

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
    const dispatchContinue = async (
      brief: ZaicodeSessionBrief,
      kind: "failed" | "cutoff",
      isStillEligible: (live: ZaicodeSessionBrief) => boolean,
    ) => {
      watches.delete(brief.sessionId);
      useZaicodeRetryLedger.getState().clear(brief.sessionId);
      if (!(await canRecoverZaicodeSession(brief)) || disposed) return;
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
      // A paused goal goes out as the declared goal even with SAIPEN on: the host knows who paused
      // it, takes up its own pause and refuses the operator's. An undeclared `cc` resumed both (T49).
      const command = unfinishedGoal && (!hasSaipen || current.goalStatus === "paused")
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

      // T-505: for a failed turn with a positive replay-recovery plan, route through
      // the dispatcher that owns the durable lease and the validated anchor. A plain
      // retry (RETRY_PRECOMMIT_REQUEST) and a crash recovery (cutoff) stay on the
      // existing path with their own budgets.
      if (kind === "failed") {
        const plan = planZaicodeReplayRecovery(current);
        if (plan && isZaicodeReplayRecoverySend(plan)) {
          const canDispatch = () => {
            const latest = useZaicodeSessionBriefs.getState().sessions.find((item) => item.sessionId === current.sessionId);
            if (!latest || latest.updatedAt !== current.updatedAt || !isStillEligible(latest)) return false;
            return !useZaicodeLiveRuns.getState().runs[current.sessionId] && !isZaicodeAutoRetryLocal(current.sessionId) &&
              !isZaicodeAutoRetryStoppedForSession(current.sessionId) &&
              zaicodeEffectiveAutoRetryFor(current.projectKey, current.sessionId).enabled && !isZaicodeQuotaWall(current.sessionId);
          };
          void dispatchZaicodeReplayRecovery({ brief: current, command, handle, canDispatch }).then((outcome) => {
            if (outcome.status === "dispatched") {
              bumpZaicodeAutoRetryAttempt(current.sessionId);
              acceptedFailures.set(current.sessionId, current.updatedAt);
              logger.info("[zaicode] replay recovery dispatched", {
                sessionId: current.sessionId,
                action: outcome.action,
                decision: outcome.decision,
              });
              toast(
                zaicodeActiveText("zaicode.turnRetryWatch.attempt", { action: outcome.action === "retry" ? zaicodeActiveText("zaicode.turnRetryWatch.autoRetry") : outcome.action === "resume" ? zaicodeActiveText("zaicode.turnRetryWatch.autoResume") : zaicodeActiveText("zaicode.turnRetryWatch.autoReconcile"), attempt: zaicodeAutoRetryAttempts(current.sessionId), line }),
                { durationMs: 6000 },
              );
            } else {
              logger.info("[zaicode] replay recovery held/refused", { sessionId: current.sessionId, outcome });
            }
          });
          return;
        }
      }

      bumpZaicodeAutoRetryAttempt(current.sessionId);
      const attempt = zaicodeAutoRetryAttempts(current.sessionId);
      inFlight.add(current.sessionId);
      logger.info("[zaicode] background recovery", { sessionId: current.sessionId, attempt, kind });
      toast(
        kind === "cutoff"
          ? zaicodeActiveText("zaicode.turnRetryWatch.autoContinueAfterACut", { attempt, line })
          : zaicodeActiveText("zaicode.turnRetryWatch.autoRetryAttempt", { attempt, line }),
        { durationMs: 6000 },
      );
      void handle
        .send(current.sessionId, command, {
          idleOnly: true,
          commandId: `${kind === "cutoff" ? "auto-recover" : "auto-retry"}-${current.sessionId}-${current.updatedAt}`,
          ...zaicodeRecoveryProvenance(command, { goalTargetId: current.goalTargetId, projectKey: current.projectKey, sessionId: current.sessionId, producerId: "zaicode-turn-retry-watch" }),
          canDispatch: () => {
            const latest = useZaicodeSessionBriefs.getState().sessions.find((item) => item.sessionId === current.sessionId);
            if (!latest || latest.updatedAt !== current.updatedAt || !isStillEligible(latest)) return false;
            return !useZaicodeLiveRuns.getState().runs[current.sessionId] && !isZaicodeAutoRetryLocal(current.sessionId) &&
              !isZaicodeAutoRetryStoppedForSession(current.sessionId) &&
              zaicodeEffectiveAutoRetryFor(current.projectKey, current.sessionId).enabled && !isZaicodeQuotaWall(current.sessionId);
          },
        })
        .then(() => {
          if (kind === "failed") {
            acceptedFailures.set(current.sessionId, current.updatedAt);
            // T-493: a request-shaped failure remembers its own shape, so the SAME
            // rejected request is not sent unchanged for ever -- and a renderer
            // reload does not hand out a fresh budget.
            const verdict = zaicodeInvalidRequestVerdictFor(current);
            if (verdict) {
              recordZaicodeInvalidRequestFailure({
                sessionId: current.sessionId,
                fingerprint: verdict.fingerprint,
                rootCause: verdict.classification.rootCause,
                decision: verdict.classification.decision,
                lastOutcome: "accepted",
                maxAttempts: 1,
              });
            }
          }
        })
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
      void dispatchContinue(brief, "failed", (live) =>
        Boolean(live.failed && !live.running && !live.waiting && !live.manuallyStopped));

    // T-487: a cut-off execution the pane never saw. Same tail, its own liveness proof.
    const fireRecovery = (brief: ZaicodeSessionBrief) =>
      void dispatchContinue(brief, "cutoff", (live) =>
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
        // T-493 (handoff 2): a request-shaped rejection must never be re-sent blind.
        // The verdict says whether this request can be repaired or moved to another
        // route; a spent per-fingerprint budget says stop. Either way, the plain
        // "continue" this owner sends is not the repair -- the pane owns that path.
        mayReplayFailure: (brief) => zaicodeBackgroundRetryMayReplay(brief),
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

    // SRC-610:R015: store writes ask for a sweep; one sweep per frame answers them all.
    const coalesced = createZaicodeFrameCoalescer(sweep);
    const requestSweep = () => coalesced.request();
    const unsubscribe = useZaicodeSessionBriefs.subscribe(requestSweep);
    const unsubscribePrefs = useZaicodeUiPrefs.subscribe(requestSweep);
    const unsubscribeSession = useZaicodeAutoContinue.subscribe(requestSweep);
    const unsubscribeLive = useZaicodeLiveRuns.subscribe(requestSweep);
    const unsubscribeHalt = useZaicodeRetryLedger.subscribe((state, previous) => { if (state.halted !== previous.halted) requestSweep(); });
    const interval = window.setInterval(sweep, SWEEP_MS);
    sweep();
    return () => {
      disposed = true;
      unsubscribe();
      unsubscribePrefs();
      unsubscribeSession();
      unsubscribeLive();
      unsubscribeHalt();
      coalesced.dispose();
      window.clearInterval(interval);
      for (const sessionId of [...watches.keys()]) clearWatch(sessionId);
    };
  }, []);
}
