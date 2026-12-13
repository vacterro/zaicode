import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ConversationRow,
  ConversationRowTarget,
  SessionErrorInfo,
  SessionPhase,
} from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import { useZaicodeAutoContinue } from "./zaicodeAutoContinue.js";
import {
  clearZaicodeQuotaWall,
  markZaicodeQuotaWall,
  useZaicodeRetryLedger,
  zaicodeEffectiveAutoRetry,
  zaicodeEffectiveAutoRetryFor,
  zaicodeRetryClassOf,
  zaicodeRetryDelayMs,
  zaicodeRetryLimit,
} from "./zaicodeRetryPolicy.js";
import { zaicodeInvalidRequestVerdictOfError } from "./zaicodeInvalidRequestRecovery.js";
import { zaicodeRecoveryReasonOf, type ZaicodeRecoveryReason } from "./zaicodeRecoveryWords.js";
import { zaicodeReplaySafetyOfError } from "./zaicodeReplaySafety.js";
import {
  bumpZaicodeSubmitFailure,
  clearZaicodeRetryDeadline,
  clearZaicodeSubmitFailures,
  currentZaicodeRetrySafety,
  readZaicodeRetryDeadline,
  setZaicodeRetryDeadline,
  writeZaicodeRetrySafety,
} from "./zaicodeRetrySafety.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import {
  zaicodeGoalTerminalBlocksAutomaticSend,
  zaicodeGoalTerminalForSession,
} from "./zaicodeGoalTerminal.js";
import {
  cancelZaicodeHostRetryEpisode,
  claimZaicodeHostRetryEpisode,
  reportZaicodeHostRetryFailure,
  subscribeZaicodeHostRetryDue,
  zaicodeHostRetryEpisodeId,
  zaicodeHostRetrySchedulingAvailable,
} from "./zaicodeHostRetryClient.js";

/**
 * ZAICODE auto-retry: when a turn ends in an error (e.g. "The model returned
 * no content", a dropped connection), the session retries on its own after N
 * seconds (default 60, the same every attempt since T-302), and gives up after
 * M attempts (at most ZAICODE_AUTO_RETRY_HARD_CAP). It follows the effective retry
 * preference and session/stop-all controls, and never retries a quota wall blindly
 * (SRC-082). The composer banner shows the countdown with "Retry now" and
 * "Stop auto-retry".
 */

export type ZaicodeAutoRetryAction =
  | { kind: "retry"; target: ConversationRowTarget }
  | { kind: "edit"; target: ConversationRowTarget; text: string };

/** Error codes that retrying cannot fix (no model configured, session gone, user stop). */
const NOT_RETRYABLE_CODE = /MODEL_CONFIG_MISSING|ModelConfigMissing|sessionNotFound|SESSION_NOT_FOUND|CANCEL|ABORT|INTERRUPT/i;

/** A retry by hand can help (Retry now): everything except the errors above. */
export function isZaicodeManualRetryableError(error: Pick<SessionErrorInfo, "code" | "message">): boolean {
  return !NOT_RETRYABLE_CODE.test(error.code) && !/Model config is missing/i.test(error.message);
}

/**
 * A retry by itself can help. A quota / usage-limit error is a wall: asking again
 * every minute does not lift it, so it is left to Retry now and to the reset
 * (SRC-082, zaicodeRetryPolicy).
 *
 * T-494: a request-shaped rejection is not a hiccup either, and the pane asks the
 * same verdict the background owner asks (zaicodeBackgroundRetryMayReplay). Only
 * RETRY_IDENTICAL_TRANSIENT may be re-sent unchanged; a repairable request, a
 * route switch, a policy refusal and a rejected credential are all answered by
 * rebuilding the request or by another route, never by sending the identical
 * request again. Without this, an OPENED session was re-sent every interval up to
 * the hard cap while the hidden one was correctly vetoed.
 */
