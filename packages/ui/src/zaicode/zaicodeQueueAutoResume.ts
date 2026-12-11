import { useEffect } from "react";
import type { SessionPhase } from "@zcode/shared/zcode-protocol-v4";
import {
  zaicodeQueueFailureCodesByClass,
  zaicodeQueueFailureRule,
} from "@zcode/shared/zaicode-queue-failure";
import { logger } from "@/logger.js";
import {
  useZaicodeAutoContinue,
  zaicodeAutoContinueModeFor,
  type ZaicodeAutoContinueMode,
} from "./zaicodeAutoContinue.js";
import {
  useZaicodeRetryLedger,
  zaicodeEffectiveAutoRetry,
  zaicodeRetryDelayMs,
  zaicodeRetryLimit,
  type ZaicodeAutoRetryPrefs,
} from "./zaicodeRetryPolicy.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";
import { isZaicodeAutoRetryStoppedForSession } from "./zaicodeAutoRetry.js";
import {
  currentZaicodeRetrySafety,
  writeZaicodeRetrySafety,
  type ZaicodeQueueRetryEpisode,
} from "./zaicodeRetrySafety.js";
import { isZaicodeCleanupInProgress } from "./zaicodeCleanupFence.js";

/**
 * SRC-081: "The queue was paused because the response failed: none of the promised
 * autonomy, no auto-continue in that case." A queued message (/goal cc all) sat behind
 * "Continue" until a person pressed it, even with Auto ON.
 *
 * An error-paused queue resumes by itself once the session is idle, under the SAME
 * effective retry projection as every other automatic send (zaicodeEffectiveAutoRetry:
 * the session's own mode, stop-all and the project/session/global retry
 * preference): one nominal interval per resume, at most ZAICODE_AUTO_RETRY_HARD_CAP resumes in a row, never
 * after a usage-limit wall, visible in the sidebar ledger, and one click there stops it.
 * A queue the operator paused by pressing Stop is not resumed when its head is
 * automation the Stop must stop. T-776: when the head is the operator's own
 * queued prompt, Stop only cancelled the response it was waiting behind, so it
 * resumes; the operator who turned retry off for this project or session is
 * still never resumed behind their back.
 *
 * T-360: Retry episodes are tracked explicitly per (sessionId, queueHeadId).
 * setAutoDrain(true) is only permission to drain, not proof that promotion succeeded;
 * therefore autoDrain === true does NOT clear the retry budget. An episode is only
 * cleared when the queue truly drains (queueItems === 0), when the queue head item
 * changes, or when the operator explicitly resumes.
 */

const episodesBySession = new Map<string, ZaicodeQueueRetryEpisode>(
  Object.entries(currentZaicodeRetrySafety().queueEpisodes ?? {}),
);

/** Resumes per session in a row; a queue that drains (or a clean finish) starts the count again. */
const resumesBySession = new Map<string, number>(
  Object.entries(currentZaicodeRetrySafety().queueResumes),
);

export function zaicodeQueueResumeAttempts(sessionId: string): number {
  const fromEpisode = episodesBySession.get(sessionId)?.attempts;
  if (fromEpisode !== undefined) return fromEpisode;
  const fromResumes = resumesBySession.get(sessionId);
  if (fromResumes !== undefined) return fromResumes;
  const safety = currentZaicodeRetrySafety();
  return safety.queueEpisodes?.[sessionId]?.attempts ?? safety.queueResumes[sessionId] ?? 0;
}

