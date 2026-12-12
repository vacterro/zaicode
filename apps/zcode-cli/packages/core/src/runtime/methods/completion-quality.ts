import {
  requiredZaicodeQualityObligations,
  type ResolvedZaicodeQualityPolicy,
} from "@zcode/shared";
import {
  GoalCompletionDisposition,
  goalCompletionDispositionOf,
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
    return {
      ...board,
      passed: false,
      disposition: GoalCompletionDisposition.Continue,
      reason: `${board.reason} [independent quality review rejected: ${reviewerReason}]`,
      nextAction:
        model.nextAction?.trim() ||
        `Resolve independent quality review finding before claiming completion: ${reviewerReason}`,
      ...(mergedQuality ? { quality: mergedQuality } : {}),
    };
  }

  return {
    ...board,
    ...(mergedQuality ? { quality: mergedQuality } : {}),
  };
}
