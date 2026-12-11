import {
  decideReplaySafety,
  type ReplaySafetyDecision,
  type ReplaySafetyVerdict,
  type TurnCommitProvenance,
} from "@zcode/shared";
import type { SessionErrorInfo } from "@zcode/shared/zcode-protocol-v4";
import type { ZaicodeSessionBrief, ZaicodeSessionFailureBrief } from "./zaicodeSessionBrief.js";
import { isZaicodeQuotaWall } from "./zaicodeRetryPolicy.js";

/**
 * T-500 (SRC-353:R005/R006): the one replay-safety decision, read from the facts the
 * app already has.
 *
 * The defect: a stream that failed AFTER it committed output was answered with a
 * plain whole-turn resend. The pane's countdown and the background watcher both
 * decided "retryable" from `zaicodeRetryClassOf`, which never looks at what the turn
 * already did — so a post-commit `stream_transport_error` read as an ordinary
 * transient hiccup and was resent up to the hard cap.
 *
 * This module mounts nothing and schedules nothing. It is the pure reading the two
 * existing owners adopt, so they cannot disagree, and neither becomes a second
 * scheduler. The decision itself lives in `@zcode/shared/replay-safety`, next to the
 * invalid-request classifier, because the pane and the headless owner both need it.
 */

/** The subset of a live pane error this layer reads. */
type ReplayErrorLike = Pick<SessionErrorInfo, "code" | "message"> & {
  attribution?: SessionErrorInfo["attribution"];
};

/**
 * What the turn is provably known to have committed.
 *
 * T-501: the adapter/core now carry the real vocabulary, so this reads it when it is
 * there. `streamOutputCommitted` remains the fallback, and it proves only that
 * SOMETHING was committed — never that it was a tool. Inferring committed-tool state
 * from committed-text state is exactly what the handoff forbids, so a committed stream
 * with no finer fact is reported as UNKNOWN_SIDE_EFFECT and fails closed rather than
 * claiming a resend is safe.
 */
function commitProvenanceFrom(
  provenance: TurnCommitProvenance | undefined,
  streamOutputCommitted: boolean | undefined,
): TurnCommitProvenance | undefined {
  if (provenance !== undefined) return provenance;
  if (streamOutputCommitted === undefined) return undefined;
  return streamOutputCommitted ? "UNKNOWN_SIDE_EFFECT" : "NO_OUTPUT";
}

function isAuthorizationRefusal(code: string | undefined, reason: string | undefined): boolean {
  const text = `${code ?? ""} ${reason ?? ""}`;
  return /policy|refus|forbidden|unauthor|401|403/i.test(text) && !/auth_?missing/i.test(text);
}

function isQuotaFailure(failure: ZaicodeSessionFailureBrief): boolean {
  if (failure.providerFailureClass === "quota") return true;
  const text = `${failure.code} ${failure.reason ?? ""} ${failure.providerErrorCode ?? ""} ${failure.providerErrorMessage ?? ""}`;
  return /quota|rate_?limit|exceeded|429|resource_exhausted/i.test(text);
}

/**
 * Did this failure happen on an established stream? A stream failure with no commit
 * fact must fail closed; every other failure shape keeps its existing answer.
 */
function isStreamFailure(attribution: SessionErrorInfo["attribution"] | undefined): boolean {
  if (!attribution) return false;
  if (attribution.errorPhase === "stream" || attribution.transport === "sse") return true;
  const reason = attribution.reason ?? "";
  return /stream|network_error|proxy_error|stale_connection|idle_timeout|timeout|tls_error/i.test(reason);
}

/**
 * The verdict for a pane's live error. `retryable` is the adapter's pre-commit
 * classification, passed through unchanged: this layer only adds the commit fact the
 * adapter already knew but never forwarded.
 */
export function zaicodeReplaySafetyOfError(error: ReplayErrorLike): ReplaySafetyVerdict {
  const attribution = error.attribution;
  return decideReplaySafety({
    authorizationRefused: isAuthorizationRefusal(error.code, attribution?.reason),
    ...(attribution?.retryable !== undefined ? { retryable: attribution.retryable } : {}),
    ...(attribution?.streamOutputCommitted !== undefined
      ? { streamOutputCommitted: attribution.streamOutputCommitted }
      : {}),
    streamPhase: isStreamFailure(attribution),
    commitProvenance: commitProvenanceFrom(
      attribution?.commitProvenance,
      attribution?.streamOutputCommitted,
    ),
    // T-501: a recorded anchor is what turns a plain refusal into a resume. Only the
    // core knows one exists, so its presence alone decides -- never inferred here.
    ...(attribution?.durableRecoveryAnchorId ? { durableAnchorAvailable: true } : {}),
    ...(attribution?.awaitingToolResultReconciliation
      ? { awaitingToolResultReconciliation: true }
      : {}),
  });
}

