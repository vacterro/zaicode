/**
 * T-647 / SAIHANDOFF-33 §9-§10: ONE typed failure contract between the producer
 * (Core persists `pauseReasonCode` when a turn fails) and every consumer that
 * decides whether the held queue may be delivered.
 *
 * The regression this replaces: Core started persisting `coreError.type`, and
 * the recovery classifier only knew a hand-maintained whitelist of guard codes.
 * Every ordinary failure (`unknown_error`, `tool_execution_failed`, ...) fell
 * through to "unknown", which the consumer treated as a permanent manual hold.
 * A more descriptive producer made an ordinary error unrecoverable.
 *
 * So the raw identity is mapped once, here. Both the renderer recovery hook and
 * the Host recovery sweep read this table; neither may grow its own list.
 *
 * Semantics that matter, kept distinct on purpose:
 *
 * - `deliveryEligible`: the NEXT queued user instruction may be admitted once
 *   the failed operation settled. A failed tool does not invalidate unrelated
 *   queued input.
 * - `operationRetryEligible`: the FAILED operation itself may be retried by the
 *   automatic retry budget. A permanent fault is not made transient by
 *   re-running it.
 * - `reconciliationRequired`: the failed operation's outcome is not proven, so
 *   a mutating retry must first observe/reconcile instead of guessing.
 * - `operatorActionRequired`: only the operator can lift this; automatic
 *   delivery is never authorized.
 */

export type ZaicodeQueueFailureClass =
  | "transient"
  | "wait_for_condition"
  | "permanent"
  | "operator_required"
  | "unknown";

export interface ZaicodeQueueFailureRule {
  /** Raw identity exactly as persisted by the producer. */
  code: string;
  class: ZaicodeQueueFailureClass;
  deliveryEligible: boolean;
  operationRetryEligible: boolean;
  reconciliationRequired: boolean;
  operatorActionRequired: boolean;
  /** One line a banner/diagnostic can show without re-deriving the meaning. */
  detail: string;
}

interface RuleInput {
  code: string;
  class: ZaicodeQueueFailureClass;
  deliveryEligible?: boolean;
  operationRetryEligible?: boolean;
  reconciliationRequired?: boolean;
  operatorActionRequired?: boolean;
  detail: string;
}

function rule(input: RuleInput): ZaicodeQueueFailureRule {
  const transient = input.class === "transient";
  return {
    code: input.code,
    class: input.class,
    deliveryEligible: input.deliveryEligible ?? transient,
    operationRetryEligible: input.operationRetryEligible ?? transient,
    reconciliationRequired: input.reconciliationRequired ?? !transient,
    operatorActionRequired: input.operatorActionRequired ?? input.class === "operator_required",
    detail: input.detail,
  };
}

/**
 * Every raw identity the producer can persist.
 *
 * CoreErrorType is the producer of most of these (`coreError.type` in
 * `persistImplicitQueuePause`). The guard codes are written by the Host's
 * canonical continue/admission path. `TurnToolFailed` is the externally named
 * form SAIHANDOFF-33 records for a tool-failure turn, kept as an alias so the
 * operator-visible identity is classified instead of silently becoming UNKNOWN.
 */
