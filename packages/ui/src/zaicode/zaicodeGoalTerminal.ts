import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";

/**
 * T-524 (P0): the ONE reading of "this logical goal is terminally complete".
 *
 * The verified-terminal fact is SAIPEN's persisted goal status, published in the
 * session brief as `goalStatus`. Nothing here sniffs chat text or a rendered
 * marker, and no producer is allowed to hold its own copy of this predicate: the
 * auto-goal tail and the chat AutoRetry both ask this module, so a complete goal
 * cannot be closed in one place and still open in another.
 */

/** A goal lifecycle status that is TERMINAL for the logical goal. */
export function zaicodeGoalTerminalStatus(status: string | null | undefined): boolean {
  return status === "complete";
}

/** The live terminal fact for one session, from the published brief. */
export function zaicodeGoalTerminalForSession(sessionId: string): boolean {
  const brief = useZaicodeSessionBriefs
    .getState()
    .sessions.find((row) => row.sessionId === sessionId);
  return zaicodeGoalTerminalStatus(brief?.goalStatus);
}

/**
 * The goal status this target already shows, read at ARM time. It decides
 * whether newly armed work rides an unfinished goal (the work belongs to it) or
 * a goal that already reached its terminal state (the submission is new
 * authorized work, so its producer may open a fresh goal).
 */
export function zaicodeGoalTerminalAtArm(projectKey: string, sessionId: string | null): boolean {
  try {
    const own = useZaicodeSessionBriefs
      .getState()
      .sessions.filter((brief) => brief.projectKey === projectKey);
    const target = sessionId
      ? own.find((brief) => brief.sessionId === sessionId)
      : own.length === 1
        ? own[0]
        : undefined;
    return zaicodeGoalTerminalStatus(target?.goalStatus);
  } catch {
    // An unreadable store proves nothing about a terminal goal.
    return false;
  }
}

/**
 * May an automatic retry of an ALREADY REPORTED failure still go out?
 *
 * `goalTerminalAtReport` is the goal's state when the failure was reported. A
 * goal that the operator arms new work over is already terminal at that point,
 * so its failure keeps its recoverable retry. A goal that becomes terminal
 * AFTERWARDS means the attempt belonged to goal work that has since been
 * verified complete: the pending retry is a stale automatic producer and is
 * settled instead of sent.
 */
export function zaicodeGoalTerminalBlocksAutomaticSend(state: {
  goalTerminalAtReport: boolean;
  goalTerminalNow: boolean;
}): boolean {
  return !state.goalTerminalAtReport && state.goalTerminalNow;
}
