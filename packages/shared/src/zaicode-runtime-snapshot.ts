import {
  saipenV1Next,
  saipenV1NextTask,
  saipenV1ObjectiveLine,
  type SaipenV1Snapshot,
} from "./zaicode-saipen0.js";

/**
 * ZAICODE System Read Model (T-41).
 *
 * One answer to "is this project working, waiting, blocked or done", built
 * from facts other owners hold: SAIPEN's own snapshot (`saipen json`, schema
 * `saipen.v1`; ZAICODE does not re-derive it), the runtime ZAICODE runs
 * (sessions, workers), engine availability and SAIMAIL. Every surface
 * (sidebar tint, composer chip, SAIPEN pane) reads this snapshot and this one
 * state function, so they cannot disagree.
 */

/** The goal as SAIPEN states it: open (auto), paused (open, auto off), blocked, done, or none. */
export type ZaicodeSaipenGoalState = "active" | "paused" | "blocked" | "done" | "none";

export interface ZaicodeSaipenProjection {
  source: "saipen";
  /** The SAIPEN version that answered. */
  protocolVersion: string | null;
  goal: string | null;
  goalState: ZaicodeSaipenGoalState;
  /** The goal's first objective line. */
  objective: string | null;
  /** The goal state as one word (ACTIVE, PAUSED, BLOCKED, DONE, NO GOAL). */
  phase: string | null;
  /** The task being worked on (status `active`). */
  task: string | null;
  /** The checkpoint's next step, only when the checkpoint belongs to this goal. */
  nextAction: string | null;
  /** Why the goal is blocked; null when it is not. */
  blocker: string | null;
  claimedTicket: string | null;
  /** The first task SAIPEN would take next (its own order, not waiting, not blocked). */
  topWorkableTicket: string | null;
  /** The goal is done. null = no goal. */
  closureComplete: boolean | null;
  /** Blocked tasks, `T<n>: why`. */
  parkedWork: string[];
  /** Handoffs waiting in `audit/ingest/` that nobody took yet. */
  pendingHandoffs: number;
  /** Epoch ms of the read. */
  readAt: number;
  error: string | null;
}

/**
 * A blocker that only a person can lift: the operator has to do or decide
 * something. Every other blocker (a dependency, a failing gate) is BLOCKED in
 * the plain sense.
 */
export function isZaicodeHumanBlocker(text: string | null | undefined): boolean {
  return /^\s*(?:OPERATOR_REQUIRED|HUMAN[_ -]?(?:REQUIRED|NEEDED|WAIT)?|AWAITING[_ -]HUMAN|WAIT:\s*(?:human|operator|manual-verify))(?![A-Za-z])/i.test(text ?? "");
}

const GOAL_PHASE: Record<ZaicodeSaipenGoalState, string> = {
  active: "ACTIVE",
  paused: "PAUSED",
  blocked: "BLOCKED",
  done: "DONE",
  none: "NO GOAL",
};

export function zaicodeSaipenGoalState(snapshot: Pick<SaipenV1Snapshot, "goal">): ZaicodeSaipenGoalState {
  const goal = snapshot.goal;
  if (!goal) return "none";
  if (goal.status === "blocked") return "blocked";
  if (goal.status === "done") return "done";
  // An unknown status is never driven: it reads as paused.
  return goal.status === "open" && goal.auto ? "active" : "paused";
}

/** `saipen json` -> the fields every ZAICODE surface uses. */
export function zaicodeSaipenProjectionFromV1(snapshot: SaipenV1Snapshot, readAt: number): ZaicodeSaipenProjection {
  const goalState = zaicodeSaipenGoalState(snapshot);
  const active = snapshot.tasks.find((task) => task.status === "active") ?? null;
  const next = saipenV1NextTask(snapshot);
  const nextAction = saipenV1Next(snapshot);
  return {
    source: "saipen",
    protocolVersion: snapshot.version || null,
    goal: snapshot.goal?.id ?? null,
    goalState,
    objective: snapshot.goal ? saipenV1ObjectiveLine(snapshot.goal) || null : null,
    phase: GOAL_PHASE[goalState],
    task: active?.id ?? null,
    nextAction: nextAction || null,
    blocker: goalState === "blocked" ? snapshot.goal?.blocked?.trim() || "blocked" : null,
    claimedTicket: active?.id ?? null,
    topWorkableTicket: next?.id ?? null,
    closureComplete: snapshot.goal ? goalState === "done" : null,
    parkedWork: snapshot.tasks
      .filter((task) => task.status === "blocked")
      .map((task) => (task.blocked ? `${task.id}: ${task.blocked}` : task.id)),
    pendingHandoffs: snapshot.inbox.pending.length,
    readAt,
    error: null,
  };
}

