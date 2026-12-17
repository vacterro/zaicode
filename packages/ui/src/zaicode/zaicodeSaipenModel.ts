import {
  isZaicodeHumanBlocker,
  saipenV1NextTask,
  zaicodeSaipenProjectionFromV1,
  type SaipenV1Snapshot,
  type SaipenV1Task,
  type ZaicodeSaipenProjection,
} from "@zcode/shared";

/**
 * Live, read-only view of a project's SAIPEN store: what `saipen json`
 * (schema `saipen.v1`) says, read by the desktop host. ZAICODE never writes
 * the store's goal, tasks or checkpoint; agents and the operator do that
 * through the `saipen` CLI.
 */
export interface ZaicodeSaipenTicket {
  id: string;
  title: string;
}

export interface ZaicodeSaipenSnapshot {
  /** The goal state as one word (ACTIVE, PAUSED, BLOCKED, DONE, NO GOAL). */
  phase: string | null;
  /** The task being worked on (status `active`). */
  task: string | null;
  /** The checkpoint's next step for this goal. */
  nextAction: string | null;
  blocker: string | null;
  /** When the checkpoint was last written (ISO). */
  updated: string | null;
  /** The checkpoint's last done line, else its head. */
  lastAction: string | null;
  /** HH:MM (UTC) of `updated`. */
  lastActionTime: string | null;
  doing: ZaicodeSaipenTicket | null;
  nextTicket: ZaicodeSaipenTicket | null;
  /** `humanBlocked`: how many of the `blocked` tasks wait for a person. */
  counts: { doing: number; todo: number; done: number; blocked: number; humanBlocked?: number };
  /** SAIPEN's answer reduced to the fields every surface shares. null = the read failed. */
  projection: ZaicodeSaipenProjection | null;
  /** The whole `saipen json` answer; null when the read failed. */
  v1: SaipenV1Snapshot | null;
  /** The store exists but SAIPEN could not be asked or did not answer. */
  readError?: string;
}

function ticketOf(task: SaipenV1Task | null | undefined): ZaicodeSaipenTicket | null {
  return task ? { id: task.id, title: task.title } : null;
}

/** `saipen json` -> the snapshot every ZAICODE surface reads. */
export function zaicodeSaipenSnapshotFromV1(v1: SaipenV1Snapshot, readAt: number): ZaicodeSaipenSnapshot {
  const projection = zaicodeSaipenProjectionFromV1(v1, readAt);
  const counts = { doing: 0, todo: 0, done: 0, blocked: 0, humanBlocked: 0 };
  for (const task of v1.tasks) {
    if (task.status === "active") counts.doing += 1;
    else if (task.status === "todo") counts.todo += 1;
    else if (task.status === "done") counts.done += 1;
    else if (task.status === "blocked") {
      counts.blocked += 1;
      if (isZaicodeHumanBlocker(task.blocked)) counts.humanBlocked += 1;
    }
  }
  const checkpoint = v1.checkpoint && (!v1.goal || v1.checkpoint.goal === v1.goal.id) ? v1.checkpoint : null;
  const updated = checkpoint?.updated || null;
  const doing = v1.tasks.find((task) => task.status === "active") ?? null;
  const next = saipenV1NextTask(v1) ?? v1.tasks.find((task) => task.status === "blocked") ?? null;
  return {
    phase: projection.phase,
    task: projection.task,
    nextAction: projection.nextAction,
    blocker: projection.blocker,
    updated,
    lastAction: checkpoint?.done.at(-1)?.trim() || checkpoint?.head.trim() || null,
    lastActionTime: /T(\d\d:\d\d)/.exec(updated ?? "")?.[1] ?? null,
    doing: ticketOf(doing),
    nextTicket: ticketOf(next),
    counts,
    projection,
    v1,
  };
}

/** The store is there, but SAIPEN did not answer: say so instead of "no memory". */
export function zaicodeSaipenUnreadable(reason: string): ZaicodeSaipenSnapshot {
  return {
    phase: null,
    task: null,
    nextAction: null,
    blocker: null,
    updated: null,
    lastAction: null,
    lastActionTime: null,
    doing: null,
    nextTicket: null,
    counts: { doing: 0, todo: 0, done: 0, blocked: 0, humanBlocked: 0 },
    projection: null,
    v1: null,
    readError: reason.trim() || "unknown error",
  };
}

/**
 * Task shares for the project title strip, filled from the right edge:
 * BLOCKED (red), then WAITING FOR A PERSON (orange), then TODO incl. active
 * (yellow), then DONE (green). Each part is a 0..1 share of all tasks so the
 * four segments always sum to 1.
 */
export function saipenBoardShares(snapshot: ZaicodeSaipenSnapshot | null): {
  blocked: number;
  human: number;
  todo: number;
  done: number;
  total: number;
} | null {
  if (!snapshot) return null;
  const { doing, todo, done, blocked } = snapshot.counts;
  const total = doing + todo + done + blocked;
  if (total === 0) return null;
  const human = Math.min(blocked, Math.max(0, snapshot.counts.humanBlocked ?? 0));
  return { blocked: (blocked - human) / total, human: human / total, todo: (todo + doing) / total, done: done / total, total };
}
