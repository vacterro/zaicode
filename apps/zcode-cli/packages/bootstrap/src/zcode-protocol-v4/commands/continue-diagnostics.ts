import type { V4SessionRecordView } from "./types.js";

/** Refusal receipts for recognized commands (the gateway maps reasonCode into the ACK). */
export class V4RecognizedContinueRejectedError extends Error {
  constructor(
    readonly reasonCode:
      | "guard.recognizedContinueAuthorizationExpired"
      | "guard.recognizedContinueSessionBusy"
      | "guard.recognizedContinuePlanMode"
      | "guard.recognizedContinueWithoutGoal"
      | "guard.recognizedContinueGoalComplete"
      | "guard.recognizedContinueBudgetExhausted"
      | "guard.recognizedContinueResumeFailed"
      | "guard.recognizedContinueRouterUnavailable",
    message: string,
    readonly diagnostics?: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = "V4RecognizedContinueRejectedError";
  }
}

/** A turn already holds the session: a continuation admitted now would overlap it. */
export function isSessionBusyForContinue(record: V4SessionRecordView): boolean {
  return (
    record.activeAbortController !== undefined ||
    record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined
  );
}

/**
 * Classifies whether a continuation failure or refusal reason is eligible
 * for automatic retry/recovery by the queue auto-drain worker.
 */
export function isContinueReasonRecoveryEligible(reasonCode: string): boolean {
  switch (reasonCode) {
    case "guard.recognizedContinueSessionBusy":
    case "guard.recognizedContinueResumeFailed":
    case "guard.recognizedContinueRouterUnavailable":
      return true;
    default:
      return false;
  }
}
