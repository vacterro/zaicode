import type { ReplaySafetyDecision, ReplaySafetyVerdict, TurnCommitProvenance } from "@zcode/shared";
import type { InputProvenanceClaim } from "@zcode/shared/zcode-protocol-v4";
import type { ZaicodeContinueCommand, ZaicodeProjectContinueHandle } from "./zaicodeContinue.js";
import {
  zaicodeReplaySafetyAllowsQueuePromotion,
  zaicodeReplaySafetyOfBrief,
} from "./zaicodeReplaySafety.js";
import {
  claimZaicodeRecovery,
  releaseZaicodeRecovery,
  zaicodeRecoveryClaimed,
} from "./zaicodeRetrySafety.js";
import type { ZaicodeSessionBrief, ZaicodeSessionFailureBrief } from "./zaicodeSessionBrief.js";

/**
 * T-505 (SAIHANDOFF 2026-11-06, section 4/5): the EXECUTION half of replay safety.
 *
 * T-500/T-501 made the decision correct; nothing consumed its positive branches, so a
 * turn that failed after committing a tool result was simply never recovered by any
 * owner -- `wholeTurnResendSafe` is false for it, and the background owner read that as
 * "send nothing". It proves a decision but performed no recovery.
 *
 * The distinction the product was missing:
 *
 * - a WHOLE-TURN RESEND (`retryTurn`) rewinds and replays the turn, so a committed tool
 *   call runs again. Forbidden for every committed turn (T-500).
 * - a CONTINUATION appends one new input after the failed turn. It replays nothing: the
 *   resumed runtime rebuilds provider history from the persisted parts, so a committed
 *   tool result arrives as a tool message and the model continues after it
 *   (`session-history-hydrator.ts:149-190`). A tool part that never reached a terminal
 *   state is replayed as an explicit interrupted result, never re-executed.
 *
 * So one validated continuation IS the checkpoint resume. This module is the only place
 * that turns the positive decisions into that send, and it reuses the existing dispatch
 * sink (`zaicodeContinueHost.ts`), the existing per-episode recovery lease
 * (`claimZaicodeRecovery`) and the existing attempt budget -- no second scheduler, no
 * second queue engine, no renderer timer as the execution authority.
 *
 * What this layer deliberately does NOT do: read the journal, invent a tool result, or
 * rebuild an acknowledgment. The host already did that read and published its outcome as
 * `commitProvenance` / `durableRecoveryAnchorId` / `awaitingToolResultReconciliation`
 * (`turn-commit-facts.ts` folds the turn's own events; `sessions-index-projection.ts`
 * forwards them). Re-deriving it in the renderer from the same payload would be a second
 * source of truth over the same facts, and fabricating a result from prose is exactly
 * what the handoff forbids.
 */

/** The operation a failure authorizes. `wait` is "later"; `block` needs a human. */
export type ZaicodeReplayRecoveryPlan =
  | { action: "retry"; decision: "RETRY_PRECOMMIT_REQUEST"; why: string }
  | { action: "resume"; decision: "RESUME_FROM_DURABLE_ANCHOR"; anchorId: string; why: string }
  | {
      action: "reconcile";
      decision: "RECONCILE_COMMITTED_TOOL_RESULT";
      anchorId: string;
      why: string;
    }
  | {
      action: "wait";
      decision: "WAIT_FOR_RUNNING_EXECUTION" | "WAIT_FOR_PROVIDER";
      why: string;
    }
  | {
      action: "block";
      decision:
        | "BLOCK_UNSAFE_WHOLE_TURN_REPLAY"
        | "BLOCK_UNKNOWN_OUTCOME"
        | "BLOCK_AUTHORIZATION"
        | "BLOCK_OPERATOR_STOP";
      why: string;
    };

/**
 * The one provenance that makes an anchor meaningful. The core only records a durable
 * anchor for a committed tool RESULT (`turn-commit-facts.ts` filters `kind === "tool_result"`
 * and the `tool_result_committed` ledger status), so an anchor arriving next to any other
 * provenance is an inconsistent payload -- a value that must fail closed, never resume.
 */
const PROVENANCE_WITH_ANCHOR: TurnCommitProvenance = "TOOL_RESULT_COMMITTED";

/**
 * The plan for one failed brief: pure, so the retry owners, the queue gate and a test
 * all read the same answer. `undefined` means the brief carries no failure at all.
 */
export function planZaicodeReplayRecovery(
  brief: ZaicodeSessionBrief,
): ZaicodeReplayRecoveryPlan | undefined {
  const verdict = zaicodeReplaySafetyOfBrief(brief);
  if (!verdict) return undefined;
  return planOfVerdict(brief.failure, verdict);
}