export function isZaicodeAutoRetryableError(
  error: Pick<SessionErrorInfo, "code" | "message"> & { attribution?: SessionErrorInfo["attribution"] },
  quotaFallbackReady = false,
): boolean {
  if (!isZaicodeManualRetryableError(error)) return false;
  const verdict = zaicodeInvalidRequestVerdictOfError(error);
  if (verdict && !verdict.mayResendIdentical) return false;
  // T-500: a stream that failed AFTER committing output is not a hiccup. `retryable`
  // is the adapter's PRE-commit classification; the commit fact alone decides this
  // one, so a post-commit `stream_transport_error` can never arm a whole-turn resend.
  if (!zaicodeReplaySafetyOfError(error).wholeTurnResendSafe) return false;
  return zaicodeRetryClassOf(error) === "transient" || quotaFallbackReady;
}

type RowLike = Pick<ConversationRow, "rowId" | "kind"> & {
  entityId?: string;
  origin?: string;
  actions?: { canRetry?: true; canEdit?: true };
  text?: string;
};

/**
 * Retry the current user input: its admitted answer, else the editable input.
 * A previous answered input is never a substitute for the latest failed one.
 */
export function pickZaicodeAutoRetryAction(rows: readonly RowLike[]): ZaicodeAutoRetryAction | null {
  const latestUser = rows.findLastIndex((row) => row.kind === "userInput" &&
    (row.origin === undefined || row.origin === "realUser"));
  // T-240：旧答案仍可手动 Retry，但自动重试不能跨过更新的失败请求回放旧问题。
  for (let index = rows.length - 1; index >= Math.max(0, latestUser); index -= 1) {
    const row = rows[index]!;
    if (row.actions?.canRetry && row.entityId) {
      return { kind: "retry", target: { rowId: row.rowId, entityId: row.entityId } };
    }
  }
  const row = rows[latestUser];
  if (row?.actions?.canEdit && row.entityId && row.text?.trim()) {
    return {
      kind: "edit",
      target: { rowId: row.rowId, entityId: row.entityId },
      text: row.text,
    };
  }
  return null;
}

/**
 * Attempts per session survive pane remounts, and survive a renderer reload too (SRC-161:W2-002:
 * a reload used to hand out a fresh budget, so a crash loop could retry for ever in blocks of
 * eight). Reset when a turn completes cleanly.
 */
const attemptsBySession = new Map<string, number>(Object.entries(currentZaicodeRetrySafety().attempts));

/** Sessions whose open pane is in charge of the retry; the background host stands down for them. */
const localPanes = new Set<string>();

export function zaicodeAutoRetryAttempts(sessionId: string): number {
  return attemptsBySession.get(sessionId) ?? 0;
}

export function bumpZaicodeAutoRetryAttempt(sessionId: string): void {
  attemptsBySession.set(sessionId, (attemptsBySession.get(sessionId) ?? 0) + 1);
  writeZaicodeRetrySafety({ attempts: Object.fromEntries(attemptsBySession) });
}

/**
 * T-517: hands an attempt back. A submit that threw before returning a promise
 * provably never left this renderer, so charging it against the session's retry
 * budget would spend retries on failures that cost nothing to repeat -- and the
 * budget is what eventually stops the loop.
 */
export function refundZaicodeAutoRetryAttempt(sessionId: string): void {
  const spent = attemptsBySession.get(sessionId) ?? 0;
  if (spent <= 0) return;
  if (spent === 1) {
    attemptsBySession.delete(sessionId);
  } else {
    attemptsBySession.set(sessionId, spent - 1);
  }
  writeZaicodeRetrySafety({ attempts: Object.fromEntries(attemptsBySession) });
}

export function resetZaicodeAutoRetryAttempt(sessionId: string): void {
  if (attemptsBySession.delete(sessionId)) {
    writeZaicodeRetrySafety({ attempts: Object.fromEntries(attemptsBySession) });
  }
  clearZaicodeAutoRetryStoppedForSession(sessionId);
}