export function recordZaicodeQueueResumeAttempt(
  sessionId: string,
  params: {
    workspaceIdentity?: string;
    projectKey?: string;
    queueHeadId?: string;
    episodeId?: string;
    attempts?: number;
    pauseReasonCode?: string | null;
    lastOutcome?: "pending" | "accepted" | "rejected" | "refused";
    retryEligible?: boolean;
    operatorStopped?: boolean;
  } = {},
): number {
  const currentAttempts = zaicodeQueueResumeAttempts(sessionId);
  const nextAttempts = params.attempts ?? currentAttempts + 1;
  const existingEpisode = episodesBySession.get(sessionId);
  const episode: ZaicodeQueueRetryEpisode = {
    sessionId,
    workspaceIdentity: params.workspaceIdentity ?? existingEpisode?.workspaceIdentity,
    projectKey: params.projectKey ?? existingEpisode?.projectKey,
    queueHeadId: params.queueHeadId ?? existingEpisode?.queueHeadId ?? "unknown",
    episodeId: params.episodeId ?? existingEpisode?.episodeId ?? `ep-${sessionId}-${Date.now()}`,
    attempts: nextAttempts,
    lastReasonCode:
      params.pauseReasonCode !== undefined
        ? params.pauseReasonCode
        : (existingEpisode?.lastReasonCode ?? null),
    lastAttemptAt: Date.now(),
    lastOutcome: params.lastOutcome ?? existingEpisode?.lastOutcome ?? "pending",
    retryEligible: params.retryEligible ?? existingEpisode?.retryEligible ?? true,
    operatorStopped: params.operatorStopped ?? existingEpisode?.operatorStopped ?? false,
  };
  episodesBySession.set(sessionId, episode);
  resumesBySession.set(sessionId, nextAttempts);
  writeZaicodeRetrySafety({
    queueResumes: Object.fromEntries(resumesBySession),
    queueEpisodes: Object.fromEntries(episodesBySession),
  });
  return nextAttempts;
}

export function resetZaicodeQueueResume(sessionId: string): void {
  episodesBySession.delete(sessionId);
  resumesBySession.delete(sessionId);
  writeZaicodeRetrySafety({
    queueResumes: Object.fromEntries(resumesBySession),
    queueEpisodes: Object.fromEntries(episodesBySession),
  });
}

/**
 * Automatic recovery requests queue recovery WITHOUT resetting retry budget.
 */
export async function executeZaicodeQueueAutoResume(params: {
  sessionId: string;
  revision?: number;
  dispatchCommand: (
    type: "setAutoDrain",
    payload: { autoDrain: boolean },
    sessionId: string,
    revision?: number,
  ) => Promise<{ status: string; reasonCode?: string }>;
}): Promise<{ status: string; reasonCode?: string }> {
  return params.dispatchCommand(
    "setAutoDrain",
    { autoDrain: true },
    params.sessionId,
    params.revision,
  );
}

/**
 * Manual operator resume: reset retry budget only when Host accepts/confirms the manual command.
 *
 * T-712: after a long or failed turn the locally cached revision is often stale,
 * and the old single dispatch simply returned the stale ack: the banner kept
 * saying the queue was paused and Continue looked dead. Every attempt is
 * bounded, a stale ack is retried against the Host's own revisionAtDecision
 * (at most three times), and a Host that does not answer yields an explicit
 * timeout ack instead of leaving the button disabled forever.
 */
export const ZAICODE_QUEUE_MANUAL_RESUME_TIMEOUT_MS = 15_000;
export const ZAICODE_QUEUE_MANUAL_RESUME_ATTEMPTS = 3;

export interface ZaicodeQueueManualResumeAck {
  status: string;
  reasonCode?: string;
  revisionAtDecision?: number;
  message?: string | null;
}

const QUEUE_RESUME_TIMEOUT_CODE = "queue.resume.timeout";
const QUEUE_RESUME_TIMEOUT_MESSAGE = "The Host did not answer the queue resume; try again.";