const RULES: readonly ZaicodeQueueFailureRule[] = [
  // ---- turn/tool failures: the OPERATION ended, the queue is not condemned ---
  rule({
    code: "unknown_error",
    class: "transient",
    reconciliationRequired: true,
    detail:
      "the turn failed without a narrower cause; bounded diagnostic reconciliation, then delivery",
  }),
  // T-826: the model could not be created for the session's selection. The same selection may be valid
  // again a moment later (a provider file put back, a provider re-enabled), so delivery keeps the bounded
  // behaviour these turns always had under the wrapper's `unknown_error`; only the name is now the real one.
  rule({
    code: "provider_not_found",
    class: "transient",
    reconciliationRequired: true,
    detail:
      "the session's provider is not in the provider list; bounded retry, then a model choice",
  }),
  rule({
    code: "provider_not_configured",
    class: "transient",
    reconciliationRequired: true,
    detail:
      "the session's provider has no usable configuration; bounded retry, then a model choice",
  }),
  rule({
    code: "model_not_found",
    class: "transient",
    reconciliationRequired: true,
    detail:
      "the session's model is not offered by its provider; bounded retry, then a model choice",
  }),
  rule({
    code: "model_request_auth_missing",
    class: "transient",
    reconciliationRequired: true,
    detail: "the provider has no credential; bounded retry, then the provider's settings",
  }),
  rule({
    code: "TurnToolFailed",
    class: "transient",
    reconciliationRequired: true,
    detail: "a tool failed during the turn; the next queued input is a separate instruction",
  }),
  rule({
    code: "tool_execution_failed",
    class: "transient",
    detail: "a tool failed during the turn; the failed tool is not re-run in a loop",
  }),
  rule({
    code: "tool_timeout",
    class: "transient",
    reconciliationRequired: true,
    detail: "a tool exceeded its own time bound; the turn ended, the queue is deliverable",
  }),
  rule({
    code: "tool_cancelled",
    class: "transient",
    reconciliationRequired: true,
    detail: "a tool was cancelled; the turn ended, the queue is deliverable",
  }),
  rule({
    code: "tool_max_calls",
    class: "transient",
    detail: "the turn exhausted its tool-call budget; the next input starts a fresh turn",
  }),
  rule({
    code: "turn_cancelled",
    class: "transient",
    detail: "the turn was cancelled without an operator Stop; the durable goal stays active",
  }),
  rule({
    code: "cancelled",
    class: "transient",
    detail: "the execution was cancelled internally; not an operator decision",
  }),
  rule({
    code: "turn_in_progress",
    class: "transient",
    detail: "foreground contention; the existing input is admitted once the turn settles",
  }),
  rule({
    code: "invalid_turn_phase",
    class: "transient",
    detail: "the admission raced the turn lifecycle; retry after settlement",
  }),
  rule({
    code: "activePrompt.turn_not_steerable",
    class: "transient",
    detail: "the session still owns a foreground turn; retry once ownership is released",
  }),
  rule({
    code: "activePrompt.no_active_turn",
    class: "transient",
    detail: "the admission observed no turn; retry after the settlement race",
  }),
  rule({
    code: "promotion_failed",
    class: "transient",
    detail: "queue promotion failed; the durable queue item is preserved",
  }),
  rule({
    code: "transport_disconnect",
    class: "transient",
    detail: "the transport dropped; the host reconnects and re-evaluates",
  }),
  rule({
    code: "network_error",
    class: "transient",
    detail: "a network operation failed; the queued input is unaffected",
  }),
  rule({
    code: "temporary_unavailable",
    class: "transient",
    detail: "a dependency was temporarily unavailable",
  }),

  // ---- model/provider conditions ------------------------------------------
  rule({
    code: "model_error",
    class: "transient",
    detail: "the model step failed; the provider may answer a later attempt",
  }),
  rule({
    code: "model_timeout",
    class: "transient",
    detail: "the model request timed out; the turn ended",
  }),
  rule({
    code: "model_rate_limited",
    class: "wait_for_condition",
    detail: "the provider is rate limiting; wait for the window to reopen",
  }),
  rule({
    code: "model_context_exceeded",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the context window is full; compaction or a decision is needed first",
  }),
  rule({
    code: "quota_wall",
    class: "wait_for_condition",
    detail: "a usage-limit wall; automatic delivery waits",
  }),
  rule({
    code: "quota_exceeded",
    class: "wait_for_condition",
    detail: "a quota wall; automatic delivery waits",
  }),
  rule({
    code: "rate_limit",
    class: "wait_for_condition",
    detail: "rate limited; automatic delivery waits",
  }),
  rule({
    code: "resource_exhausted",
    class: "wait_for_condition",
    detail: "a bounded resource is exhausted; automatic delivery waits",
  }),
  rule({
    code: "host_reconnecting",
    class: "wait_for_condition",
    detail: "the host is reconnecting; the queue is preserved",
  }),

  // T-826: one failed turn says nothing about the next message; two in a row that the model never answered
  // say the next one would be spent for nothing too.
  rule({
    code: "turns_unanswered",
    class: "wait_for_condition",
    detail: "the model answered none of the last messages; the rest wait until it answers again",
  }),

  // ---- authority / permission: never automatic ----------------------------
  rule({
    code: "permission_denied",
    class: "operator_required",
    deliveryEligible: false,
    detail: "a tool permission was denied; the operator must decide",
  }),
  rule({
    code: "permission_escalation",
    class: "operator_required",
    deliveryEligible: false,
    detail: "a permission escalation needs an explicit operator decision",
  }),
  rule({
    code: "permission_timeout",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the permission answer timed out; the operator must decide",
  }),
  rule({
    code: "configuration_error",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the session configuration is unusable; a person must fix it",
  }),
  rule({
    code: "operator_stopped",
    class: "permanent",
    deliveryEligible: false,
    operationRetryEligible: false,
    detail: "the operator stopped this execution; automatic delivery is never authorized",
  }),
  rule({
    code: "operator_paused",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the operator paused the queue; Resume is the only authority",
  }),

  // ---- state/storage faults: unsafe to deliver behind ---------------------
  rule({
    code: "session_not_found",
    class: "permanent",
    deliveryEligible: false,
    detail: "the session no longer exists; the queued input has nowhere to go",
  }),
  rule({
    code: "turn_not_found",
    class: "permanent",
    deliveryEligible: false,
    detail: "the addressed turn no longer exists; the queue cannot be attached to it",
  }),
  rule({
    code: "session_already_exists",
    class: "permanent",
    deliveryEligible: false,
    detail: "duplicate session identity",
  }),
  rule({
    code: "session_corrupted",
    class: "permanent",
    deliveryEligible: false,
    detail: "the persisted session is unreadable; deliver nothing into it",
  }),
  rule({
    code: "projection_corrupted",
    class: "permanent",
    deliveryEligible: false,
    detail: "the protocol projection is inconsistent; repair before delivery",
  }),
  rule({
    code: "storage_error",
    class: "permanent",
    deliveryEligible: false,
    detail:
      "storage refused the write; the durable queue state is not trustworthy until it recovers",
  }),
  rule({
    code: "invalid_state_transition",
    class: "permanent",
    deliveryEligible: false,
    detail: "an internal state transition was refused",
  }),
  rule({
    code: "event_out_of_order",
    class: "permanent",
    deliveryEligible: false,
    detail: "events arrived out of order; do not deliver on an inconsistent snapshot",
  }),
  rule({
    code: "invalid_input",
    class: "permanent",
    deliveryEligible: false,
    operationRetryEligible: false,
    detail: "the input itself is invalid; retrying it unchanged cannot succeed",
  }),
  rule({
    code: "tool_not_found",
    class: "permanent",
    deliveryEligible: false,
    operationRetryEligible: false,
    detail: "the requested tool does not exist",
  }),
  rule({
    code: "emptyObjective",
    class: "permanent",
    deliveryEligible: false,
    operationRetryEligible: false,
    detail: "the goal objective is empty",
  }),

  // ---- canonical continue/admission guard codes ---------------------------
  rule({
    code: "guard.recognizedContinueSaipenValve",
    class: "permanent",
    deliveryEligible: false,
    detail: "SAIPEN's safety valve refused the continuation",
  }),
  rule({
    code: "guard.recognizedContinuePlanMode",
    class: "permanent",
    deliveryEligible: false,
    detail: "plan mode refused the continuation",
  }),
  rule({
    code: "guard.recognizedContinueWithoutGoal",
    class: "permanent",
    deliveryEligible: false,
    detail: "a continuation needs an active goal",
  }),
  rule({
    code: "guard.recognizedContinueGoalComplete",
    class: "permanent",
    deliveryEligible: false,
    detail: "the goal is already complete",
  }),
  rule({
    code: "guard.recognizedContinueBudgetExhausted",
    class: "permanent",
    deliveryEligible: false,
    detail: "the continuation budget is exhausted",
  }),
  rule({
    code: "guard.recognizedContinueNoOwner",
    class: "permanent",
    deliveryEligible: false,
    detail: "no session owner holds the continuation",
  }),
  rule({
    code: "guard.recognizedContinueSaipenRefused",
    class: "permanent",
    deliveryEligible: false,
    detail: "SAIPEN refused the continuation",
  }),
  rule({
    code: "guard.recognizedContinueSaipenNoAdmissibleWork",
    class: "permanent",
    deliveryEligible: false,
    detail: "SAIPEN has no admissible Work",
  }),
  rule({
    code: "guard.recognizedContinueSaipenUnavailable",
    class: "permanent",
    deliveryEligible: false,
    detail: "SAIPEN is unavailable for this continuation",
  }),
  rule({
    code: "guard.recognizedContinueSessionBusy",
    class: "transient",
    detail: "the session is busy; retry once it is idle",
  }),
  rule({
    code: "guard.recognizedContinueResumeFailed",
    class: "transient",
    detail: "the cold resume failed; retry the canonical resume",
  }),
  rule({
    code: "guard.recognizedContinueRouterUnavailable",
    class: "transient",
    detail: "the continuation router was unavailable",
  }),
  rule({
    code: "guard.recognizedContinueSaipenTimeout",
    class: "transient",
    detail: "the SAIPEN launcher timed out",
  }),
  rule({
    code: "guard.recognizedContinueSaipenFailed",
    class: "transient",
    detail: "the SAIPEN launcher failed",
  }),
  rule({
    code: "guard.recognizedContinueSaipenUnreadableAnswer",
    class: "transient",
    detail: "the SAIPEN answer could not be parsed",
  }),
  rule({
    code: "guard.recognizedContinueAuthorizationExpired",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the authorization expired; the operator must re-authorize",
  }),
  rule({
    code: "guard.recognizedContinueSaipenOperator",
    class: "operator_required",
    deliveryEligible: false,
    detail: "SAIPEN names an operator decision as the next step",
  }),
  rule({
    code: "guard.recognizedContinueOperatorAuthorizationRequired",
    class: "operator_required",
    deliveryEligible: false,
    detail: "operator authorization is required before continuing",
  }),
  rule({
    code: "guard.recognizedContinueTrustedIngressUnavailable",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the trusted input path is unavailable",
  }),
  rule({
    code: "guard.recognizedContinueBrokerUnhealthy",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the interaction broker is unhealthy",
  }),
  rule({
    code: "guard.recognizedContinueRuntimeStale",
    class: "operator_required",
    deliveryEligible: false,
    detail: "the runtime generation is stale",
  }),
  rule({
    code: "guard.queueItemReserved",
    class: "transient",
    detail: "the queue item is already being promoted; observe the settlement",
  }),
];

