import {
  ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY,
  normalizeZaicodeQueueRecoveryPolicy,
  zaicodeQueueFailureCondition,
  zaicodeQueueFailureRule,
  zaicodeQueueRecoveryStageIsDelivered,
  type ZaicodeQueueCondition,
  type ZaicodeQueueRecoveryEvidence,
  type ZaicodeQueueRecoveryPolicy,
  type ZaicodeQueueRecoveryStage,
} from "@zcode/shared/zaicode-queue-failure";

/**
 * T-647 / SAIHANDOFF-33 §11, extended by T-649 §4-§9.
 *
 * The renderer hooks (`zaicodeQueueAutoResume`, `zaicodeQueueRetryWatch`) are
 * no longer the only recovery authority: this Host sweep reads the DURABLE
 * queue pause facts, applies the same shared failure contract, and clears the
 * pause through the session's own canonical path, so delivery survives a
 * disconnected renderer.
 *
 * It is a re-evaluation, never new authority:
 *  - an operator Stop/Pause (origin `user`, reason `stopped`/`manual`) is never
 *    overridden;
 *  - permanent and operator-required causes are left for a person;
 *  - an unmapped cause gets a BOUNDED diagnostic budget, not a silent hold and
 *    not an endless retry;
 *  - a `wait_for_condition` cause waits for its named condition and permits at
 *    most one bounded probe per condition window;
 *  - the caller's `clearPause` must re-read the durable fact atomically before
 *    flipping the authorization bit, so a Stop that lands mid-sweep wins.
 *
 * T-649 §4: one unresolved dependency must not stop every other session. Each
 * session owns an independent, bounded recovery operation. A hung operation
 * keeps its stable identity and its in-flight flag, so later ticks do not
 * duplicate the mutation, while unrelated sessions continue. The caller
 * stopping its wait is not cancellation: the raw promise keeps its ownership
 * until it actually settles.
 *
 * T-649 §5: a resolved drain promise is not delivery evidence. Only an
 * authoritative input-commit/consume stage increments `delivered`; a void
 * drain returns OUTCOME_UNCONFIRMED and the caller may corroborate it through
 * `observeDelivery`.
 */

export interface HostQueueRecoverySession {
  sessionId: string;
  /** T-653: the session's project, so the policy mirror can resolve its override. */
  projectId?: string;
  autoDrain: boolean;
  /** Durable pending input count; 0 means nothing to recover. */
  itemCount: number;
  headItemId?: string;
  pauseReason?: string;
  pauseOrigin?: string;
  pauseReasonCode?: string;
  /** Durable write time of the pause episode, when the store exposes it. */
  pausedAt?: number;
}

export type HostQueueRecoveryAction = "deliver" | "diagnose" | "condition" | "hold";

export interface HostQueueRecoveryPlan {
  action: HostQueueRecoveryAction;
  /** Raw producer identity being judged, for the diagnostic line. */
  reasonCode: string | null;
  reason: string;
  /** For `condition`: the named watcher and its recheck cadence. */
  condition?: ZaicodeQueueCondition;
  /** For `condition`: earliest honest probe time. */
  notBefore?: number;
  /**
   * A queue that is already authorized to drain. This is normal delivery, not
   * a recovery attempt: it must not consume the bounded recovery budget, and
   * there is no pause to clear.
   */
  normalDelivery?: boolean;
}

/** Delivery attempts per queue head inside one Host process. */
export const HOST_QUEUE_RECOVERY_MAX_ATTEMPTS = 5;

/** Upper bound for one session's recovery operation before its caller moves on. */
export const HOST_QUEUE_RECOVERY_OPERATION_TIMEOUT_MS = 30_000;

/** Bounded resident ledgers; multiday operation must not grow without limit. */
const HOST_QUEUE_RECOVERY_LEDGER_LIMIT = 1_024;
const HOST_QUEUE_RECOVERY_PAGE_SIZE = 100;

/**
 * Pure decision for one stored session.
 *
 * `attempts` is the per-head count already spent by THIS process; the caller
 * owns the map so a restart starts a fresh bounded window (a restart is a new
 * process, not an unbounded loop inside one).
 *
 * `conditionReady` is the answer of a real Host watcher when one exists: true
 * authorizes one bounded probe, false keeps the queue parked until the watcher
 * or the cooldown says otherwise, null means no watcher is available.
 */
