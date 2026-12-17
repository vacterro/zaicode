import { traceContextToLogContext } from "../deps.js";
import type { GoalCompletionVerificationOutput, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { goalVerdictContinues } from "./target-completion-application.js";

/**
 * T33: whether a completion verdict without a next action ends goal
 * continuation. Such a verdict used to end it always, yet most were not
 * decisions at all -- the verifier failed, timed out (120 s on a slow model) or
 * could not read SAIPEN -- so a goal "stopped every few minutes" while it stayed
 * active. Now only a blocked verdict ends it (it includes the stall guard and
 * the long-range checkpoint, both applied by the verdict owner); an undecided
 * check continues the goal. Completion is handled before this is asked.
 */
export function goalContinuationEnds(
  runtime: Pick<AgentRuntimeInternal, "logger">,
  traceContext: TraceContext,
  result: { target: { targetID: string }; verification: GoalCompletionVerificationOutput },
): boolean {
  if (result.verification.nextAction?.trim()) return false;
  const ends = !goalVerdictContinues(result.verification);
  const logContext = {
    ...traceContextToLogContext(traceContext),
    event: ends ? "target.continuation.skipped_blocked" : "target.continuation.undecided_check",
    module: "core.runtime",
    reason: result.verification.reason,
    targetId: result.target.targetID,
  };
  if (ends) runtime.logger?.info("Goal continuation ended on a blocked verdict", logContext);
  else runtime.logger?.warn("Goal continues after a completion check that could not decide", logContext);
  return ends;
}

/**
 * T33: what the continuation prompt says about the last check. An undecided
 * check has no next action, and the persisted verdict is never given one (the
 * UI would show it as the next iteration's title); only this model-only prompt
 * names the step, with the reason the check could not decide.
 */
export function continuationPromptVerification(
  verification: GoalCompletionVerificationOutput | undefined,
): Pick<GoalCompletionVerificationOutput, "nextAction" | "reason"> | undefined {
  if (!verification || verification.nextAction?.trim()) return verification;
  return {
    reason: verification.reason,
    nextAction:
      "The completion check could not decide this time. Take the next concrete step toward the goal and verify it yourself.",
  };
}