/**
 * T-517: how long the pane waits before its next automatic attempt, from every
 * input that decides it. Extracted because the scheduling effect used to name only
 * some of these inputs as dependencies: a Retry-After that arrived after the first
 * render, or a fallback route that became ready, changed the wait without re-running
 * the effect, so the countdown on screen no longer matched the timer behind it.
 *
 * T-302: the same nominal interval at attempt 1 and at attempt 49 -- no 2^attempts ladder.
 * SRC-269: honor trustworthy Retry-After over local nominal estimates when supplied.
 */
export function zaicodeAutoRetryDelay(params: {
  intervalSec: number;
  retryAfterMs?: number;
  quotaFallbackReady: boolean;
}): number {
  // When an alternative route is ready after quota exhaustion, do NOT wait for the old route's Retry-After!
  if (params.quotaFallbackReady) return 200;
  const retryAfter = params.retryAfterMs;
  if (typeof retryAfter === "number" && retryAfter > 0) return Math.min(retryAfter, 3_600_000);
  return zaicodeRetryDelayMs(params.intervalSec);
}

/**
 * T-517: the epoch ms to arm for this episode.
 *
 * A durable deadline for the SAME episode and the SAME wait basis is resumed, so a
 * pane that remounts (a tab switch, a renderer reload, a reopened window) continues
 * the remaining countdown instead of restarting a full delay from scratch -- which
 * used to lose the retry entirely, because the effect that owned the timer ran its
 * cleanup and nothing re-armed it. Anything else -- another episode, a changed wait
 * basis, a deadline that already elapsed -- starts a fresh wait, because resuming
 * those would fire an attempt late or on a stale premise.
 */
export function zaicodeAutoRetryDeadline(params: {
  intervalSec: number;
  retryAfterMs?: number;
  quotaFallbackReady: boolean;
  now: number;
  sessionId: string;
  episode: string;
}): number {
  const delay = zaicodeAutoRetryDelay(params);
  const resumed = readZaicodeRetryDeadline(params.sessionId, params.episode, delay);
  return resumed ?? params.now + delay;
}

/** True while an open pane is in charge of the session's retry (zaicodeAutoRetryPaneClaims). */
export function isZaicodeAutoRetryLocal(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId) && localPanes.has(sessionId!);
}

/**
 * Does an open pane own this session's retry, so the background host stands down?
 *
 * SRC-058 (the retry that only started once the operator walked into the
 * project): the pane used to claim the session just by being mounted. A
 * mounted pane that could not act kept the background host away, and neither
 * side retried. Examples: a hidden tab with no projected error, a snapshot
 * without a retryable row, a disabled surface. The countdown then appeared only
 * when the operator opened the project.
 *
 * The pane owns the retry only while it is really in charge:
 * - its own countdown is armed; or
 * - the operator pressed Stop for this very error; or
 * - the error is one that retrying cannot fix.
 * In the last two cases nobody should retry at all.
 */
export function zaicodeAutoRetryPaneClaims(state: {
  hasSession: boolean;
  enabled: boolean;
  hasError: boolean;
  retryable: boolean;
  armed: boolean;
  stoppedThisError: boolean;
}): boolean {
  if (!state.hasSession || !state.enabled || !state.hasError) return false;
  // A pane owns (suppresses background recovery for) this session only while it is
  // actually executing recovery: its countdown is armed, or the operator explicitly
  // stopped it. A mounted pane whose error is non-retryable (a policy refusal, a
  // committed stream, a repairable request) is NOT an executing owner -- letting it
  // claim ownership stranded the session with nobody able to repair or switch the
  // route, and that claim used to survive focus/tab changes. Background recovery
  // stays eligible for those; its own mayAct/mayReplay gates still enforce the
  // authorization and policy refusals (focus-independence invariant).
  return state.armed || state.stoppedThisError;
}

/**
 * What stops the pane's own countdown, as the banner names it. T-494 adds
 * `invalid-request`: the failure is request-shaped and the T-493 verdict forbids
 * resending the identical request, so no countdown may run -- the repair rebuilds
 * the request or switches the route. It is a separate value from `quota` because
 * the operator's next step differs. The policy projection's own block values
 * (halted/session-off/preference-off) map onto these.
 */
