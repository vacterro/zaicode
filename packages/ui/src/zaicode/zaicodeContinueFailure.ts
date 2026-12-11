/**
 * T-735: Auto Continue used to retry every failed step on the same 60-second
 * timer. That is correct for a transport hiccup and actively harmful for a
 * structural answer such as `fault.subscribe.sessionNotFound`: resending the
 * same command to an identity the Host does not hold can never succeed and
 * only produces another failure toast. Classify the answer before scheduling
 * the retry, and keep one broken project from touching healthy siblings.
 */

export type ZaicodeContinueFailureClass =
  | "session-not-found"
  | "workspace-mismatch"
  | "not-connected"
  | "authority"
  | "provider"
  | "transport"
  | "unknown";

export interface ZaicodeContinueFailureVerdict {
  classification: ZaicodeContinueFailureClass;
  /** True only when resending the identical step has a real chance to succeed. */
  retryable: boolean;
  /** One operator sentence naming the safe next action. */
  operatorAction: string;
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).toLowerCase();
}

/** Stable identity of the thing a plan step sends to, for incident bookkeeping. */
export function zaicodeContinueStepKey(step: {
  kind: "session" | "start";
  projectKey: string;
  sessionId?: string;
}): string {
  return step.kind === "session"
    ? `${step.projectKey}\u0001${step.sessionId ?? ""}`
    : `${step.projectKey}\u0001new`;
}

export function classifyZaicodeContinueFailure(error: unknown): ZaicodeContinueFailureVerdict {
  const message = messageOf(error);

  if (
    message.includes("fault.subscribe.sessionnotfound") ||
    message.includes("proto.sessionnotfound") ||
    message.includes("session not found") ||
    message.includes("not active and not persisted")
  ) {
    return {
      classification: "session-not-found",
      retryable: false,
      operatorAction:
        "Open the session's error panel: Reconnect and the diagnostics are the only safe recovery; resending cannot invent a missing record.",
    };
  }

  if (
    message.includes("workspacemismatch") ||
    message.includes("workspaceidentitymismatch") ||
    message.includes("workspace mismatch")
  ) {
    return {
      classification: "workspace-mismatch",
      retryable: false,
      operatorAction:
        "The session belongs to a different workspace; continue it from that project, never across the boundary.",
    };
  }

  if (
    message.includes("project not connected") ||
    message.includes("host unavailable") ||
    message.includes("not connected")
  ) {
    return {
      classification: "not-connected",
      retryable: true,
      operatorAction: "The project's Host is not reachable; the next pass retries when it reconnects.",
    };
  }

  if (
    message.includes("authority") ||
    message.includes("budget") ||
    message.includes("paused") ||
    message.includes("switched off")
  ) {
    return {
      classification: "authority",
      retryable: false,
      operatorAction:
        "Current authority or the project switch refuses this continuation; automatic retries stay off until that changes.",
    };
  }

  if (
    message.includes("provider") ||
    message.includes("rate limit") ||
    message.includes("429") ||
    message.includes("overloaded") ||
    message.includes("timed out") ||
    message.includes("timeout")
  ) {
    return {
      classification: "provider",
      retryable: true,
      operatorAction: "The provider is temporarily unavailable; the next pass retries after the delay.",
    };
  }

  if (
    message.includes("econn") ||
    message.includes("network") ||
    message.includes("socket") ||
    message.includes("transport") ||
    message.includes("failed to fetch")
  ) {
    return {
      classification: "transport",
      retryable: true,
      operatorAction: "A transport failure; the next pass retries the same step.",
    };
  }

  return {
    classification: "unknown",
    retryable: false,
    operatorAction:
      "Unrecognised failure; automatic retries stay off so an unknown fault cannot loop. Read the message before retrying.",
  };
}