export interface ZaicodeBoardCounts {
  doing: number;
  todo: number;
  done: number;
  blocked: number;
}

export interface ZaicodeProjectRuntimeSnapshot {
  project: { path: string; identity?: string };
  /** null = no SAIPEN store governs the project. */
  protocol: ZaicodeSaipenProjection | null;
  /** SAIPEN task counts (doing = active); display only (progress). */
  board: ZaicodeBoardCounts | null;
  sessions: { running: number; waiting: number };
  workers: { running: number };
  engines: { usable: number; blocked: number } | null;
  messages: { unread: number } | null;
  /** The operator marked this goal's block as seen: it no longer raises an alarm. */
  blockerSeen?: boolean;
}

export type ZaicodeProjectRuntimeState = "blocked" | "waiting" | "working" | "pending" | "done" | "idle";

export interface ZaicodeProjectRuntimeVerdict {
  state: ZaicodeProjectRuntimeState;
  /** Short label for chips and tooltips. */
  label: string;
  /** Why, in one sentence. */
  reason: string;
}

/**
 * The one answer. Order matters: a human is needed (blocked / waiting) before
 * anything runs; running work before queued work; done only when SAIPEN says
 * the goal is done.
 */
export function zaicodeProjectRuntimeState(snapshot: ZaicodeProjectRuntimeSnapshot): ZaicodeProjectRuntimeVerdict {
  const protocol = snapshot.protocol;
  const where = protocol ? [protocol.task, protocol.phase].filter(Boolean).join(" ") : "";
  const running = snapshot.sessions.running > 0 || snapshot.workers.running > 0;
  if (protocol?.blocker && !snapshot.blockerSeen) {
    // A person can lift this one: it is waiting for the operator, not stuck.
    if (isZaicodeHumanBlocker(protocol.blocker)) {
      return { state: "waiting", label: "WAITING FOR YOU", reason: protocol.blocker };
    }
    return { state: "blocked", label: "BLOCKED", reason: protocol.blocker };
  }
  if (snapshot.sessions.waiting > 0) {
    return { state: "waiting", label: "WAITING FOR YOU", reason: `${snapshot.sessions.waiting} session(s) wait for an answer` };
  }
  if (running) {
    const parts = [
      snapshot.sessions.running > 0 ? `${snapshot.sessions.running} session(s)` : "",
      snapshot.workers.running > 0 ? `${snapshot.workers.running} worker(s)` : "",
    ].filter(Boolean);
    return { state: "working", label: where || "WORKING", reason: `${parts.join(" and ")} running` };
  }
  if (!protocol) return { state: "idle", label: "no SAIPEN", reason: "the project has no SAIPEN store" };
  if (protocol.blocker) return { state: "idle", label: "BLOCKED · SEEN", reason: protocol.blocker };
  switch (protocol.goalState) {
    case "none":
      return { state: "idle", label: "NO GOAL", reason: "SAIPEN has no goal for this project" };
    case "done": {
      const parked = protocol.parkedWork.length;
      return {
        state: "done",
        label: parked > 0 ? `DONE · ${parked} parked` : "DONE",
        reason: parked > 0 ? `the goal is done; ${parked} task(s) stay blocked` : "the goal is done",
      };
    }
    case "paused":
      return { state: "waiting", label: "PAUSED", reason: "the goal is paused: nothing carries on until Continue" };
    default: {
      const open = protocol.claimedTicket ?? protocol.topWorkableTicket;
      return {
        state: "pending",
        label: open ?? "GOAL",
        reason: open ? `${open} is ready to run; nothing is running now` : "the goal is open; nothing is running now",
      };
    }
  }
}

/** Orange: a person is needed. Red stays for a project that is really BLOCKED. */
export const ZAICODE_WAITING_COLOR = "#e0884a";

/** One colour language for the state everywhere (sidebar strip, composer chip, SAIPEN pane). */
export const ZAICODE_RUNTIME_STATE_COLOR: Record<ZaicodeProjectRuntimeState, string | null> = {
  blocked: "var(--color-destructive)",
  waiting: ZAICODE_WAITING_COLOR,
  working: "var(--zaicode-highlight, var(--color-warning))",
  pending: "var(--color-warning)",
  done: "var(--color-success)",
  idle: null,
};
