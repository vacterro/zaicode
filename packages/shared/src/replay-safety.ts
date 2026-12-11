/**
 * T-500 (SAIHANDOFF 2026-11-05, SRC-353:R005/R006): a stream that failed AFTER it
 * committed output must not be answered with a plain whole-turn resend.
 *
 * The observed failure was `stream_transport_error` / "Upstream stream failed after
 * output commit" with `attribution.retryable=false`, and the UI showed "Auto-retry
 * attempt 4/50" for it. `retryable=false` there means only that resending the
 * IDENTICAL request will not help; it says nothing about what the turn already did.
 * A resend replays whatever the committed output contained — and if that output
 * held a tool call, the tool runs a second time.
 *
 * This is the one decision both retry owners (the open pane's countdown and the
 * background watcher) ask, so they cannot disagree about whether a given failure may
 * be re-sent. One recovery owner per execution generation: a `false` here means
 * neither owner may answer this episode with the same whole turn.
 *
 * It never invents a commit state it was not given. Absent evidence that the turn
 * stopped before committing anything, the answer is the safe one.
 */

/** The handoff's decision set. Exactly one applies to a given failure. */
export type ReplaySafetyDecision =
  /** The turn failed before committing any output: the identical request is safe. */
  | "RETRY_PRECOMMIT_REQUEST"
  /** A durable anchor exists; resume from it. Never a whole-turn resend. */
  | "RESUME_FROM_DURABLE_ANCHOR"
  /** A committed tool result's acknowledgement is missing; reconcile by op id. */
  | "RECONCILE_COMMITTED_TOOL_RESULT"
  /** A live execution still owns this turn. */
  | "WAIT_FOR_RUNNING_EXECUTION"
  /** The provider is a wall (quota/rate); asking again does not lift it. */
  | "WAIT_FOR_PROVIDER"
  /** Output was committed; a whole-turn resend would replay committed effects. */
  | "BLOCK_UNSAFE_WHOLE_TURN_REPLAY"
  /** A policy/authorization refusal. */
  | "BLOCK_AUTHORIZATION"
  /** The operator stopped this episode. */
  | "BLOCK_OPERATOR_STOP"
  /** Side effects cannot be bounded; report a precise blocker. */
  | "BLOCK_UNKNOWN_OUTCOME";

/**
 * What is provably committed for the failed turn, in the handoff's vocabulary.
 * A nullish value means the fact never reached this layer and must not be guessed.
 */
export type TurnCommitProvenance =
  | "NO_OUTPUT"
  | "PARTIAL_REASONING"
  | "PARTIAL_TEXT"
  | "PARTIAL_TOOL_CALL"
  | "COMPLETE_TOOL_CALL_NOT_EXECUTED"
  | "TOOL_EXECUTION_COMMITTED"
  | "TOOL_RESULT_COMMITTED"
  | "UNKNOWN_SIDE_EFFECT";

/**
 * T-501: the one machine-readable list of the vocabulary above, so the
 * transport schema, the projection guard and the UI reading cannot drift apart
 * on a value one of them forgot. Order is the escalation rank an adapter uses
 * when a turn committed more than one kind of output: it must report the most
 * consequential fact it saw, never the last one.
 */
export const TURN_COMMIT_PROVENANCE = [
  "NO_OUTPUT",
  "PARTIAL_REASONING",
  "PARTIAL_TEXT",
  "PARTIAL_TOOL_CALL",
  "COMPLETE_TOOL_CALL_NOT_EXECUTED",
  "TOOL_EXECUTION_COMMITTED",
  "TOOL_RESULT_COMMITTED",
  "UNKNOWN_SIDE_EFFECT",
] as const satisfies readonly TurnCommitProvenance[];

/**
 * T-505 / SRC-358: Multi-state reconciliation lifecycle state.
 * Produced authoritatively by Host from turn execution facts and committed tool results.
 */
export const RECONCILIATION_STATE = [
  "none",
  "pending",
  "completed",
  "failed",
  "unknown",
] as const;
export type ReconciliationState = (typeof RECONCILIATION_STATE)[number];

/** True only for a reconciliation state this build understands. */
export function isReconciliationState(value: unknown): value is ReconciliationState {
  return typeof value === "string" && (RECONCILIATION_STATE as readonly string[]).includes(value);
}

/** True only for a value this build understands; anything else stays unread. */
export function isTurnCommitProvenance(value: unknown): value is TurnCommitProvenance {
  return typeof value === "string" && (TURN_COMMIT_PROVENANCE as readonly string[]).includes(value);
}

/**
 * T-501: the more consequential of two provenance facts. An adapter accumulates
 * what a turn committed across many stream events; the last text delta after a
 * complete tool call must not downgrade the turn to PARTIAL_TEXT.
 */
export function worseTurnCommitProvenance(
  left: TurnCommitProvenance | undefined,
  right: TurnCommitProvenance | undefined,
): TurnCommitProvenance | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return TURN_COMMIT_PROVENANCE.indexOf(left) >= TURN_COMMIT_PROVENANCE.indexOf(right)
    ? left
    : right;
}