export function planHostQueueRecovery(input: {
  session: HostQueueRecoverySession;
  attempts: number;
  policy?: Partial<ZaicodeQueueRecoveryPolicy> | null;
  now?: number;
  conditionReady?: boolean | null;
  /**
   * §11: first time THIS process observed the episode. A legacy row has no
   * durable `pausedAt`; anchoring the cooldown to `now` on every pass pushed
   * the deadline forward forever. A stable anchor lets the window elapse.
   */
  observedAt?: number;
}): HostQueueRecoveryPlan {
  const { session } = input;
  const policy = normalizeZaicodeQueueRecoveryPolicy(
    input.policy ?? ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY,
  );
  const reasonCode = session.pauseReasonCode?.trim() ? session.pauseReasonCode.trim() : null;
  if (session.itemCount <= 0) {
    return { action: "hold", reasonCode, reason: "no queued input to recover" };
  }
  if (session.autoDrain) {
    // T-649: normal delivery is not a recovery. It has no pause to clear and no
    // recovery budget; the canonical admission gate still decides whether the
    // head may run, and a refusal writes its own durable pause.
    return {
      action: "deliver",
      reasonCode,
      reason: "the queue is authorized to drain; deliver the admitted head",
      normalDelivery: true,
    };
  }
  if (
    session.pauseOrigin === "user" ||
    session.pauseReason === "stopped" ||
    session.pauseReason === "manual"
  ) {
    return { action: "hold", reasonCode, reason: "an operator decision holds this queue" };
  }
  if (!policy.deliveryEnabled) {
    return {
      action: "hold",
      reasonCode,
      reason: `automatic delivery is disabled by the effective retry preference (${policy.source})`,
    };
  }
  const rule = zaicodeQueueFailureRule(reasonCode);
  // A `wait_for_condition` cause is not permanently ineligible: its NEXT valid
  // queued input may be delivered once the named condition changes. The class
  // branch therefore owns it before the deliveryEligible test, which describes
  // a permanent refusal.
  if (rule.operatorActionRequired && rule.class !== "wait_for_condition") {
    return { action: "hold", reasonCode, reason: rule.detail };
  }
  if (rule.class === "wait_for_condition") {
    const condition = zaicodeQueueFailureCondition(reasonCode);
    if (!condition) {
      return { action: "hold", reasonCode, reason: rule.detail };
    }
    if (input.conditionReady === true) {
      if (input.attempts >= policy.maxDeliveryAttempts) {
        return {
          action: "hold",
          reasonCode,
          reason: `condition probe budget spent (${input.attempts}/${policy.maxDeliveryAttempts}): ${rule.detail}`,
        };
      }
      return {
        action: "deliver",
        reasonCode,
        reason: `the ${condition.kind} watcher reports the condition restored; ${rule.detail}`,
      };
    }
    if (input.attempts >= policy.maxDeliveryAttempts) {
      return {
        action: "hold",
        reasonCode,
        reason: `condition probes exhausted (${input.attempts}/${policy.maxDeliveryAttempts}): ${rule.detail}`,
      };
    }
    const now = input.now ?? Date.now();
    const pausedAt = Number.isFinite(session.pausedAt) ? (session.pausedAt as number) : 0;
    // A legacy row without a durable episode time cannot prove the wall is
    // fresh, and `now + cooldown` on every pass would never elapse. The first
    // observation of the episode anchors the wall instead; the anchor is stable
    // for as long as this head owns the session.
    const anchor =
      pausedAt > 0
        ? pausedAt
        : Number.isFinite(input.observedAt)
          ? (input.observedAt as number)
          : now;
    const notBefore = anchor + condition.cooldownMs;
    if (input.conditionReady === false || now < notBefore) {
      return {
        action: "condition",
        reasonCode,
        reason: `${condition.detail} (${condition.kind})`,
        condition,
        notBefore: input.conditionReady === false ? Math.max(notBefore, now + condition.cooldownMs) : notBefore,
      };
    }
    // One bounded probe per window. A fresh failure rewrites the durable pause
    // timestamp, which starts the next window; nothing is re-submitted earlier.
    return {
      action: "diagnose",
      reasonCode,
      reason: `condition window elapsed; one bounded ${condition.kind} probe: ${condition.detail}`,
      condition,
      notBefore: now + condition.cooldownMs,
    };
  }
  if (!rule.deliveryEligible) {
    return { action: "hold", reasonCode, reason: rule.detail };
  }
  if (rule.class === "unknown") {
    if (input.attempts >= policy.maxDiagnosticAttempts) {
      return {
        action: "hold",
        reasonCode,
        reason: `diagnostic budget spent (${input.attempts}/${policy.maxDiagnosticAttempts}): ${rule.detail}`,
      };
    }
    return { action: "diagnose", reasonCode, reason: rule.detail };
  }
  if (rule.class !== "transient") {
    return { action: "hold", reasonCode, reason: rule.detail };
  }
  if (input.attempts >= policy.maxDeliveryAttempts) {
    return {
      action: "hold",
      reasonCode,
      reason: `delivery attempts exhausted (${input.attempts}/${policy.maxDeliveryAttempts})`,
    };
  }
  return { action: "deliver", reasonCode, reason: rule.detail };
}