const BY_CODE = new Map(RULES.map((entry) => [entry.code, entry]));

/** Root causes that replace a wrapper's `unknown_error`: the operator acts on them differently. */
const NAMED_ROOT_CAUSES: ReadonlySet<string> = new Set([
  "provider_not_found",
  "provider_not_configured",
  "model_not_found",
  "model_request_auth_missing",
]);

/**
 * T-826: a provider that refuses every request used to empty a whole waiting queue, one message every five
 * seconds, each of them answered by an error. From this many turns in a row without any answer the queue holds.
 */
export const ZAICODE_QUEUE_UNANSWERED_LIMIT = 2;

/** One bounded line: a pause explains itself, it does not carry a stack or a response body. */
export const ZAICODE_QUEUE_PAUSE_DETAIL_MAX = 360;

export function zaicodeQueuePauseDetailLine(text: string | null | undefined): string | undefined {
  const line = (text ?? "").replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > ZAICODE_QUEUE_PAUSE_DETAIL_MAX
    ? `${line.slice(0, ZAICODE_QUEUE_PAUSE_DETAIL_MAX - 1)}…`
    : line;
}

/**
 * What a failed turn writes next to the queue it holds. `type` is the lifecycle wrapper every turn
 * failure has; `code` and `message` are the cause's own. Core (durable fact) and the protocol projection
 * (live banner) both call this, so a restart never changes the named reason.
 */