/** The verdict for a brief's last failure — the headless owner's reading. */
export function zaicodeReplaySafetyOfBrief(
  brief: ZaicodeSessionBrief,
): ReplaySafetyVerdict | undefined {
  const failure = brief.failure;
  if (!failure) return undefined;
  return decideReplaySafety({
    running: brief.running,
    waiting: brief.waiting,
    manuallyStopped: brief.manuallyStopped,
    authorizationRefused: isAuthorizationRefusal(failure.code, failure.reason),
    quotaWall: isZaicodeQuotaWall(brief.sessionId) || isQuotaFailure(failure),
    ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
    ...(failure.streamOutputCommitted !== undefined
      ? { streamOutputCommitted: failure.streamOutputCommitted }
      : {}),
    streamPhase: isStreamFailureBrief(failure),
    commitProvenance: commitProvenanceFrom(failure.commitProvenance, failure.streamOutputCommitted),
    ...(failure.durableRecoveryAnchorId ? { durableAnchorAvailable: true } : {}),
    ...(failure.awaitingToolResultReconciliation
      ? { awaitingToolResultReconciliation: true }
      : {}),
  });
}

/** The brief shape has no `transport`; its `errorPhase`/`reason` are the signals. */
function isStreamFailureBrief(failure: ZaicodeSessionFailureBrief): boolean {
  if (failure.errorPhase === "stream") return true;
  const reason = failure.reason ?? "";
  return /stream|network_error|proxy_error|stale_connection|idle_timeout|timeout|tls_error/i.test(reason);
}

/** True when this failure may be answered with the plain whole turn again. */
export function zaicodeReplaySafetyAllowsWholeTurnResend(
  error: ReplayErrorLike,
): boolean {
  return zaicodeReplaySafetyOfError(error).wholeTurnResendSafe;
}

/**
 * T-500/R008 + T-505 Section 3 & Section 9: may a queue paused by this failure be drained by promoting its head?
 *
 * Queue promotion is an independent question from whole-turn replay:
 * - A whole-turn resend replays the entire turn from scratch, which is dangerous whenever
 *   output or tool calls were committed (wholeTurnResendSafe = false).
 * - Queue promotion advances the queue to execute the next independent item once the
 *   prior turn is terminal and its consequences are reconciled.
 *
 * Rules:
 * 1. UNKNOWN_SIDE_EFFECT is strictly prohibited (admit = false).
 * 2. Uncompleted reconciliation (awaitingToolResultReconciliation = true, or
 *    reconciliationState is "pending" | "failed" | "unknown") blocks promotion
 *    until reconciliation is verified complete, even if an anchor is present.
 * 3. Committed work without a durable recovery anchor blocks promotion (unanchored/unbounded).
 * 4. Committed tool results (TOOL_RESULT_COMMITTED) require confirmed positive settlement
 *    evidence (reconciliationState: "completed"); an absent/false flag is not positive settlement.
 * 5. Completed reconciliation with a durable anchor admits queue promotion.
 */
export function zaicodeReplaySafetyAllowsQueuePromotion(
  failure: ZaicodeSessionFailureBrief | undefined,
): boolean {
  if (!failure) return true;
  if (failure.commitProvenance === "UNKNOWN_SIDE_EFFECT") {
    return false;
  }
  if (failure.awaitingToolResultReconciliation) {
    return false;
  }
  const hasCommittedWork =
    failure.streamOutputCommitted === true ||
    (failure.commitProvenance !== undefined &&
      failure.commitProvenance !== "NO_OUTPUT" &&
      failure.commitProvenance !== "PARTIAL_REASONING" &&
      failure.commitProvenance !== "PARTIAL_TEXT");

  if (hasCommittedWork && !failure.durableRecoveryAnchorId) {
    return false;
  }

  // Multi-state reconciliation settlement verification:
  if (failure.reconciliationState !== undefined) {
    if (failure.reconciliationState !== "completed" && failure.reconciliationState !== "none") {
      return false;
    }
  } else if (failure.commitProvenance === "TOOL_RESULT_COMMITTED") {
    // Committed tool result requires explicit verified settlement ("completed");
    // an absent/false flag is not positive settlement.
    return false;
  }

  return true;
}

export type { ReplaySafetyDecision, ReplaySafetyVerdict };