function planOfVerdict(
  failure: ZaicodeSessionFailureBrief | undefined,
  verdict: ReplaySafetyVerdict,
): ZaicodeReplayRecoveryPlan {
  const decision: ReplaySafetyDecision = verdict.decision;
  switch (decision) {
    case "BLOCK_OPERATOR_STOP":
    case "BLOCK_AUTHORIZATION":
    case "BLOCK_UNKNOWN_OUTCOME":
    case "BLOCK_UNSAFE_WHOLE_TURN_REPLAY":
      return { action: "block", decision, why: verdict.reason };
    case "WAIT_FOR_RUNNING_EXECUTION":
    case "WAIT_FOR_PROVIDER":
      return { action: "wait", decision, why: verdict.reason };
    case "RETRY_PRECOMMIT_REQUEST":
      return { action: "retry", decision, why: verdict.reason };
    case "RESUME_FROM_DURABLE_ANCHOR":
    case "RECONCILE_COMMITTED_TOOL_RESULT": {
      const anchorId = failure?.durableRecoveryAnchorId?.trim() ?? "";
      // The decision names a checkpoint; the payload must carry the operation identity
      // that anchor names. A decision without one is a payload this build cannot trust,
      // and guessing an anchor would fabricate the durable proof the decision rests on.
      if (!anchorId) {
        return {
          action: "block",
          decision: "BLOCK_UNSAFE_WHOLE_TURN_REPLAY",
          why: `${decision} requires a durable anchor; the failure carries none.`,
        };
      }
      const provenance = failure?.commitProvenance;
      if (provenance !== undefined && provenance !== PROVENANCE_WITH_ANCHOR) {
        return {
          action: "block",
          decision: "BLOCK_UNSAFE_WHOLE_TURN_REPLAY",
          why: `Anchor ${anchorId} arrived with ${provenance}, which never produces one.`,
        };
      }
      return decision === "RESUME_FROM_DURABLE_ANCHOR"
        ? { action: "resume", decision, anchorId, why: verdict.reason }
        : { action: "reconcile", decision, anchorId, why: verdict.reason };
    }
  }
}

/** True when this plan means "one continuation leaves this window now". */
export function isZaicodeReplayRecoverySend(
  plan: ZaicodeReplayRecoveryPlan | undefined,
): plan is Extract<ZaicodeReplayRecoveryPlan, { action: "retry" | "resume" | "reconcile" }> {
  return plan !== undefined && (plan.action === "retry" || plan.action === "resume" || plan.action === "reconcile");
}

/**
 * Does this failure authorize the plain continuation the background owner sends?
 *
 * This replaces the T-500 veto on `wholeTurnResendSafe`: that predicate answers "may the
 * whole turn be re-sent", which stays `false` for every committed turn and is still the
 * gate the pane's `retryTurn` obeys. The question here is different and narrower -- "may
 * THIS owner append one continuation?" -- and it is admitted for a proven checkpoint.
 * A committed turn with no anchor is still refused, unchanged.
 */
export function zaicodeReplayRecoveryAllowsContinuation(brief: ZaicodeSessionBrief): boolean {
  const plan = planZaicodeReplayRecovery(brief);
  return plan === undefined ? true : isZaicodeReplayRecoverySend(plan);
}

/** True while some owner holds the recovery lease for this exact episode. */
export function zaicodeReplayRecoveryPending(sessionId: string, episodeUpdatedAt: number): boolean {
  return zaicodeRecoveryClaimed(sessionId, episodeUpdatedAt);
}

export type ZaicodeReplayRecoveryOutcome =
  | {
      status: "dispatched";
      action: "retry" | "resume" | "reconcile";
      decision: ReplaySafetyDecision;
      anchorId?: string;
    }
  | { status: "held"; action: "wait" | "block"; decision: ReplaySafetyDecision; why: string }
  | { status: "already-claimed"; decision: ReplaySafetyDecision }
  | { status: "no-host"; action: "retry" | "resume" | "reconcile" }
  | { status: "refused"; action: "retry" | "resume" | "reconcile"; reason: string };

/**
 * Perform the recovery the plan names, exactly once, through the canonical send path.
 *
 * Order matters. The lease is taken AFTER every gate and BEFORE the send, which is what
 * makes a second window, a renderer reload or a second supervisor unable to append a
 * second continuation for the same episode -- and it is released when the send never
 * left, so a transport failure does not strand the episode unrecoverable.
 */
