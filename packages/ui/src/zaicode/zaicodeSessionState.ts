import type { ZCodeTaskMeta } from "@zcode/shared";
import { executionLivenessFresh, executionLivenessRunning } from "@zcode/shared";
import {
  getTaskListAttention,
  getTaskListRowActivity,
  isTaskListRowActive,
} from "@/v4/taskListRowActivity.js";
import { zaicodeSessionBackgroundActive, zaicodeSessionForegroundActive } from "./zaicodeStall.js";

/**
 * One word for where a session stands (SRC-044): the DONE inbox, CONTINUE ALL,
 * the rows and the crash auto-continue all read this, so a session cut off in
 * the middle is never offered as "finished".
 *
 * - running: the live phase says a turn (or background work) runs now;
 * - waiting: a question or permission waits for the operator;
 * - failed: the last turn ended on an error (limit, network, provider);
 * - interrupted: cut off mid-turn -- the live phase says completedInterrupted
 *   (Stop), or there is no live phase while tasks-index still says running
 *   (the agent process died: crash, kill, restart), or its goal is still open
 *   while nothing runs;
 * - done: finished and not looked at yet;
 * - idle: everything else.
 */
export type ZaicodeSessionState =
  | "running"
  | "waiting"
  | "failed"
  | "interrupted"
  | "done"
  | "idle";

export function zaicodeSessionStateOf(task: ZCodeTaskMeta, now: number = Date.now()): ZaicodeSessionState {
  // T-628/T-633: RUNNING is the agent's turn. A record that still claims
  // background work after the turn settled must not keep the MAIN glyph
  // spinning or the working timer alive; the row reports that claim as its own
  // BG badge, and broad activity stays in isTaskListRowActive for ordering.
  if (zaicodeSessionForegroundActive(task, now)) return "running";
  if (getTaskListAttention(task) !== null || task.pendingInteraction) return "waiting";
  const activity = getTaskListRowActivity(task);
  if (activity ? activity.phase === "error" : task.status === "error") return "failed";
  // A cut-off turn stays INTERRUPTED (recoverable). A background record whose
  // turn already settled falls through to idle: the row's BG badge owns it.
  if (zaicodeWasCutOff(task)) return "interrupted";
  return typeof task.unreadAt === "number" ? "done" : "idle";
}

/**
 * An empty chat (SRC-081): the session never said anything and stands idle (no goal left open,
 * nothing running, waiting or failed). Opening it shows a window with nothing to read, so the
 * project row offers the new-task screen instead. Unknown (no assistant flag yet) is not empty.
 */
export function zaicodeSessionIsEmptyChat(task: ZCodeTaskMeta, now: number = Date.now()): boolean {
  if (getTaskListRowActivity(task)?.hasAssistantOutput !== false) return false;
  // T-628/T-633: a record that still claims work is not an "empty chat" even
  // when its silence window has passed -- it has an unfinished turn to
  // reconcile, and opening the new-task screen must not hide it.
  if (isTaskListRowActive(task, now)) return false;
  if (zaicodeSessionBackgroundActive(task)) return false;
  return zaicodeSessionStateOf(task, now) === "idle";
}

/** Cut off mid-turn (see above); a finished goal or a clean last turn is not. */
export function zaicodeWasCutOff(task: ZCodeTaskMeta): boolean {
  const turn = lastTurnCutOff(task);
  if (turn !== null) return turn;
  const goal = task.target?.status;
  return goal === "active" || goal === "paused";
}

/**
 * T46: the session's last turn itself was cut off. A goal's status is no evidence of that:
 * a blocked verdict parks a goal after a clean turn, in a session that still has its
 * runtime's liveness receipt.
 */
export function zaicodeTurnWasCutOff(task: ZCodeTaskMeta): boolean {
  return lastTurnCutOff(task) === true;
}

/** What the last turn shows: cut off, not cut off, or nothing either way (null). */
function lastTurnCutOff(task: ZCodeTaskMeta): boolean | null {
  const activity = getTaskListRowActivity(task);
  const phase = activity?.phase;
  const proof = activity?.executionLiveness;
  if (
    proof &&
    (proof.orphaned ||
      proof.unconfirmed ||
      phase === "running" ||
      phase === "prewarming") &&
    (!executionLivenessRunning(proof) ||
      !executionLivenessFresh(proof, activity.livenessReceivedAt, Date.now()))
  )
    return true;
  // T-633: a background claim is not a cut-off turn. It is reported as the
  // row's BG fact (fresh or stale); the AGENT's state must not inherit it.
  if (phase === "running" || phase === "prewarming") return false;
  if (phase === "completedInterrupted") return true;
  // tasks-index is written when a turn starts and when it ends (a Stop ends as "completed");
  // a process that died in between leaves "running" behind, whatever the reloaded projection says.
  if (task.status === "running") return true;
  return null;
}

export type { ZaicodeSessionHealthState } from "@zcode/shared";
export { useZaicodeSessionHealthStore } from "./zaicodeSessionHealthStore.js";

export function zaicodeSessionHealthOf(sessionId: string): import("@zcode/shared").ZaicodeSessionHealthState {
  // Pure lookup from health store with fallback to UNOBSERVED
  return (
    (typeof window !== "undefined" &&
      (window as unknown as { __zaicodeSessionHealthStore?: typeof import("./zaicodeSessionHealthStore.js").useZaicodeSessionHealthStore })
        .__zaicodeSessionHealthStore?.getState().getHealth(sessionId)) ||
    "UNOBSERVED"
  );
}

