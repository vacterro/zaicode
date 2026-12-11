import type { SessionGoal, TraceContext } from "../deps.js";
import { isTurnCancellationError } from "../helpers/turn-errors.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { TargetCompletionVerificationResult } from "./target-completion-verification.js";

/**
 * T-781: non-streaming model calls are capped by the provider at 65536 output
 * tokens. The verifier inherits the bound thinking configuration, but its
 * verdict is small; it must still respect the service limit or the goal loop
 * fails closed on the 131000-token model maximum.
 */
export const TARGET_VERIFIER_MAX_OUTPUT_TOKENS = 65_536;

export function targetVerifierMaxOutputTokens(modelMax: number | undefined): number {
  return Math.min(
    modelMax ?? TARGET_VERIFIER_MAX_OUTPUT_TOKENS,
    TARGET_VERIFIER_MAX_OUTPUT_TOKENS,
  );
}

export async function runTargetCompletionVerificationWithTelemetry(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    target: SessionGoal;
    traceContext: TraceContext;
  },
  execute: () => Promise<TargetCompletionVerificationResult>,
): Promise<TargetCompletionVerificationResult> {
  const scope = runtime.agentTelemetry.detached({
    executionKind: "foreground",
    operation: "goal_completion_verification",
    targetKind: "goal",
    trigger: "turn",
    traceContext: input.traceContext,
  });
  return scope.run(async () => {
    try {
      const result = await execute();
      scope.setResultType("boolean");
      scope.finishCompleted();
      return result;
    } catch (error) {
      if (isTurnCancellationError(error, input.abortSignal)) {
        scope.finishCancelled("abort_signal");
      } else {
        scope.finishFailed("execute", "unknown", error);
      }
      throw error;
    }
  });
}
