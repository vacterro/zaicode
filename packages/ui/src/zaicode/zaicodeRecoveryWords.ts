import type { InvalidRequestRecoveryDecision, ReplaySafetyDecision } from "@zcode/shared";
import type { ZaicodeSessionRecoveryStatus } from "./zaicodeBackgroundSupervisor.js";

/**
 * What an automatic recovery says on the screen. The decision modules keep their English
 * lines for logs and tests; the operator read those ("BLOCKED_UNSAFE_REPLAY: Output was
 * committed; ...") in every language. One message per cause, named here by decision.
 */
export interface ZaicodeRecoveryReason {
  id: string;
  values?: Record<string, string | number>;
}

const REASONS: Readonly<Record<ReplaySafetyDecision | InvalidRequestRecoveryDecision, string>> = {
  BLOCK_OPERATOR_STOP: "stopped",
  BLOCK_AUTHORIZATION: "authorization",
  BLOCK_POLICY_REFUSAL: "policy",
  BLOCK_UNKNOWN: "noDetail",
  BLOCK_UNKNOWN_OUTCOME: "unknownEffects",
  BLOCK_UNSAFE_REPLAY: "committed",
  BLOCK_UNSAFE_WHOLE_TURN_REPLAY: "committed",
  TERMINAL_UNRECOVERABLE: "terminal",
  WAIT_FOR_RUNNING_EXECUTION: "running",
  WAIT_FOR_PROVIDER: "limit",
  WAIT_FOR_EXTERNAL_CONDITION: "busy",
  REPAIR_DETERMINISTIC_REQUEST: "repair",
  REFRESH_PROVIDER_CONFIGURATION: "repair",
  REBUILD_CONTEXT_PROJECTION: "context",
  SWITCH_COMPATIBLE_ROUTE: "otherModel",
  RESUME_FROM_DURABLE_ANCHOR: "cutoff",
  RECONCILE_COMMITTED_TOOL_RESULT: "cutoff",
  RETRY_PRECOMMIT_REQUEST: "retryOnce",
  RETRY_IDENTICAL_TRANSIENT: "retryOnce",
};

export const zaicodeRecoveryReason = (
  name: string,
  values?: Record<string, string | number>,
): ZaicodeRecoveryReason => ({
  id: `zaicode.recovery.reason.${name}`,
  ...(values ? { values } : {}),
});

/** `rejected`: the refusal is about the request itself, not about what the turn already did. */
export function zaicodeRecoveryReasonOf(
  decision: ReplaySafetyDecision | InvalidRequestRecoveryDecision,
  rejected = false,
): ZaicodeRecoveryReason {
  return zaicodeRecoveryReason(
    rejected && decision === "BLOCK_UNSAFE_WHOLE_TURN_REPLAY" ? "rejected" : REASONS[decision],
  );
}

/** The one word of a session's row; a row that works or is done has none. */
export const ZAICODE_RECOVERY_BADGES: Readonly<
  Record<Exclude<ZaicodeSessionRecoveryStatus, "RUNNING" | "DONE">, string>
> = {
  RECOVERING: "zaicode.recovery.badge.resuming",
  WAITING_RETRY: "zaicode.recovery.badge.retry",
  SWITCHING_ROUTE: "zaicode.recovery.badge.route",
  WAITING_PROVIDER: "zaicode.recovery.badge.provider",
  WAITING_ROUTE: "zaicode.recovery.badge.route",
  WAITING_QUOTA_RESET: "zaicode.recovery.badge.limit",
  WAITING_AUTHORIZATION: "zaicode.recovery.badge.authorization",
  WAITING_USER: "zaicode.recovery.badge.user",
  BLOCKED_UNSAFE_REPLAY: "zaicode.recovery.badge.held",
  BLOCKED_UNKNOWN_OUTCOME: "zaicode.recovery.badge.held",
  STOPPED_BY_USER: "zaicode.recovery.badge.stopped",
  INTERRUPTED: "zaicode.connectionPresence.interrupted",
};