export function zaicodeTurnFailurePause(
  error: { type?: string; code?: string; message?: string },
  unansweredTurns = 0,
): { reasonCode: string; detail?: string } {
  // A fault code no rule knows keeps the ordinary turn-failure behaviour instead of becoming a hold.
  const wrapper = error.type && BY_CODE.has(error.type) ? error.type : "unknown_error";
  const named =
    wrapper === "unknown_error" && error.code && NAMED_ROOT_CAUSES.has(error.code)
      ? error.code
      : wrapper;
  // Only where delivery would go on by itself: a quota wall or a refusal already holds, for its own reason.
  const reasonCode =
    unansweredTurns >= ZAICODE_QUEUE_UNANSWERED_LIMIT && BY_CODE.get(named)?.class === "transient"
      ? "turns_unanswered"
      : named;
  const detail = zaicodeQueuePauseDetailLine(error.message);
  return { reasonCode, ...(detail ? { detail } : {}) };
}

/** Every raw identity the contract classifies as `cls`, in table order. */
export function zaicodeQueueFailureCodesByClass(cls: ZaicodeQueueFailureClass): string[] {
  return RULES.filter((entry) => entry.class === cls).map((entry) => entry.code);
}

/**
 * Map one raw producer identity.
 *
 * `null`/empty is not "unknown": a pre-typed pause is the legacy `system_error`
 * shape the consumer always treated as transient, and it keeps that meaning.
 * A code nobody has ever classified returns `unknown` with reconciliation
 * required, so the caller reports it instead of silently holding forever.
 */