export interface HostQueueRecoveryListInput {
  limit: number;
  /** SAIHANDOFF T-649 §9: rotating durable cursor, so older queues are not starved. */
  cursor?: string;
}

export interface HostQueueRecoveryPage {
  sessions: HostQueueRecoverySession[];
  nextCursor?: string;
}

export interface HostQueueRecoveryOperationOptions {
  signal?: AbortSignal;
  operationId?: string;
  /** Queue head this operation was planned for. */
  headItemId?: string;
}

export interface HostQueueRecoveryDeps {
  /**
   * Durable, non-live-safe: pages stored sessions that hold a paused queue.
   * An array is accepted for older stores; the sweep then rotates it itself.
   */
  listPausedSessions(
    input?: HostQueueRecoveryListInput,
  ): Promise<HostQueueRecoveryPage | HostQueueRecoverySession[]>;
  /**
   * T-649: every stored session with admitted queued input, including normal
   * (autoDrain=true) queues. Normal delivery must not depend on a particular
   * turn-completion callback: a missed one used to leave a visible queue idle
   * forever with no pause fact to recover.
   */
  listQueuedSessions?(): Promise<HostQueueRecoverySession[]>;
  isLive(sessionId: string): boolean;
  /** A live turn owns the queue; the sweep must not contend with it. */
  isBusy(sessionId: string): boolean;
  /**
   * Activate a stored session without a client. Returns false when the Host
   * could not resume it; nothing is then cleared or delivered.
   */
  resume(sessionId: string, options?: HostQueueRecoveryOperationOptions): Promise<boolean>;
  /**
   * Atomically re-read the durable fact and flip autoDrain only while it is
   * still the same system pause. Returns false when a Stop/Pause/new head won.
   */
  clearPause(
    sessionId: string,
    expected: {
      headItemId?: string;
      reasonCode: string | null;
      /** Durable pause episode the plan was made from; a newer write loses the CAS. */
      pausedAt?: number;
      operationId?: string;
    },
    options?: HostQueueRecoveryOperationOptions,
  ): Promise<boolean>;
  /**
   * Drive the canonical drain gate; refuses on its own if admission says no.
   * Returns the authoritative settlement when the caller can observe it. A
   * void return is OUTCOME_UNCONFIRMED, never delivery.
   */
  drain(
    sessionId: string,
    options?: HostQueueRecoveryOperationOptions,
  ): Promise<ZaicodeQueueRecoveryEvidence | void>;
  /** Optional corroboration after a void/unknown drain, from the durable ledger. */
  observeDelivery?(
    sessionId: string,
    expected: { headItemId?: string; operationId?: string },
  ): Promise<ZaicodeQueueRecoveryEvidence | null>;
  /** One effective recovery policy for this session (Auto Retry projection). */
  resolvePolicy?(session: HostQueueRecoverySession): Partial<ZaicodeQueueRecoveryPolicy> | undefined;
  /**
   * §6: durable eligibility at the admission boundary. Checked before
   * activation and again right before promotion, so a session archived while
   * this pass was working cannot be admitted into a new turn.
   */
  isEligible?(sessionId: string): boolean | Promise<boolean>;
  /** Real condition watcher; true authorizes one bounded probe. */
  conditionReady?(
    session: HostQueueRecoverySession,
    condition: ZaicodeQueueCondition,
  ): boolean | Promise<boolean>;
  log?(event: string, detail: Record<string, unknown>): void;
  logWarn?(message: string, detail?: unknown): void;
  intervalMs?: number;
  /** Delay before the startup pass, so Host construction can finish first. */
  startupDelayMs?: number;
  /** How long one session operation may hold its caller before the sweep moves on. */
  operationTimeoutMs?: number;
  /**
   * §11: bound on one external observation (condition watcher, eligibility
   * read). A hung watcher must not stop later sessions in the same pass.
   */
  observationTimeoutMs?: number;
  pageSize?: number;
  now?(): number;
}