async function withQueueResumeTimeout(
  operation: Promise<ZaicodeQueueManualResumeAck>,
  timeoutMs: number,
): Promise<ZaicodeQueueManualResumeAck> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<ZaicodeQueueManualResumeAck>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              status: "timeout",
              reasonCode: QUEUE_RESUME_TIMEOUT_CODE,
              message: QUEUE_RESUME_TIMEOUT_MESSAGE,
            }),
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeZaicodeQueueManualResume(params: {
  sessionId: string;
  revision?: number;
  dispatchCommand: (
    type: "setAutoDrain",
    payload: { autoDrain: boolean },
    sessionId: string,
    revision?: number,
  ) => Promise<ZaicodeQueueManualResumeAck>;
  timeoutMs?: number;
  attempts?: number;
}): Promise<ZaicodeQueueManualResumeAck> {
  const timeoutMs = params.timeoutMs ?? ZAICODE_QUEUE_MANUAL_RESUME_TIMEOUT_MS;
  const attempts = Math.max(1, params.attempts ?? ZAICODE_QUEUE_MANUAL_RESUME_ATTEMPTS);
  let revision = params.revision;
  let last: ZaicodeQueueManualResumeAck | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const ack = await withQueueResumeTimeout(
      params.dispatchCommand("setAutoDrain", { autoDrain: true }, params.sessionId, revision),
      timeoutMs,
    );
    last = ack;
    if (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate") {
      resetZaicodeQueueResume(params.sessionId);
      return ack;
    }
    // Only a plain stale revision has an authoritative retry base. A guard
    // refusal (authority expired/absent) would hit the same gate again, and a
    // timeout is final for this click: the operator sees the real reason.
    if (
      ack.status === "stale" &&
      typeof ack.revisionAtDecision === "number" &&
      !String(ack.reasonCode ?? "").startsWith("guard.")
    ) {
      revision = ack.revisionAtDecision;
      continue;
    }
    return ack;
  }
  return last ?? { status: "stale", reasonCode: "queue.resume.stale" };
}

export interface ZaicodeQueueResumeFacts {
  hasSession: boolean;
  queueItems: number;
  autoDrain: boolean;
  pauseReason: string | null | undefined;
  pauseOrigin?: "user" | "system" | string | null;
  pauseReasonCode?: string | null;
  queueItemId?: string | null;
  originatingCommand?: string | null;
  /** T-776: the queued head was authored by the operator, not by automation. */
  operatorAuthoredHead?: boolean;
  phase: SessionPhase | null;
  /** The last error is a usage-limit wall. */
  quotaWall: boolean;
  mayAutoSend: boolean;
  attempts: number;
  maxAttempts: number;
}

export type QueuePauseClassification =
  | "transient"
  | "wait_for_condition"
  | "permanent"
  | "operator_required"
  | "unknown";

/**
 * T-647 / SAIHANDOFF-33 §10: these sets are DERIVED from the one producer-
 * consumer contract, never maintained here. Core persists `coreError.type`
 * into `pauseReasonCode`; this module used to keep its own whitelist, so every
 * newly persisted real Core code (`unknown_error`, `tool_execution_failed`, ...)
 * fell through to "unknown" and became a permanent manual hold.
 */
export const PERMANENT_REASON_CODES = new Set(zaicodeQueueFailureCodesByClass("permanent"));

export const OPERATOR_REQUIRED_REASON_CODES = new Set(
  zaicodeQueueFailureCodesByClass("operator_required"),
);

export const WAIT_FOR_CONDITION_REASON_CODES = new Set(
  zaicodeQueueFailureCodesByClass("wait_for_condition"),
);

export const TRANSIENT_REASON_CODES = new Set(zaicodeQueueFailureCodesByClass("transient"));

export const NON_RECOVERABLE_QUEUE_REASONS = new Set(["stopped", "manual"]);

export const NON_RECOVERABLE_REASON_CODES = new Set([
  ...PERMANENT_REASON_CODES,
  ...OPERATOR_REQUIRED_REASON_CODES,
]);

export function classifyQueuePause(facts: {
  pauseReason?: string | null;
  pauseOrigin?: "user" | "system" | string | null;
  pauseReasonCode?: string | null;
  quotaWall?: boolean;
}): QueuePauseClassification {
  if (facts.quotaWall) return "wait_for_condition";
  if (facts.pauseReason === "stopped" || facts.pauseReasonCode === "operator_stopped")
    return "permanent";
  if (
    facts.pauseOrigin === "user" ||
    facts.pauseReason === "manual" ||
    facts.pauseReasonCode === "operator_paused"
  )
    return "operator_required";

  const code = facts.pauseReasonCode;
  if (!code) {
    if (
      facts.pauseReason === "error" ||
      facts.pauseReason === "system_error" ||
      facts.pauseOrigin === "system"
    ) {
      return "transient";
    }
    return "unknown";
  }

  return zaicodeQueueFailureRule(code).class;
}