export type ZaicodeAutoRetryBlockedBy =
  | "auto-off"
  | "switch-off"
  | "quota"
  | "invalid-request"
  | "committed-output";

/**
 * T-494: the block the pane's countdown obeys for one live error. Pure, so the
 * arming rule the counter uses and the rule this test checks cannot drift apart.
 */
export function zaicodeAutoRetryBlockFor(
  error: Pick<SessionErrorInfo, "code" | "message"> & { attribution?: SessionErrorInfo["attribution"] } | null,
  options: { effectiveBlock: ReturnType<typeof zaicodeEffectiveAutoRetry>["block"]; quotaWall: boolean },
): ZaicodeAutoRetryBlockedBy | null {
  if (options.quotaWall) return "quota";
  // T-500: a committed stream outranks the request-shape verdict -- the repair it
  // proposes is still a whole-turn resend, which would replay committed output.
  // `commitDriven` and not `!wholeTurnResendSafe`: a request-shaped `retryable=false`
  // is unsafe to resend too, but its cause is the request, and the operator's next
  // step for that one is the request repair, not "your output was kept".
  if (error && zaicodeReplaySafetyOfError(error).commitDriven) return "committed-output";
  if (error && zaicodeInvalidRequestVerdictOfError(error)?.mayResendIdentical === false) {
    return "invalid-request";
  }
  if (options.effectiveBlock === "session-off") return "auto-off";
  return options.effectiveBlock === null ? null : "switch-off";
}

export interface ZaicodeAutoRetryState {
  projectKey?: string;
  sessionId?: string | null;
  effectiveEnabled?: boolean;
  /** Epoch ms of the next automatic attempt, null when none is scheduled. */
  nextAt: number | null;
  attempts: number;
  maxAttempts: number;
  /** Auto-retry reached its limit for this error. */
  exhausted: boolean;
  /** An action exists for the current error (a manual retry is possible). */
  available: boolean;
  /** The retry for this error is running and can be stopped. */
  armed: boolean;
  /**
   * Why nothing is scheduled although a retry by hand is possible: this session's
   * auto-continue is Off, the retry switch/stop-all is off, the error is a quota
   * wall that only the reset lifts, or (T-494) the failure is request-shaped and
   * the T-493 verdict forbids resending the identical request. null = nothing
   * blocks it.
   */
  blockedBy: ZaicodeAutoRetryBlockedBy | null;
  /** T-494: the operator-visible reason line for a blocked-by-verdict error, when one applies. */
  blockedWhy?: ZaicodeRecoveryReason;
  retryNow: () => void;
  stop: () => void;
}

/**
 * Errors the operator has closed (SRC-070 item D). The auto-retry for one of
 * these stays off even after the pane is remounted: a notice that is closed
 * and then keeps firing behind the operator's back is the same as a notice
 * that cannot be closed. The set is bounded and per error key, never global --
 * the next genuinely new error arms the retry again, and the source event
 * itself is not suppressed.
 */
const stoppedErrorKeys = new Set<string>(currentZaicodeRetrySafety().stoppedErrors);
const STOPPED_KEY_LIMIT = 40;

/** Stops the background retry for one error, from anywhere in the app. */
export function stopZaicodeAutoRetryForError(errorKey: string | null | undefined): void {
  if (!errorKey) return;
  stoppedErrorKeys.add(errorKey);
  for (const key of stoppedErrorKeys) {
    if (stoppedErrorKeys.size <= STOPPED_KEY_LIMIT) break;
    stoppedErrorKeys.delete(key);
  }
  // The operator closed this error; a reload must not reopen it.
  writeZaicodeRetrySafety({ stoppedErrors: [...stoppedErrorKeys] });
}

export function isZaicodeAutoRetryStopped(errorKey: string | null | undefined): boolean {
  return Boolean(errorKey) && stoppedErrorKeys.has(errorKey!);
}

/** Background summaries omit error details, but the session still owns the stopped failure. */
export function isZaicodeAutoRetryStoppedForSession(sessionId: string): boolean {
  const prefix = `${sessionId}:`;
  return [...stoppedErrorKeys].some((key) => key.startsWith(prefix));
}