export interface HostQueueRecoveryPassResult {
  /** Authoritative input consumption only (INPUT_COMMITTED/INPUT_CONSUMED). */
  delivered: number;
  /** Diagnostic probes that did not prove consumption. */
  diagnosed: number;
  /** Operator/permanent/busy refusals and budget exhaustions. */
  held: number;
  /** DRAIN_AUTHORIZED / WAITING_ELIGIBILITY / PROMOTION_RESERVED. */
  authorized: number;
  /** Named-condition waits (parked, no mutation attempted). */
  waiting: number;
  /** Bounded operation did not settle in time; ownership stays with the operation. */
  unconfirmed: number;
  /** Recovery operation failed before authorization. */
  failed: number;
  /** A session already had this operation in flight; no duplicate mutation. */
  skipped: number;
}

export interface HostQueueRecoverySweep {
  /** One pass. Sessions recover independently; one hung session holds only itself. */
  tick(): Promise<HostQueueRecoveryPassResult>;
  start(): void;
  stop(): void;
  /**
   * A real condition or ownership change happened (host ready, foreground
   * settled, provider recovered, compaction finished). Re-evaluate eligible
   * queues now instead of waiting for the interval.
   */
  wake(reason?: string): void;
  /**
   * A durable admission just committed. Clears the idle window so the NEXT
   * scheduled pass sees it, but deliberately does not run a pass inside the
   * admission turn: that turn still owns the queue reservation, and promoting
   * the same item from here loses the reserve race and would pause the queue.
   */
  noteQueuedInput(reason?: string): void;
}

/**
 * T-649: the same sweep owns normal delivery and pause recovery. Five seconds
 * is the worst-case queue latency if a turn-completion callback is missed; the
 * pass is indexed SQL plus in-memory projection reads, and condition-gated
 * recovery still honours its own windows.
 */
export const HOST_QUEUE_RECOVERY_INTERVAL_MS = 5_000;

/**
 * §10: with no pending queue anywhere, a five-second durable scan is pure
 * overhead for days. An idle installation still ticks, but skips the store
 * reads until this window ends; a `wake()` (new admission, target settled,
 * foreground released) makes the next pass immediate.
 */
export const HOST_QUEUE_RECOVERY_IDLE_INTERVAL_MS = 30_000;

/** §11: one external observation may hold a pass no longer than this. */
export const HOST_QUEUE_RECOVERY_OBSERVATION_TIMEOUT_MS = 2_000;

/** After a refused activation, do not retry that cold resume on every tick. */
const HOST_QUEUE_RECOVERY_ACTIVATION_BACKOFF_MS = 60_000;

interface InFlightRecoveryOperation {
  operationId: string;
  headKey: string;
  timedOut: boolean;
  startedAt: number;
}

type BoundedOutcome<T> =
  | { kind: "settled"; value: T }
  | { kind: "rejected"; error: unknown }
  | { kind: "timeout" };

function boundedWait<T>(promise: Promise<T>, timeoutMs: number): Promise<BoundedOutcome<T>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise.then(
      (value) => ({ kind: "settled", value }) as const,
      (error) => ({ kind: "rejected", error }) as const,
    );
  }
  return new Promise<BoundedOutcome<T>>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ kind: "timeout" });
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ kind: "settled", value });
      },
      (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ kind: "rejected", error });
      },
    );
  });
}

function emptyResult(): HostQueueRecoveryPassResult {
  return {
    delivered: 0,
    diagnosed: 0,
    held: 0,
    authorized: 0,
    waiting: 0,
    unconfirmed: 0,
    failed: 0,
    skipped: 0,
  };
}