export interface ReplaySafetyInput {
  /** A live execution still owns the turn. */
  running?: boolean;
  /** The session is waiting on the operator (a question or a permission). */
  waiting?: boolean;
  /** The operator deliberately stopped this episode. */
  manuallyStopped?: boolean;
  /** A policy or authorization refusal ended the turn. */
  authorizationRefused?: boolean;
  /** The provider's account is a wall (quota/usage limit). */
  quotaWall?: boolean;
  /** The adapter classified the failure retryable for a PRE-commit attempt. */
  retryable?: boolean;
  /**
   * T-500: the adapter had already emitted visible output before it failed. Absent
   * when the fact never reached this layer — which on a stream failure is itself a
   * reason to fail closed.
   */
  streamOutputCommitted?: boolean;
  /**
   * The failure happened on an established stream (`errorPhase: "stream"`, an SSE
   * transport, a stream-shaped reason). Only then does a MISSING commit fact mean
   * "unknown" rather than "this failure never had a stream to commit".
   */
  streamPhase?: boolean;
  /** What the turn is known to have committed. Absent = unknown. */
  commitProvenance?: TurnCommitProvenance;
  /** A durable recovery anchor the core could resume from. Default false. */
  durableAnchorAvailable?: boolean;
  /** A committed tool result exists whose acknowledgement is not yet reconciled. */
  awaitingToolResultReconciliation?: boolean;
}

export interface ReplaySafetyVerdict {
  decision: ReplaySafetyDecision;
  /**
   * True only for RETRY_PRECOMMIT_REQUEST. Every other decision is `false`, so a
   * single `if (!verdict.wholeTurnResendSafe) return;` covers every retry owner.
   */
  wholeTurnResendSafe: boolean;
  /**
   * T-500: what this turn had already committed is why the resend is refused, not
   * the request's own shape. The two refusals need different operator copy -- one is
   * "output was kept", the other is "this request was rejected" -- and a caller that
   * reports the wrong one sends the operator to the wrong repair.
   */
  commitDriven: boolean;
  /** Short operator-facing reason; already final, never localized downstream. */
  reason: string;
}

const COMMITTED_EFFECT: ReadonlySet<TurnCommitProvenance> = new Set([
  "PARTIAL_TOOL_CALL",
  "COMPLETE_TOOL_CALL_NOT_EXECUTED",
  "TOOL_EXECUTION_COMMITTED",
  "TOOL_RESULT_COMMITTED",
]);

function verdict(
  decision: ReplaySafetyDecision,
  reason: string,
  commitDriven = false,
): ReplaySafetyVerdict {
  return { decision, wholeTurnResendSafe: decision === "RETRY_PRECOMMIT_REQUEST", commitDriven, reason };
}

/**
 * The one replay-safety decision. Order is the authority order: an operator stop and
 * an authorization refusal outrank any mechanical recovery; a live execution and a
 * provider wall come next; only then does the commit state decide.
 */
export function decideReplaySafety(input: ReplaySafetyInput): ReplaySafetyVerdict {
  if (input.manuallyStopped) {
    return verdict("BLOCK_OPERATOR_STOP", "The operator stopped this turn; it will not be resent.");
  }
  if (input.authorizationRefused) {
    return verdict("BLOCK_AUTHORIZATION", "This request was refused by policy; it will not be resent.");
  }
  if (input.running) {
    return verdict("WAIT_FOR_RUNNING_EXECUTION", "An execution still owns this turn.");
  }
  if (input.quotaWall) {
    return verdict("WAIT_FOR_PROVIDER", "The account is at its limit; waiting for the reset.");
  }
  if (input.awaitingToolResultReconciliation) {
    return verdict(
      "RECONCILE_COMMITTED_TOOL_RESULT",
      "A committed tool result is not acknowledged; reconciling by operation id.",
    );
  }

  const provenance = input.commitProvenance;
  if (provenance === "UNKNOWN_SIDE_EFFECT") {
    return verdict(
      "BLOCK_UNKNOWN_OUTCOME",
      "This turn's side effects cannot be bounded; it will not be resent.",
      true,
    );
  }
  if (provenance !== undefined && COMMITTED_EFFECT.has(provenance)) {
    if (input.durableAnchorAvailable) {
      return verdict(
        "RESUME_FROM_DURABLE_ANCHOR",
        "Committed work found; resuming from the last durable checkpoint.",
        true,
      );
    }
    return verdict(
      "BLOCK_UNSAFE_WHOLE_TURN_REPLAY",
      "Output was committed; a plain resend would replay committed effects.",
      true,
    );
  }

  // The adapter's own fact is the fallback proof of a commit. `undefined` is not
  // "no commit": on a stream failure the fact may simply never have reached this
  // layer, so a missing one fails closed exactly like `true`. A failure that never
  // reached a stream has no output to have committed, so it is not read this way.
  if (input.streamOutputCommitted !== false && (input.streamOutputCommitted === true || input.streamPhase)) {
    if (input.durableAnchorAvailable) {
      return verdict(
        "RESUME_FROM_DURABLE_ANCHOR",
        "Output was committed; resuming from the last durable checkpoint.",
        true,
      );
    }
    return verdict(
      "BLOCK_UNSAFE_WHOLE_TURN_REPLAY",
      "Output was committed; a plain resend would replay committed effects.",
      true,
    );
  }

  // Committed output is provably absent. `retryable=false` here is the ordinary
  // pre-commit shape (a request-shaped rejection, a bad parameter): the identical
  // request will not help, and that verdict belongs to the invalid-request owner.
  if (input.retryable === false) {
    return verdict(
      "BLOCK_UNSAFE_WHOLE_TURN_REPLAY",
      "This request fails as-is; the identical request will not be sent again.",
    );
  }

  return verdict("RETRY_PRECOMMIT_REQUEST", "No output was committed; the request may be retried.");
}
