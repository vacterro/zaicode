import type { SessionSummary } from "@zcode/shared/zcode-protocol-v4";

/** The queue's error column has no length of its own; a reason is a line, not a log. */
const MAX_REASON_CHARS = 600;

const words = (value: string | undefined): string | undefined => value?.trim() || undefined;

/**
 * Why a turn that ended in "error" failed, in the operator's words: the provider's own
 * message, its status and the recorded code. A turn whose summary recorded nothing still
 * names that, so a failed task never reads as failed for no reason. The summary's failure
 * is the current turn's: a new turn clears the one before it.
 */
export function terminalFailureReason(summary: Pick<SessionSummary, "lastFailure">): string {
  const failure = summary.lastFailure;
  if (!failure) return "The turn failed; no reason was recorded.";
  const code = words(failure.code);
  const status = failure.statusCode !== undefined ? ` (HTTP ${failure.statusCode})` : "";
  const cause =
    words(failure.providerErrorMessage) ?? words(failure.reason) ?? words(failure.providerErrorCode);
  const head = `${code ?? "The turn failed"}${status}`;
  const reason = cause && cause !== code ? `${head}: ${cause}` : head;
  return reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS - 1)}…` : reason;
}
