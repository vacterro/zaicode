import type { InvalidRequestRecoveryDecision, ReplaySafetyDecision } from "@zcode/shared";
import { zaicodeInvalidRequestFailure } from "./zaicodeRetrySafety.js";
import { zaicodeInvalidRequestVerdictFor } from "./zaicodeInvalidRequestRecovery.js";
import type { ZaicodeReplayRecoveryPlan } from "./zaicodeReplayRecovery.js";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";

/**
 * SRC-362 / T-508: may this request-shaped failure be answered by ONE
 * continuation on another route?
 *
 * Never when the turn committed a tool result, still owes a reconciliation, or
 * carries a durable anchor: those have their own branches and a route change
 * would abandon the proof they need. Otherwise the failed request was rejected,
 * not executed, and a continuation replays nothing (T-505) -- exactly the
 * recovery the field incident needed and did not get.
 */
function invalidRequestMaySwitchRoute(
  brief: ZaicodeSessionBrief,
  invalidVerdict: NonNullable<ReturnType<typeof zaicodeInvalidRequestVerdictFor>>,
): boolean {
  const failure = brief.failure;
  if (failure?.commitProvenance === "TOOL_RESULT_COMMITTED") return false;
  // An UNKNOWN committed effect fails closed (T-501/T-505): not replayed, and not
  // rerouted either, because a continuation would act on a state nobody bounded.
  if (failure?.commitProvenance === undefined || failure.commitProvenance === "UNKNOWN_SIDE_EFFECT") {
    return false;
  }
  if (failure?.awaitingToolResultReconciliation) return false;
  if (failure?.durableRecoveryAnchorId) return false;
  const invDec = invalidVerdict.classification.decision;
  if (invDec === "SWITCH_COMPATIBLE_ROUTE") return true;
  if (invDec !== "BLOCK_UNKNOWN") return false;
  if (!(failure?.modelId || failure?.providerId || brief.model)) return false;
  const record = zaicodeInvalidRequestFailure(brief.sessionId);
  const attempts = record?.fingerprint === invalidVerdict.fingerprint ? record.attempts : 0;
  return attempts === 0;
}

/**
 * T-508: a post-commit request-shaped failure used to produce no plan at all --
 * the invalid-request owner was read only inside the pre-commit branch, so the
 * field incident (output produced, then the next request rejected) parked with
 * "nothing retries by itself". A switch dispatches a CONTINUATION through the
 * existing dispatcher, never a whole-turn replay.
 */
export function postCommitInvalidRequestPlan(
  brief: ZaicodeSessionBrief | undefined,
  decision: ReplaySafetyDecision,
): ZaicodeReplayRecoveryPlan | undefined {
  if (!brief) return undefined;
  if (decision !== "BLOCK_UNSAFE_WHOLE_TURN_REPLAY" && decision !== "BLOCK_UNKNOWN_OUTCOME") {
    return undefined;
  }
  const invalidVerdict = zaicodeInvalidRequestVerdictFor(brief);
  if (!invalidVerdict || !invalidRequestMaySwitchRoute(brief, invalidVerdict)) return undefined;
  return {
    action: "switch-route",
    decision: "SWITCH_COMPATIBLE_ROUTE",
    why: `${invalidVerdict.status} The committed turn continues on a compatible route; nothing is replayed.`,
    fingerprint: invalidVerdict.fingerprint,
  };
}

/** The pre-commit reading of the same failure: switch, repair, retry or block. */
export function precommitInvalidRequestPlan(
  brief: ZaicodeSessionBrief,
): ZaicodeReplayRecoveryPlan | undefined {
  const invalidVerdict = zaicodeInvalidRequestVerdictFor(brief);
  if (!invalidVerdict) return undefined;
  const invDec: InvalidRequestRecoveryDecision = invalidVerdict.classification.decision;
  if (invDec === "SWITCH_COMPATIBLE_ROUTE") {
    return {
      action: "switch-route",
      decision: "SWITCH_COMPATIBLE_ROUTE",
      why: invalidVerdict.status,
      fingerprint: invalidVerdict.fingerprint,
    };
  }
  if (
    invDec === "REPAIR_DETERMINISTIC_REQUEST" ||
    invDec === "REBUILD_CONTEXT_PROJECTION" ||
    invDec === "REFRESH_PROVIDER_CONFIGURATION"
  ) {
    return {
      action: "repair",
      decision: invDec,
      why: invalidVerdict.status,
      fingerprint: invalidVerdict.fingerprint,
    };
  }
  if (invDec === "RETRY_IDENTICAL_TRANSIENT") {
    return { action: "retry", decision: "RETRY_PRECOMMIT_REQUEST", why: invalidVerdict.status };
  }
  if (invDec === "BLOCK_AUTHORIZATION" || invDec === "BLOCK_POLICY_REFUSAL") {
    return { action: "block", decision: invDec, why: invalidVerdict.status };
  }
  if (invDec === "BLOCK_UNKNOWN") {
    const hasRoute = Boolean(brief.failure?.modelId || brief.failure?.providerId || brief.model);
    const record = zaicodeInvalidRequestFailure(brief.sessionId);
    const attempts = record?.fingerprint === invalidVerdict.fingerprint ? record.attempts : 0;
    if (hasRoute && attempts === 0) {
      return {
        action: "switch-route",
        decision: "SWITCH_COMPATIBLE_ROUTE",
        why: "Generic invalid_request precommit failover to compatible route",
        fingerprint: invalidVerdict.fingerprint,
      };
    }
    return { action: "block", decision: invDec, why: invalidVerdict.status };
  }
  return undefined;
}