export function zaicodeQueueFailureRule(code: string | null | undefined): ZaicodeQueueFailureRule {
  const normalized = typeof code === "string" ? code.trim() : "";
  if (!normalized) {
    return rule({
      code: "",
      class: "transient",
      detail: "a system-paused queue with no typed cause; legacy transient pause",
    });
  }
  const known = BY_CODE.get(normalized);
  if (known) return known;
  // Namespaced families the producer shares a meaning for.
  if (
    normalized.startsWith("validation.") ||
    normalized.startsWith("auth.") ||
    normalized.startsWith("security.") ||
    normalized.startsWith("ownership.") ||
    normalized === "ownership_conflict" ||
    normalized.startsWith("guard.")
  ) {
    return rule({
      code: normalized,
      class: "permanent",
      deliveryEligible: false,
      detail: "a validation/authority/ownership refusal is permanent until a person changes it",
    });
  }
  return {
    code: normalized,
    class: "unknown",
    // Bounded diagnostic reconciliation, not a silent manual hold: the Host may
    // observe/attempt delivery inside its own small budget, and the renderer
    // keeps it held because it has no budget of its own.
    deliveryEligible: true,
    operationRetryEligible: false,
    reconciliationRequired: true,
    operatorActionRequired: false,
    detail:
      "no classification exists for this raw failure; bounded diagnostic reconciliation, not a silent manual hold",
  };
}

/**
 * Bounded diagnostic reconciliation for a raw code nobody mapped.
 *
 * The Host may attempt this many observations/attempts for one queue head, then
 * stops and leaves the typed code visible. It never turns an unmapped failure
 * into an unbounded automatic retry loop.
 */
export const ZAICODE_QUEUE_DIAGNOSTIC_MAX_ATTEMPTS = 2;

export function zaicodeQueueDiagnosticBudgetLeft(attempts: number): number {
  const used = Number.isFinite(attempts) ? Math.max(0, Math.trunc(attempts)) : 0;
  return Math.max(0, ZAICODE_QUEUE_DIAGNOSTIC_MAX_ATTEMPTS - used);
}