export function isQueuePauseRecoverable(facts: {
  pauseReason?: string | null;
  pauseOrigin?: "user" | "system" | string | null;
  pauseReasonCode?: string | null;
  quotaWall?: boolean;
  /** T-776: a paused stop whose head is the operator's own prompt only stopped the response. */
  operatorAuthoredHead?: boolean;
}): boolean {
  if (
    facts.operatorAuthoredHead === true &&
    facts.pauseReasonCode === "operator_stopped" &&
    facts.pauseReason !== "manual"
  ) {
    return true;
  }
  if (facts.pauseReason !== "error" && facts.pauseReason !== "system_error") {
    if (facts.pauseReason === "stopped" || facts.pauseReason === "manual") {
      return false;
    }
  }
  return classifyQueuePause(facts) === "transient";
}

/** Pure: should an error-paused queue resume by itself now? */
export function zaicodeQueueMayAutoResume(facts: ZaicodeQueueResumeFacts): boolean {
  if (isZaicodeCleanupInProgress()) return false;
  if (!facts.hasSession || facts.queueItems === 0 || facts.autoDrain) return false;
  if (!isQueuePauseRecoverable(facts)) return false;
  if (facts.phase === "running" || facts.phase === "prewarming") return false;
  if (facts.quotaWall || !facts.mayAutoSend) return false;
  return facts.attempts < facts.maxAttempts;
}

export {
  zaicodeQueuePauseBannerMode,
  type ZaicodeQueuePauseBannerMode,
} from "@zcode/shared/zaicode-queue-failure";

/**
 * The one gate this owner asks before it resumes an error-paused queue.
 */
export function zaicodeQueueAutoSendAllowed(input: {
  enabled: boolean;
  halted: boolean;
  projectKey: string;
  sessionId: string | null;
  prefs: ZaicodeAutoRetryPrefs;
  sessionMode: ZaicodeAutoContinueMode | undefined;
}): boolean {
  if (!input.enabled || input.halted) return false;
  return zaicodeEffectiveAutoRetry(input.prefs, input.projectKey, input.sessionId, {
    sessionMode: input.sessionMode,
    halted: input.halted,
  }).enabled;
}

