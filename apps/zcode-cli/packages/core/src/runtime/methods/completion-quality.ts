import {
  requiredZaicodeQualityObligations,
  type ResolvedZaicodeQualityPolicy,
} from "@zcode/shared";
import {
  GoalCompletionDisposition,
  goalCompletionDispositionOf,
  isGoalCompletionBlockedDisposition,
  isGoalCompletionComplete,
  type GoalCompletionVerificationOutput,
} from "../deps.js";

/**
 * T-650 / SAIHANDOFF MODE 2 §9: connect the quality policy to completion while
 * preserving independent protocol and product-quality dispositions.
 */

/** What the verifier prompt must demand, derived from the effective policy. */
export function qualityPromptFor(
  policy: ResolvedZaicodeQualityPolicy | undefined,
): { level: string; obligations: readonly string[] } | undefined {
  if (!policy) return undefined;
  return {
    level: policy.level,
    obligations: requiredZaicodeQualityObligations(policy.level, {
      independentReview: policy.independentReview,
    }),
  };
}

/**
 * Preserve independent meanings of protocol disposition and product-quality review:
 * - A positive reviewer can NEVER override a non-complete board (e.g. human/external blocker).
 * - A board COMPLETE can NEVER override a negative independent quality review.
 * - Final completion under Quality Max requires BOTH protocol and quality acceptance.
 */
export function mergeSaipenAndModelVerification(
  board: GoalCompletionVerificationOutput | null | undefined,
  model: GoalCompletionVerificationOutput,
): GoalCompletionVerificationOutput {
  if (!board) return model;
  const boardDisposition = goalCompletionDispositionOf(board);
  const modelDisposition = goalCompletionDispositionOf(model);
  const mergedQuality = model.quality
    ? {
        ...model.quality,
        protocolDisposition: boardDisposition,
        reviewDisposition: modelDisposition,
      }
    : undefined;

  if (!isGoalCompletionComplete(board)) {
    return {
      ...board,
      ...(mergedQuality ? { quality: mergedQuality } : {}),
    };
  }

  if (!isGoalCompletionComplete(model)) {
    const reviewerReason = model.reason.trim() || "independent quality review did not pass";
    const nextAction = model.nextAction?.trim();
    // T-825: the verifier prompt asks for an EMPTY nextAction when everything that is left
    // needs a human or an unavailable resource. That answer is a blocker, not a finding to
    // resolve: inventing a next action for it repeated one turn 293 times. A verifier that
    // failed (it carries its own disposition) is no such answer and keeps the retry below.
    const blocked = isGoalCompletionBlockedDisposition(modelDisposition)
      ? modelDisposition
      : !model.disposition && !nextAction
        ? GoalCompletionDisposition.BlockedHuman
        : null;
    if (blocked) {
      return {
        ...board,
        passed: false,
        disposition: blocked,
        reason: `${board.reason} [independent quality review: the remaining work cannot be done here: ${reviewerReason}]`,
        ...(mergedQuality ? { quality: { ...mergedQuality, reviewDisposition: blocked } } : {}),
      };
    }
    return {
      ...board,
      passed: false,
      disposition: GoalCompletionDisposition.Continue,
      reason: `${board.reason} [independent quality review rejected: ${reviewerReason}]`,
      nextAction:
        nextAction ||
        `Resolve independent quality review finding before claiming completion: ${reviewerReason}`,
      ...(mergedQuality ? { quality: mergedQuality } : {}),
    };
  }

  return {
    ...board,
    ...(mergedQuality ? { quality: mergedQuality } : {}),
  };
}