/**
 * SAIHANDOFF Mode 2 / T-649 §7: a stored error code does not change when the
 * provider becomes available. `wait_for_condition` therefore needs a named
 * condition with a real recheck cadence, not a permanent manual hold.
 *
 * The condition kind is what a Host watcher can observe; the cooldown is the
 * shortest honest interval before one bounded probe may be attempted again.
 * A quota wall is measured in tens of minutes, a reconnect in seconds. None of
 * these is a retry loop: at most one probe per window, and a fresh failure
 * rewrites the durable pause timestamp that starts the next window.
 */
export type ZaicodeQueueConditionKind =
  | "provider_rate_limit"
  | "provider_quota"
  | "provider_capacity"
  | "host_readiness"
  | "runtime_resource";

export interface ZaicodeQueueCondition {
  kind: ZaicodeQueueConditionKind;
  /** Minimum wait before one bounded probe of the condition. */
  cooldownMs: number;
  detail: string;
}

const CONDITIONS_BY_CODE: Record<string, ZaicodeQueueCondition> = {
  model_rate_limited: {
    kind: "provider_rate_limit",
    cooldownMs: 60_000,
    detail: "the provider rate limit must reopen before a probe",
  },
  rate_limit: {
    kind: "provider_rate_limit",
    cooldownMs: 60_000,
    detail: "the provider rate limit must reopen before a probe",
  },
  quota_wall: {
    kind: "provider_quota",
    cooldownMs: 30 * 60_000,
    detail: "the usage limit must reset before a probe",
  },
  quota_exceeded: {
    kind: "provider_quota",
    cooldownMs: 30 * 60_000,
    detail: "the usage limit must reset before a probe",
  },
  // Each probe spends one message. An answered turn (a retry, the operator's own message) lifts the hold at once.
  turns_unanswered: {
    kind: "provider_capacity",
    cooldownMs: 30 * 60_000,
    detail: "the model must answer again before the next message is spent",
  },
  resource_exhausted: {
    kind: "runtime_resource",
    cooldownMs: 60_000,
    detail: "the bounded runtime resource must free before a probe",
  },
  host_reconnecting: {
    kind: "host_readiness",
    cooldownMs: 15_000,
    detail: "the Host must report readiness before a probe",
  },
};

/** Named condition for a `wait_for_condition` cause; null for every other class. */
export function zaicodeQueueFailureCondition(
  code: string | null | undefined,
): ZaicodeQueueCondition | null {
  const normalized = typeof code === "string" ? code.trim() : "";
  if (!normalized) return null;
  const known = CONDITIONS_BY_CODE[normalized];
  if (known) return known;
  if (zaicodeQueueFailureRule(normalized).class === "wait_for_condition") {
    return {
      kind: "provider_capacity",
      cooldownMs: 60_000,
      detail: "a condition-gated cause; wait for the named condition to change",
    };
  }
  return null;
}

/**
 * SAIHANDOFF Mode 2 / T-649 §5: the delivery settlement vocabulary. A resolved
 * `drain()` promise, an accepted authorization write or a void return is not
 * proof that input was consumed. Only the durable promotion of the queued item
 * (or an equivalent terminal commitment) may be counted as delivery.
 */
export const ZAICODE_QUEUE_RECOVERY_STAGES = [
  "RECOVERY_REQUESTED",
  "SESSION_ACTIVATED",
  "DRAIN_AUTHORIZED",
  "WAITING_ELIGIBILITY",
  "PROMOTION_RESERVED",
  "INPUT_COMMITTED",
  "INPUT_CONSUMED",
  "RECOVERY_FAILED",
  "OUTCOME_UNCONFIRMED",
] as const;

export type ZaicodeQueueRecoveryStage = (typeof ZAICODE_QUEUE_RECOVERY_STAGES)[number];