/** A new accepted attempt or clean finish retires this session's previous failure. */
export function clearZaicodeAutoRetryStoppedForSession(sessionId: string): void {
  let changed = false;
  for (const key of stoppedErrorKeys) {
    if (key.startsWith(`${sessionId}:`)) {
      stoppedErrorKeys.delete(key);
      changed = true;
    }
  }
  if (changed) writeZaicodeRetrySafety({ stoppedErrors: [...stoppedErrorKeys] });
}

export function useZaicodeAutoRetry(params: {
  projectKey?: string;
  enabled: boolean;
  /** A different usable route is selected; Retry aligns it before sending. */
  quotaFallbackReady?: boolean;
  sessionId: string | null;
  error: SessionErrorInfo | null;
  errorKey: string | null;
  phase: SessionPhase | null;
  rows: readonly ConversationRow[];
  retry: (target: ConversationRowTarget) => Promise<unknown>;
  edit: (target: ConversationRowTarget, text: string) => Promise<unknown>;
}): ZaicodeAutoRetryState {
  const { enabled, sessionId, error, errorKey, phase, rows } = params;
  const prefs = useZaicodeUiPrefs();
  const intervalSec = useZaicodeUiPrefs((state) => state.autoRetryIntervalSec);
  const maxAttempts = zaicodeRetryLimit(useZaicodeUiPrefs((state) => state.autoRetryMaxAttempts));
  const maxAttemptsRef = useRef(maxAttempts);
  maxAttemptsRef.current = maxAttempts;
  const sessionMode = useZaicodeAutoContinue((state) => (sessionId ? state.modes[sessionId] : undefined));
  const halted = useZaicodeRetryLedger((state) => state.halted);
  const [nextAt, setNextAt] = useState<number | null>(null);
  const [stoppedKey, setStoppedKey] = useState<string | null>(null);
  const [, forceRender] = useState(0);
  /**
   * T-517: why the last attempt was re-armed. A submission that failed must put a
   * new countdown on the board, and this is the only input that changes when it
   * happens -- the error episode, the action and the interval are all untouched by
   * a rejected send, so without this the scheduling effect below has nothing new to
   * see and the countdown simply disappears.
   */
  const [rearmReason, setRearmReason] = useState<string | null>(null);
  const rearm = useCallback((reason: string) => {
    setRearmReason(`${reason}@${Date.now()}`);
  }, []);
  const runRef = useRef(params);
  runRef.current = params;
  /**
   * T-524 (P0): the Host episode this pane reported, with the goal's terminal
   * state at that moment. The episode identity is attempt-scoped (session +
   * failure episode), so settling it can never cancel an unrelated failure of
   * the same session.
   */
  const hostEpisodeRef = useRef<{ episodeId: string; goalTerminalAtReport: boolean } | null>(null);

  // What a retry by hand may re-run; whether the retry goes out by itself is decided below.
  const action = useMemo(
    () => (error && isZaicodeManualRetryableError(error) ? pickZaicodeAutoRetryAction(rows as readonly RowLike[]) : null),
    [error, rows],
  );
  const quotaWall = Boolean(error && zaicodeRetryClassOf(error) === "quota" && !params.quotaFallbackReady);
  useEffect(() => {
    if (sessionId && quotaWall) markZaicodeQuotaWall(sessionId, error?.at);
    else if (sessionId && params.quotaFallbackReady) clearZaicodeQuotaWall(sessionId);
  }, [quotaWall, sessionId, errorKey, error?.at, params.quotaFallbackReady]);
  const effective = zaicodeEffectiveAutoRetry(prefs, params.projectKey ?? "", sessionId, { sessionMode, halted });
  const mayAutoSend = effective.enabled;
  // T-494: the pane asks the same verdict the background owner asks. A
  // request-shaped failure whose verdict forbids an identical resend blocks the
  // countdown here too, so an OPENED session is not re-sent up to the hard cap
  // while the hidden one is correctly vetoed.
  const invalidRequestVerdict = error ? zaicodeInvalidRequestVerdictOfError(error) : undefined;
  // The banner reads the same block the button shows (SRC-162): one projection, one answer.
  const blockedBy: ZaicodeAutoRetryBlockedBy | null = zaicodeAutoRetryBlockFor(error, {
    effectiveBlock: effective.block,
    quotaWall,
  });
  const actionRef = useRef(action);
  actionRef.current = action;
  const actionKey = action ? `${action.kind}:${action.target.rowId}:${action.target.entityId}` : null;
  const busy = phase === "running" || phase === "prewarming";
  const attempts = sessionId ? zaicodeAutoRetryAttempts(sessionId) : 0;
  // T-240/W2-002：reload 不能用空的 React state 覆盖已落盘的「停止本次错误」。
  const stoppedThisError = Boolean(errorKey) &&
    (stoppedKey === errorKey || isZaicodeAutoRetryStopped(errorKey) ||
      Boolean(sessionId && isZaicodeAutoRetryStoppedForSession(sessionId)));

  useEffect(() => {
    if (sessionId && busy) clearZaicodeAutoRetryStoppedForSession(sessionId);
  }, [busy, sessionId]);

  // A clean finish resets the budget AND settles the retry it belonged to.
  useEffect(() => {
    if (sessionId && !error && phase === "completedSuccess") {
      resetZaicodeAutoRetryAttempt(sessionId);
      clearZaicodeQuotaWall(sessionId);
      // T-524 (P0): the attempt finished cleanly, so its Host episode and its
      // durable local deadline are terminal facts now. Leaving them armed let a
      // due event (or a reloaded window) resend a request that had already been
      // answered.
      clearZaicodeRetryDeadline(sessionId);
      const episode = hostEpisodeRef.current;
      hostEpisodeRef.current = null;
      if (episode && zaicodeHostRetrySchedulingAvailable()) {
        void cancelZaicodeHostRetryEpisode(episode.episodeId);
      }
    }
  }, [error, phase, sessionId]);

  const run = useCallback(
    (counted: boolean) => {
      const current = actionRef.current;
      const id = runRef.current.sessionId;
      if (!current || !id) return;
      if (counted && !zaicodeEffectiveAutoRetryFor(runRef.current.projectKey ?? "", id).enabled) return;
      if (counted && isZaicodeAutoRetryStoppedForSession(id)) return;
      // T-524 (P0): the goal this failure belonged to reached its terminal state
      // after the failure was reported. Recheck it against the live brief at the
      // dispatch itself -- an automatic retry may never resend closed work.
      if (counted) {
        const episode = hostEpisodeRef.current;
        if (
          zaicodeGoalTerminalBlocksAutomaticSend({
            goalTerminalAtReport: episode?.goalTerminalAtReport ?? false,
            goalTerminalNow: zaicodeGoalTerminalForSession(id),
          })
        ) {
          setNextAt(null);
          clearZaicodeRetryDeadline(id);
          hostEpisodeRef.current = null;
          if (episode && zaicodeHostRetrySchedulingAvailable()) {
            void cancelZaicodeHostRetryEpisode(episode.episodeId);
          }
          useZaicodeRetryLedger.getState().clear(id);
          logger.info("[zaicode] auto-retry settled on a terminal goal", { sessionId: id });
          return;
        }
      }
      if (counted) bumpZaicodeAutoRetryAttempt(id);
      setNextAt(null);
      // The deadline being waited out is consumed by this attempt; keeping it
      // would let a remount resume a countdown for a request already sent.
      clearZaicodeRetryDeadline(id);
      forceRender((value) => value + 1);
      logger.info("[zaicode] auto-retry", {
        sessionId: id,
        kind: current.kind,
        attempt: zaicodeAutoRetryAttempts(id),
      });
      let promise: Promise<unknown>;
      try {
        promise = Promise.resolve(
          current.kind === "retry"
            ? runRef.current.retry(current.target)
            : runRef.current.edit(current.target, current.text),
        );
      } catch (caught) {
        // A throw before a promise exists means the request NEVER left the client.
        // Hand the attempt back and re-arm: consuming the budget here would drain
        // the retries on failures that cost nothing to repeat. The throw itself is
        // still counted, so a surface that throws on every call cannot retry for ever.
        if (counted) refundZaicodeAutoRetryAttempt(id);
        const failures = bumpZaicodeSubmitFailure(id);
        logger.warn("[zaicode] auto-retry failed to submit", {
          error: caught instanceof Error ? caught.message : String(caught),
          leftClient: false,
          submitFailures: failures,
        });
        if (failures < maxAttemptsRef.current) rearm("submit-threw-before-dispatch");
        return;
      }
      // A promise exists: this submit at least produced one, so the
      // never-left-the-client streak starts over.
      clearZaicodeSubmitFailures(id);
      void promise.catch((caught: unknown) => {
        logger.warn("[zaicode] auto-retry failed to submit", {
          error: caught instanceof Error ? caught.message : String(caught),
          leftClient: "unknown",
        });
        // The attempt stands (it may have reached the provider), but the countdown
        // must not vanish with it: re-arm so the next attempt is actually scheduled.
        // If the budget is spent the `exhausted` gate stops the loop instead.
        rearm("submit-rejected");
      });
    },
    [rearm],
  );

  const exhausted = Boolean(error && action && attempts >= maxAttempts);
  const armed =
    enabled &&
    blockedBy === null &&
    Boolean(sessionId && error && errorKey && actionKey) &&
    !busy &&
    !exhausted &&
    !stoppedThisError;

  // The pane claims the session only while it is really in charge of it
  // (zaicodeAutoRetryPaneClaims); otherwise the background retry host (SRC-051)
  // keeps covering it even though a pane is mounted.
  const claims = zaicodeAutoRetryPaneClaims({
    hasSession: Boolean(sessionId),
    enabled,
    hasError: Boolean(error),
    retryable: Boolean(error && blockedBy === null && isZaicodeAutoRetryableError(error, params.quotaFallbackReady)),
    armed,
    stoppedThisError,
  });
  useEffect(() => {
    if (!sessionId || !claims) return undefined;
    localPanes.add(sessionId);
    return () => {
      localPanes.delete(sessionId);
    };
  }, [claims, sessionId]);

  useEffect(() => {
    if (!armed || !sessionId || !errorKey) {
      setNextAt(null);
      if (sessionId) clearZaicodeRetryDeadline(sessionId);
      return;
    }
    const episode = errorKey;
    // T-517: the delay is derived by a pure function, and every input that function
    // reads is a dependency of this effect. Deriving it inline is what allowed
    // Retry-After and a fallback route to change the wait without re-arming it.
    const retryAfterMs = error?.attribution?.retryAfterMs;
    const quotaFallbackReady = Boolean(params.quotaFallbackReady);
    const delay = zaicodeAutoRetryDelay({ intervalSec, retryAfterMs, quotaFallbackReady });
    // T-517: a countdown that only lived in this effect was lost whenever the pane
    // remounted (a tab switch, a reload, a reopened window) -- the cleanup ran, the
    // timer died, and the fresh effect started a full new wait from scratch. Resuming
    // the DURABLE deadline for this same episode keeps the remaining wait; an elapsed
    // or stale-episode deadline is dropped by the reader, which yields a fresh delay.
    const at = zaicodeAutoRetryDeadline({
      intervalSec,
      retryAfterMs,
      quotaFallbackReady,
      now: Date.now(),
      sessionId,
      episode,
    });
    setNextAt(at);
    setZaicodeRetryDeadline(sessionId, at, episode, delay);
    // Every scheduled knock is in the ledger the sidebar shows (and can stop).
    useZaicodeRetryLedger.getState().set({
      sessionId,
      title: "this chat",
      nextAt: at,
      attempt: zaicodeAutoRetryAttempts(sessionId) + 1,
      source: "chat",
      reason: rearmReason ?? undefined,
    });
    // SRC-372/T-520 P0-D: the desktop Host owns retry deadlines. The renderer
    // reports the failure and dispatches only when the Host says the episode is
    // due and grants the claim, so a hidden, throttled or reloaded window can no
    // longer stretch or drop the retry. Runtimes without the Host scheduler keep
    // the supported local timer.
    const hostProjectKey = params.projectKey;
    if (hostProjectKey && episode && zaicodeHostRetrySchedulingAvailable()) {
      const hostSessionId = sessionId;
      const hostEpisodeId = zaicodeHostRetryEpisodeId(hostProjectKey, hostSessionId, episode);
      // T-524 (P0): remember the episode and whether the goal was ALREADY
      // terminal when the failure was reported. Only a goal that becomes
      // terminal afterwards may settle a pending automatic retry.
      hostEpisodeRef.current = {
        episodeId: hostEpisodeId,
        goalTerminalAtReport: zaicodeGoalTerminalForSession(hostSessionId),
      };
      void reportZaicodeHostRetryFailure({
        projectKey: hostProjectKey,
        sessionId: hostSessionId,
        commandId: episode,
        reason: rearmReason ?? "auto retry",
        failureKind:
          blockedBy === "invalid-request"
            ? "permanent"
            : retryAfterMs
              ? "rate_limit"
              : "transient",
        ...(retryAfterMs ? { retryAfterMs } : {}),
      });
      const unsubscribe = subscribeZaicodeHostRetryDue((due) => {
        if (due.episodeId !== hostEpisodeId) return;
        void (async () => {
          if (!(await claimZaicodeHostRetryEpisode(due.episodeId))) return;
          // T-524 (P0): a due event delivered after the goal reached its
          // terminal state is stale; the claim is released as a cancel instead
          // of resending closed work. `run` rechecks again at dispatch.
          if (
            zaicodeGoalTerminalBlocksAutomaticSend({
              goalTerminalAtReport: hostEpisodeRef.current?.goalTerminalAtReport ?? false,
              goalTerminalNow: zaicodeGoalTerminalForSession(hostSessionId),
            })
          ) {
            void cancelZaicodeHostRetryEpisode(due.episodeId);
            return;
          }
          run(true);
        })();
      });
      return () => {
        unsubscribe();
        useZaicodeRetryLedger.getState().clear(sessionId);
      };
    }
    const wait = Math.max(0, at - Date.now());
    const timer = window.setTimeout(() => run(true), wait);
    return () => {
      window.clearTimeout(timer);
      useZaicodeRetryLedger.getState().clear(sessionId);
    };
    // T-517: every input that decides `delay` is a dependency. Retry-After arriving
    // after the first render, or a fallback route becoming ready, used to change the
    // wait without re-running the effect, leaving a countdown that no longer matched
    // the deadline it displayed.
    // errorKey/actionKey：同一个错误只排一次；新的失败（新 at）重新计时。
  }, [armed, actionKey, errorKey, error?.attribution?.retryAfterMs, params.quotaFallbackReady, intervalSec, rearmReason, run, sessionId]);

  return {
    projectKey: params.projectKey,
    sessionId,
    effectiveEnabled: mayAutoSend,
    nextAt: armed ? nextAt : null,
    attempts,
    maxAttempts,
    exhausted,
    available: Boolean(action && sessionId && !busy),
    armed,
    blockedBy,
    ...(blockedBy === "invalid-request" && invalidRequestVerdict
      ? { blockedWhy: zaicodeRecoveryReasonOf(invalidRequestVerdict.classification.decision) }
      : {}),
    retryNow: () => run(false),
    stop: () => {
      stopZaicodeAutoRetryForError(errorKey);
      setStoppedKey(errorKey);
      hostEpisodeRef.current = null;
      // A user stop must also cancel the Host-owned episode, or it would fire
      // later from a window the operator already stopped.
      if (sessionId && errorKey && params.projectKey && zaicodeHostRetrySchedulingAvailable()) {
        void cancelZaicodeHostRetryEpisode(
          zaicodeHostRetryEpisodeId(params.projectKey, sessionId, errorKey),
        );
      }
    },
  };
}