export async function dispatchZaicodeReplayRecovery(input: {
  brief: ZaicodeSessionBrief;
  command: ZaicodeContinueCommand;
  handle: Pick<ZaicodeProjectContinueHandle, "send"> | null;
  canDispatch?: () => boolean;
  inputProvenance?: InputProvenanceClaim;
}): Promise<ZaicodeReplayRecoveryOutcome> {
  const plan = planZaicodeReplayRecovery(input.brief);
  if (!plan) {
    return {
      status: "held",
      action: "block",
      decision: "BLOCK_UNKNOWN_OUTCOME",
      why: "This brief records no failure to recover.",
    };
  }
  if (plan.action === "wait" || plan.action === "block") {
    return {
      status: "held",
      action: plan.action,
      decision: plan.decision,
      why: plan.why,
    };
  }
  if (!input.handle) return { status: "no-host", action: plan.action };
  // One durable lease per episode for the checkpoint branches. A plain pre-commit retry
  // keeps its existing attempt budget: taking the lease there would make an ordinary
  // transient failure one-shot across a reload, which the handoff forbids.
  const leased = plan.action === "resume" || plan.action === "reconcile";
  if (leased && !claimZaicodeRecovery(input.brief.sessionId, input.brief.updatedAt)) {
    return { status: "already-claimed", decision: plan.decision };
  }
  const commandId = `replay-${plan.action}-${input.brief.sessionId}-${input.brief.updatedAt}`;
  try {
    await input.handle.send(input.brief.sessionId, input.command, {
      idleOnly: true,
      commandId,
      ...(input.canDispatch ? { canDispatch: input.canDispatch } : {}),
      inputProvenance: input.inputProvenance ?? {
        origin: "agent_runtime",
        source: "background_automation",
        producerId: "zaicode-replay-recovery",
      },
    });
  } catch (error) {
    if (leased) releaseZaicodeRecovery(input.brief.sessionId);
    return {
      status: "refused",
      action: plan.action,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    status: "dispatched",
    action: plan.action,
    decision: plan.decision,
    ...(plan.action === "retry" ? {} : { anchorId: plan.anchorId }),
  };
}

export type ZaicodeQueuePromotionDecision =
  | { admit: true; why: string }
  | {
      admit: false;
      reason: "turn-not-terminal" | "unreconciled-effect" | "recovery-pending";
      why: string;
    };

/**
 * T-505 section 9: queue promotion is a DIFFERENT question from whole-turn replay.
 *
 * The old gate derived promotion from `wholeTurnResendSafe`, so a committed turn that had
 * a perfectly good checkpoint blocked its own queue for ever -- the queue was held by a
 * question nobody was asking. The checks below are independent, and the first failing one
 * names itself so the caller can report a real reason instead of a boolean:
 *
 *   A. the failed turn is terminal (nothing live, nobody waiting, not stopped by hand);
 *   B. no consequential work is left unresolved (an unbounded outcome, or a committed
 *      result whose own gate says it cannot be reconciled);
 *   C. no checkpoint recovery is currently pending for this episode -- promoting the
 *      head while a continuation is in flight would run two inputs at once;
 *   D. the head item and the project/session policy still admit it (the caller's own
 *      queue-head identity, attempt budget and switch; unchanged).
 */
export function decideZaicodeQueuePromotion(input: {
  running?: boolean;
  waiting?: boolean;
  manuallyStopped?: boolean;
  failure?: ZaicodeSessionFailureBrief;
  recoveryPending?: boolean;
}): ZaicodeQueuePromotionDecision {
  if (input.running) {
    return { admit: false, reason: "turn-not-terminal", why: "A live execution still owns this turn." };
  }
  if (input.waiting) {
    return {
      admit: false,
      reason: "turn-not-terminal",
      why: "The session is waiting on the operator; the queue must not overtake that answer.",
    };
  }
  if (input.manuallyStopped) {
    return {
      admit: false,
      reason: "turn-not-terminal",
      why: "The operator stopped this episode; no automatic promotion follows it.",
    };
  }
  if (input.recoveryPending) {
    return {
      admit: false,
      reason: "recovery-pending",
      why: "A checkpoint recovery holds this episode's lease; the head waits for it to settle.",
    };
  }
  const failure = input.failure;
  if (!failure) return { admit: true, why: "No recorded failure stands in front of the queue." };
  if (failure.commitProvenance === "UNKNOWN_SIDE_EFFECT") {
    return {
      admit: false,
      reason: "unreconciled-effect",
      why: "This turn's side effects cannot be bounded; promotion needs exact reconciliation first.",
    };
  }
  if (failure.awaitingToolResultReconciliation && !failure.durableRecoveryAnchorId) {
    return {
      admit: false,
      reason: "unreconciled-effect",
      why: "A committed tool result has no operation identity to reconcile against.",
    };
  }
  if (!zaicodeReplaySafetyAllowsQueuePromotion(failure)) {
    return {
      admit: false,
      reason: "unreconciled-effect",
      why: "The failed turn committed work that a next item would run on top of.",
    };
  }
  return {
    admit: true,
    why: "The failed turn is settled and its committed work is reconciled or recoverable.",
  };
}