function unconfirmed(headItemId?: string, detail?: string): ZaicodeQueueRecoveryEvidence {
  return {
    stage: "OUTCOME_UNCONFIRMED",
    ...(headItemId ? { headItemId } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function createHostQueueRecoverySweep(
  deps: HostQueueRecoveryDeps,
): HostQueueRecoverySweep {
  const attemptsByHead = new Map<string, number>();
  const headBySession = new Map<string, string>();
  const inFlight = new Map<string, InFlightRecoveryOperation>();
  const conditionNotBefore = new Map<string, number>();
  /** §11: first observation of a legacy (timestamp-less) pause episode, by head. */
  const conditionAnchor = new Map<string, number>();
  /** §10: a refused cold activation waits before the next attempt. */
  const activationBlockedUntil = new Map<string, number>();
  let idleSkipUntil = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let startupTimer: ReturnType<typeof setTimeout> | null = null;
  let conditionTimer: ReturnType<typeof setTimeout> | null = null;
  let nextConditionCheckAt = 0;
  let cursor: string | undefined;
  let legacyRotation = 0;
  let started = false;

  const now = (): number => deps.now?.() ?? Date.now();

  const headKey = (session: HostQueueRecoverySession): string =>
    `${session.sessionId}:${session.headItemId ?? session.pauseReasonCode ?? "unknown"}`;

  const rememberHead = (session: HostQueueRecoverySession): void => {
    const sessionId = session.sessionId;
    const nextKey = headKey(session);
    const previous = headBySession.get(sessionId);
    if (previous && previous !== nextKey) {
      attemptsByHead.delete(previous);
      conditionNotBefore.delete(sessionId);
      conditionAnchor.delete(previous);
      activationBlockedUntil.delete(sessionId);
    }
    headBySession.set(sessionId, nextKey);
  };

  const pruneLedgers = (): void => {
    while (attemptsByHead.size > HOST_QUEUE_RECOVERY_LEDGER_LIMIT) {
      const oldest = attemptsByHead.keys().next().value;
      if (oldest === undefined) break;
      attemptsByHead.delete(oldest);
    }
    while (headBySession.size > HOST_QUEUE_RECOVERY_LEDGER_LIMIT) {
      const oldest = headBySession.keys().next().value;
      if (oldest === undefined) break;
      headBySession.delete(oldest);
    }
    while (conditionNotBefore.size > HOST_QUEUE_RECOVERY_LEDGER_LIMIT) {
      const oldest = conditionNotBefore.keys().next().value;
      if (oldest === undefined) break;
      conditionNotBefore.delete(oldest);
    }
    while (conditionAnchor.size > HOST_QUEUE_RECOVERY_LEDGER_LIMIT) {
      const oldest = conditionAnchor.keys().next().value;
      if (oldest === undefined) break;
      conditionAnchor.delete(oldest);
    }
    while (activationBlockedUntil.size > HOST_QUEUE_RECOVERY_LEDGER_LIMIT) {
      const oldest = activationBlockedUntil.keys().next().value;
      if (oldest === undefined) break;
      activationBlockedUntil.delete(oldest);
    }
  };

  const noteConditionCheck = (sessionId: string, notBefore: number | undefined): void => {
    if (notBefore === undefined) return;
    conditionNotBefore.set(sessionId, notBefore);
    if (nextConditionCheckAt === 0 || notBefore < nextConditionCheckAt) {
      nextConditionCheckAt = notBefore;
    }
  };

  const normalizePage = (
    page: HostQueueRecoveryPage | HostQueueRecoverySession[],
  ): HostQueueRecoveryPage => {
    if (Array.isArray(page)) {
      if (page.length === 0) return { sessions: [] };
      const offset = legacyRotation % page.length;
      legacyRotation = (legacyRotation + 1) % page.length;
      return {
        sessions: [...page.slice(offset), ...page.slice(0, offset)],
      };
    }
    return page;
  };

  const executeRecovery = async (
    session: HostQueueRecoverySession,
    plan: HostQueueRecoveryPlan,
    operationId: string,
    signal: AbortSignal,
  ): Promise<ZaicodeQueueRecoveryEvidence> => {
    const headItemId = session.headItemId;
    if (signal.aborted) return unconfirmed(headItemId, "aborted before mutation");
    if (!deps.isLive(session.sessionId)) {
      const resumed = await deps.resume(session.sessionId, { signal, operationId });
      if (signal.aborted) return unconfirmed(headItemId, "session activation did not settle in time");
      if (!resumed) {
        // §10: a session the Host cannot activate must not be cold-resumed on
        // every tick; the backoff keeps the work bounded without hiding it.
        activationBlockedUntil.set(
          session.sessionId,
          now() + HOST_QUEUE_RECOVERY_ACTIVATION_BACKOFF_MS,
        );
        return {
          stage: "RECOVERY_FAILED",
          ...(headItemId ? { headItemId } : {}),
          detail: "session activation was refused",
        };
      }
      activationBlockedUntil.delete(session.sessionId);
    }
    if (signal.aborted) return unconfirmed(headItemId, "aborted after activation");
    // §6: the durable eligibility is re-read at the admission boundary. An
    // archive/delete that landed after activation makes this promotion stale;
    // the input rows stay untouched.
    if (deps.isEligible) {
      let eligible: boolean;
      try {
        eligible = (await deps.isEligible(session.sessionId)) === true;
      } catch (error) {
        deps.logWarn?.(
          `host queue recovery could not re-read eligibility for ${session.sessionId}`,
          error,
        );
        eligible = false;
      }
      if (!eligible) {
        return {
          stage: "WAITING_ELIGIBILITY",
          ...(headItemId ? { headItemId } : {}),
          detail: "the session is no longer an eligible unattended delivery candidate",
        };
      }
    }
    if (!session.autoDrain) {
      const cleared = await deps.clearPause(
        session.sessionId,
        {
          ...(headItemId ? { headItemId } : {}),
          reasonCode: plan.reasonCode,
          ...(session.pausedAt !== undefined ? { pausedAt: session.pausedAt } : {}),
          operationId,
        },
        { signal, operationId },
      );
      if (signal.aborted) return unconfirmed(headItemId, "pause clear did not settle in time");
      if (!cleared) {
        return {
          stage: "WAITING_ELIGIBILITY",
          ...(headItemId ? { headItemId } : {}),
          detail: "a newer operator decision or queue episode owns the queue",
        };
      }
    }
    if (signal.aborted) return unconfirmed(headItemId, "aborted after authorization");
    const evidence = await deps.drain(session.sessionId, {
      signal,
      operationId,
      ...(headItemId ? { headItemId } : {}),
    });
    if (signal.aborted) {
      return {
        ...unconfirmed(headItemId, "drain did not settle in time"),
        authorized: true,
      };
    }
    if (evidence && evidence.stage !== "OUTCOME_UNCONFIRMED") {
      return { ...evidence, authorized: true };
    }
    if (deps.observeDelivery) {
      try {
        const observed = await deps.observeDelivery(session.sessionId, {
          ...(headItemId ? { headItemId } : {}),
          operationId,
        });
        if (observed) return { ...observed, authorized: true };
      } catch (error) {
        deps.logWarn?.(
          `host queue recovery could not observe delivery for ${session.sessionId}`,
          error,
        );
      }
    }
    return { ...unconfirmed(headItemId, evidence?.detail), authorized: true };
  };

  const recoverOne = async (
    session: HostQueueRecoverySession,
    plan: HostQueueRecoveryPlan,
    attempts: number,
    result: HostQueueRecoveryPassResult,
  ): Promise<void> => {
    const key = headKey(session);
    const attempt = attempts + 1;
    const operationId = `${key}:${attempt}`;
    // Normal delivery does not consume the bounded recovery budget; a refusal
    // is the canonical admission's own durable pause, not a retry episode.
    if (!plan.normalDelivery) attemptsByHead.set(key, attempt);
    const state: InFlightRecoveryOperation = {
      operationId,
      headKey: key,
      timedOut: false,
      startedAt: now(),
    };
    inFlight.set(session.sessionId, state);
    const controller = new AbortController();
    const operation = executeRecovery(session, plan, operationId, controller.signal);
    const settle = (evidence: ZaicodeQueueRecoveryEvidence | null, error?: unknown): void => {
      if (inFlight.get(session.sessionId) === state) inFlight.delete(session.sessionId);
      if (!state.timedOut) return;
      // Late settlement is reconciled, never counted in a pass that already
      // gave up waiting; it must not authorize anything by itself either.
      if (error) {
        deps.logWarn?.(`host queue recovery settled late for ${session.sessionId}`, error);
        return;
      }
      deps.log?.("host queue recovery settled after its bounded wait", {
        sessionId: session.sessionId,
        operationId,
        stage: evidence?.stage ?? "OUTCOME_UNCONFIRMED",
        headItemId: session.headItemId ?? null,
      });
    };
    void operation.then(
      (evidence) => settle(evidence),
      (error) => settle(null, error),
    );

    const raced = await boundedWait(operation, deps.operationTimeoutMs ?? HOST_QUEUE_RECOVERY_OPERATION_TIMEOUT_MS);
    if (raced.kind === "timeout") {
      state.timedOut = true;
      controller.abort();
      result.unconfirmed += 1;
      deps.logWarn?.(
        `host queue recovery for ${session.sessionId} did not settle within its bound; ownership retained`,
        { operationId, headItemId: session.headItemId ?? null, action: plan.action },
      );
      return;
    }
    if (raced.kind === "rejected") {
      result.failed += 1;
      deps.logWarn?.(`host queue recovery failed for ${session.sessionId}`, raced.error);
      return;
    }
    const evidence = raced.value;
    if (zaicodeQueueRecoveryStageIsDelivered(evidence.stage)) {
      result.delivered += 1;
      // A consumed head ends the episode; the next item starts a fresh budget.
      attemptsByHead.delete(key);
      conditionNotBefore.delete(session.sessionId);
      conditionAnchor.delete(key);
    } else if (plan.action === "diagnose") {
      result.diagnosed += 1;
      noteConditionCheck(session.sessionId, plan.notBefore);
    } else if (evidence.stage === "RECOVERY_FAILED") {
      result.failed += 1;
    } else if (evidence.authorized === true) {
      result.authorized += 1;
      if (evidence.stage === "OUTCOME_UNCONFIRMED") result.unconfirmed += 1;
      else result.waiting += 1;
    } else if (evidence.stage === "WAITING_ELIGIBILITY") {
      result.waiting += 1;
    } else {
      result.unconfirmed += 1;
    }
    deps.log?.("host queue recovery attempted a held queue", {
      sessionId: session.sessionId,
      action: plan.action,
      reasonCode: plan.reasonCode,
      attempt,
      headItemId: session.headItemId ?? null,
      stage: evidence.stage,
      ...(evidence.headStatus ? { headStatus: evidence.headStatus } : {}),
      ...(evidence.detail ? { detail: evidence.detail } : {}),
    });
  };

  const scheduleConditionRecheck = (): void => {
    if (!started || nextConditionCheckAt === 0) return;
    // Do not stack timers; the pending one fires, ticks, and re-schedules from
    // the plans of that pass.
    if (conditionTimer) return;
    const delay = Math.max(
      1_000,
      Math.min(
        deps.intervalMs ?? HOST_QUEUE_RECOVERY_INTERVAL_MS,
        nextConditionCheckAt - now(),
      ),
    );
    conditionTimer = setTimeout(() => {
      conditionTimer = null;
      nextConditionCheckAt = 0;
      void tick(true).catch((error: unknown) => {
        deps.logWarn?.("host queue recovery condition pass failed", error);
      });
    }, delay);
    conditionTimer.unref?.();
  };

  const tick = async (force = false): Promise<HostQueueRecoveryPassResult> => {
    const result = emptyResult();
    // §10: while nothing is pending, the durable scans are skipped until the
    // idle window ends. A real wake or a condition deadline forces the pass.
    if (!force && idleSkipUntil !== 0 && now() < idleSkipUntil) {
      scheduleConditionRecheck();
      return result;
    }
    let page: HostQueueRecoveryPage;
    try {
      page = normalizePage(
        await deps.listPausedSessions({
          limit: deps.pageSize ?? HOST_QUEUE_RECOVERY_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        }),
      );
    } catch (error) {
      deps.logWarn?.("host queue recovery could not list stored sessions", error);
      return result;
    }
    cursor = page.nextCursor;
    let sessions = page.sessions;
    if (deps.listQueuedSessions) {
      try {
        const queued = await deps.listQueuedSessions();
        if (queued.length > 0) {
          // The durable paused fact wins over the normal-delivery view: the
          // same session may be listed by both indexes.
          const merged = new Map<string, HostQueueRecoverySession>();
          for (const session of queued) merged.set(session.sessionId, session);
          for (const session of sessions) merged.set(session.sessionId, session);
          sessions = [...merged.values()];
        }
      } catch (error) {
        deps.logWarn?.("host queue recovery could not list admitted sessions", error);
      }
    }
    const passNow = now();
    const observationTimeoutMs =
      deps.observationTimeoutMs ?? HOST_QUEUE_RECOVERY_OBSERVATION_TIMEOUT_MS;
    const work: Promise<void>[] = [];
    for (const session of sessions) {
      rememberHead(session);
      if (inFlight.has(session.sessionId)) {
        result.skipped += 1;
        continue;
      }
      const blockedUntil = activationBlockedUntil.get(session.sessionId);
      if (blockedUntil !== undefined && passNow < blockedUntil) {
        result.held += 1;
        continue;
      }
      const attempts = attemptsByHead.get(headKey(session)) ?? 0;
      const condition = zaicodeQueueFailureCondition(session.pauseReasonCode);
      const conditionGate = conditionNotBefore.get(session.sessionId);
      if (conditionGate !== undefined && passNow < conditionGate) {
        // One probe per condition window: the window starts when the previous
        // probe was authorized, not only when a failure rewrites the fact.
        result.waiting += 1;
        noteConditionCheck(session.sessionId, conditionGate);
        continue;
      }
      // §11: one external observation is bounded. A hung watcher must not stop
      // the later sessions in this pass from being scheduled.
      let conditionReady: boolean | null = null;
      if (condition && deps.conditionReady) {
        const observed = await boundedWait(
          Promise.resolve().then(() => deps.conditionReady!(session, condition)),
          observationTimeoutMs,
        );
        if (observed.kind === "settled") {
          conditionReady = observed.value === true;
        } else if (observed.kind === "timeout") {
          deps.logWarn?.(
            `host queue recovery condition watcher did not answer in time for ${session.sessionId}`,
            { observationTimeoutMs },
          );
          conditionReady = null;
        } else {
          deps.logWarn?.(
            `host queue recovery condition watcher failed for ${session.sessionId}`,
            observed.error,
          );
          conditionReady = null;
        }
      }
      // §6: eligibility is a durable fact, re-read before any activation. A
      // read failure or timeout is fail-closed: nothing is admitted blind.
      if (deps.isEligible) {
        const eligibility = await boundedWait(
          Promise.resolve().then(() => deps.isEligible!(session.sessionId)),
          observationTimeoutMs,
        );
        if (eligibility.kind !== "settled" || eligibility.value !== true) {
          if (eligibility.kind === "rejected") {
            deps.logWarn?.(
              `host queue recovery could not read eligibility for ${session.sessionId}`,
              eligibility.error,
            );
          } else if (eligibility.kind === "timeout") {
            deps.logWarn?.(
              `host queue recovery eligibility read timed out for ${session.sessionId}`,
              { observationTimeoutMs },
            );
          }
          result.held += 1;
          continue;
        }
      }
      // §11: a legacy pause row has no durable episode time. Anchor the window
      // at the first observation of this head instead of `now` on every pass.
      let observedAt: number | undefined;
      if (condition && (session.pausedAt ?? 0) <= 0) {
        const key = headKey(session);
        observedAt = conditionAnchor.get(key);
        if (observedAt === undefined) {
          observedAt = passNow;
          conditionAnchor.set(key, passNow);
        }
      }
      const plan = planHostQueueRecovery({
        session,
        attempts,
        policy: deps.resolvePolicy?.(session) ?? ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY,
        now: passNow,
        conditionReady,
        ...(observedAt !== undefined ? { observedAt } : {}),
      });
      if (plan.action === "hold") {
        result.held += 1;
        continue;
      }
      if (plan.action === "condition") {
        result.waiting += 1;
        noteConditionCheck(session.sessionId, plan.notBefore);
        continue;
      }
      if (deps.isBusy(session.sessionId)) {
        result.held += 1;
        continue;
      }
      work.push(recoverOne(session, plan, attempts, result));
    }
    // Sessions are independent mutations; one slow session delays its own
    // operation's caller only (bounded above), never the whole pass's others.
    await Promise.allSettled(work);
    idleSkipUntil =
      sessions.length === 0 && nextConditionCheckAt === 0
        ? now() + HOST_QUEUE_RECOVERY_IDLE_INTERVAL_MS
        : 0;
    pruneLedgers();
    scheduleConditionRecheck();
    return result;
  };

  return {
    tick,
    start() {
      if (started) return;
      started = true;
      // Deferred, not dropped: the Host is still wiring its storage/runtime
      // during construction, so the first pass runs once it is serving.
      startupTimer = setTimeout(() => {
        startupTimer = null;
        void tick(true).catch((error: unknown) => {
          deps.logWarn?.("host queue recovery startup pass failed", error);
        });
      }, deps.startupDelayMs ?? 2_000);
      startupTimer.unref?.();
      timer = setInterval(() => {
        void tick().catch((error: unknown) => {
          deps.logWarn?.("host queue recovery pass failed", error);
        });
      }, deps.intervalMs ?? HOST_QUEUE_RECOVERY_INTERVAL_MS);
      timer.unref?.();
    },
    stop() {
      started = false;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
      }
      if (conditionTimer) {
        clearTimeout(conditionTimer);
        conditionTimer = null;
      }
      nextConditionCheckAt = 0;
      idleSkipUntil = 0;
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
    noteQueuedInput(reason?: string) {
      // Only the idle gate: the interval stays the delivery owner so the
      // admission turn can finish reserving/promoting its own item first.
      idleSkipUntil = 0;
      deps.log?.("host queue recovery idle window cleared", {
        reason: reason ?? "input admitted",
      });
    },
    wake(reason?: string) {
      // A real condition/ownership change clears the cooldown gates and the
      // idle window; the interval remains the backstop, this is the prompt path.
      conditionNotBefore.clear();
      activationBlockedUntil.clear();
      nextConditionCheckAt = 0;
      idleSkipUntil = 0;
      if (!started) return;
      deps.log?.("host queue recovery woken", { reason: reason ?? "unspecified" });
      void tick(true).catch((error: unknown) => {
        deps.logWarn?.("host queue recovery wake pass failed", error);
      });
    },
  };
}