/** Authoritative settlement of one delivery attempt. */
export interface ZaicodeQueueRecoveryEvidence {
  stage: ZaicodeQueueRecoveryStage;
  /** Queue head the attempt was made for. */
  headItemId?: string | null;
  /** Durable ledger status observed for that head, when readable. */
  headStatus?: "admitted" | "promoted" | "cancelled" | "discarded" | "failed";
  /**
   * True only after the pause clear actually won its fence. A drain that then
   * fails is still "authorized, not delivered" — never "delivered".
   */
  authorized?: boolean;
  detail?: string;
}

/** Only these stages are proof that the queued input was actually consumed. */
export function zaicodeQueueRecoveryStageIsDelivered(stage: ZaicodeQueueRecoveryStage): boolean {
  return stage === "INPUT_COMMITTED" || stage === "INPUT_CONSUMED";
}

/**
 * SAIHANDOFF Mode 2 / T-649 §6: one effective recovery policy. The fields keep
 * three questions separate on purpose:
 *
 * - `deliveryEnabled` — may the Host resume a system-paused queue by itself?
 *   This is the Auto Retry preference, which the renderer's queue auto-resume
 *   already honours; the Host must not answer it differently.
 * - `maxDeliveryAttempts` — the bounded number of queue-head deliveries.
 * - `maxDiagnosticAttempts` — the bounded reconciliation budget for an
 *   unclassified cause.
 *
 * Retrying the previously failed OPERATION is a different decision and stays
 * with the Host retry scheduler; this policy never authorizes it.
 */
export interface ZaicodeQueueRecoveryPolicy {
  version: number;
  deliveryEnabled: boolean;
  maxDeliveryAttempts: number;
  maxDiagnosticAttempts: number;
  /** Which surface produced this policy, for the diagnostic line. */
  source: string;
}

export const ZAICODE_QUEUE_RECOVERY_POLICY_VERSION = 1;

export const ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY: ZaicodeQueueRecoveryPolicy = {
  version: ZAICODE_QUEUE_RECOVERY_POLICY_VERSION,
  deliveryEnabled: true,
  maxDeliveryAttempts: 5,
  maxDiagnosticAttempts: ZAICODE_QUEUE_DIAGNOSTIC_MAX_ATTEMPTS,
  source: "host_default",
};

/** A hard ceiling no preference can raise, mirroring the renderer retry cap. */
export const ZAICODE_QUEUE_RECOVERY_HARD_MAX_ATTEMPTS = 50;

export function normalizeZaicodeQueueRecoveryPolicy(
  policy: Partial<ZaicodeQueueRecoveryPolicy> | null | undefined,
): ZaicodeQueueRecoveryPolicy {
  const source =
    typeof policy?.source === "string" && policy.source.trim() ? policy.source : "host_default";
  const clamp = (value: unknown, fallback: number): number => {
    const numeric =
      typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return Math.max(1, Math.min(ZAICODE_QUEUE_RECOVERY_HARD_MAX_ATTEMPTS, numeric));
  };
  return {
    version: ZAICODE_QUEUE_RECOVERY_POLICY_VERSION,
    deliveryEnabled: policy?.deliveryEnabled !== false,
    maxDeliveryAttempts: clamp(
      policy?.maxDeliveryAttempts,
      ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY.maxDeliveryAttempts,
    ),
    maxDiagnosticAttempts: clamp(
      policy?.maxDiagnosticAttempts,
      ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY.maxDiagnosticAttempts,
    ),
    source,
  };
}

/**
 * SRC-576 / T-760: what the queue panel shows while the queue is not draining.
 * Kept in this leaf contract module (no React, no recovery hook) so the panel's
 * import graph stays light and a pending automatic resume can silently replace
 * the contentless "response failed" banner.
 */
export type ZaicodeQueuePauseBannerMode = "hidden" | "auto-resume" | "manual";

export function zaicodeQueuePauseBannerMode(facts: {
  autoDrain: boolean;
  autoResumeScheduled: boolean;
}): ZaicodeQueuePauseBannerMode {
  if (facts.autoDrain) return "hidden";
  return facts.autoResumeScheduled ? "auto-resume" : "manual";
}