export function useZaicodeQueueAutoResume(params: {
  enabled: boolean;
  sessionId: string | null;
  /** The project that owns the session: the retry preference is scoped to it. */
  projectKey: string;
  queueItems: number;
  autoDrain: boolean;
  pauseReason: string | null | undefined;
  pauseOrigin?: "user" | "system" | string | null;
  pauseReasonCode?: string | null;
  queueItemId?: string | null;
  originatingCommand?: string | null;
  /** T-776: the queued head is the operator's own prompt (real_user/operator_ingress). */
  operatorAuthoredHead?: boolean;
  phase: SessionPhase | null;
  quotaWall: boolean;
  resume: () => Promise<unknown> | void;
}): { autoResumeScheduled: boolean } {
  const {
    enabled,
    sessionId,
    projectKey,
    queueItems,
    autoDrain,
    pauseReason,
    pauseOrigin,
    pauseReasonCode,
    queueItemId,
    originatingCommand,
    operatorAuthoredHead,
    phase,
    quotaWall,
    resume,
  } = params;
  const autoRetry = useZaicodeUiPrefs((state) => state.autoRetry);
  const autoRetryScope = useZaicodeUiPrefs((state) => state.autoRetryScope);
  const autoRetryProjects = useZaicodeUiPrefs((state) => state.autoRetryProjects);
  const autoRetrySessions = useZaicodeUiPrefs((state) => state.autoRetrySessions);
  const intervalSec = useZaicodeUiPrefs((state) => state.autoRetryIntervalSec);
  const maxAttempts = zaicodeRetryLimit(useZaicodeUiPrefs((state) => state.autoRetryMaxAttempts));
  const sessionMode = useZaicodeAutoContinue((state) =>
    sessionId ? state.modes[sessionId] : undefined,
  );
  const halted = useZaicodeRetryLedger((state) => state.halted);

  // Episode lifecycle management:
  // A truly drained queue (queueItems === 0 && phase !== null) clears the episode.
  // A queue head item replacement (queueItemId !== episode.queueHeadId) resets the episode for the new item.
  // CRITICAL: autoDrain === true does NOT clear the episode; setAutoDrain(true) is only permission to drain.
  useEffect(() => {
    if (!sessionId || phase === null) return;
    if (queueItems === 0) {
      if (episodesBySession.has(sessionId) || resumesBySession.has(sessionId)) {
        episodesBySession.delete(sessionId);
        resumesBySession.delete(sessionId);
        writeZaicodeRetrySafety({
          queueResumes: Object.fromEntries(resumesBySession),
          queueEpisodes: Object.fromEntries(episodesBySession),
        });
      }
    } else if (queueItemId) {
      const current = episodesBySession.get(sessionId);
      if (current && current.queueHeadId !== queueItemId) {
        episodesBySession.delete(sessionId);
        resumesBySession.delete(sessionId);
        writeZaicodeRetrySafety({
          queueResumes: Object.fromEntries(resumesBySession),
          queueEpisodes: Object.fromEntries(episodesBySession),
        });
      }
    }
  }, [phase, queueItemId, queueItems, sessionId]);

  const attempts = sessionId ? zaicodeQueueResumeAttempts(sessionId) : 0;
  const allowed = zaicodeQueueMayAutoResume({
    hasSession: Boolean(sessionId),
    queueItems,
    autoDrain,
    pauseReason,
    pauseOrigin,
    pauseReasonCode,
    queueItemId,
    originatingCommand,
    operatorAuthoredHead,
    phase,
    quotaWall,
    mayAutoSend:
      !(sessionId && isZaicodeAutoRetryStoppedForSession(sessionId)) &&
      zaicodeQueueAutoSendAllowed({
        enabled,
        halted,
        projectKey,
        sessionId,
        prefs: { autoRetry, autoRetryScope, autoRetryProjects, autoRetrySessions },
        sessionMode,
      }),
    attempts,
    maxAttempts,
  });

  useEffect(() => {
    if (!allowed || !sessionId) return undefined;
    // T-776: an operator-authored head only lost the response it was waiting
    // behind; resume its queue immediately instead of adding the retry delay.
    const operatorResume = operatorAuthoredHead === true && pauseReasonCode === "operator_stopped";
    const delay = operatorResume ? 0 : zaicodeRetryDelayMs(Math.min(intervalSec, 20));
    const at = Date.now() + delay;
    useZaicodeRetryLedger.getState().set({
      sessionId,
      title: "queued message",
      nextAt: at,
      attempt: attempts + 1,
      source: "chat",
    });
    const timer = window.setTimeout(() => {
      if (
        isZaicodeAutoRetryStoppedForSession(sessionId) ||
        !zaicodeQueueAutoSendAllowed({
          enabled,
          halted: useZaicodeRetryLedger.getState().halted,
          projectKey,
          sessionId,
          prefs: useZaicodeUiPrefs.getState(),
          sessionMode: zaicodeAutoContinueModeFor(sessionId),
        })
      )
        return;

      const nextAttempts = recordZaicodeQueueResumeAttempt(sessionId, {
        projectKey,
        queueHeadId: queueItemId ?? "unknown",
        attempts: attempts + 1,
        pauseReasonCode,
      });

      useZaicodeRetryLedger.getState().clear(sessionId);
      logger.info("[zaicode] queue auto-resume", {
        sessionId,
        queueItemId: queueItemId ?? null,
        pauseOrigin: pauseOrigin ?? "system",
        reasonCode: pauseReasonCode ?? null,
        originatingCommand: originatingCommand ?? null,
        hostAcknowledgement: "pending_resume",
        recoveryEligibility: true,
        attempt: nextAttempts,
      });
      void Promise.resolve(resume()).catch((error: unknown) =>
        logger.warn("[zaicode] queue auto-resume failed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }, delay);
    return () => {
      window.clearTimeout(timer);
      useZaicodeRetryLedger.getState().clear(sessionId);
    };
  }, [
    allowed,
    attempts,
    enabled,
    intervalSec,
    operatorAuthoredHead,
    originatingCommand,
    pauseOrigin,
    pauseReasonCode,
    projectKey,
    queueItemId,
    resume,
    sessionId,
  ]);

  return { autoResumeScheduled: Boolean(allowed && sessionId) };
}
