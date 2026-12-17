/**
 * T-825: a goal the runtime parked goes on by itself once SAIPEN shows that something
 * changed: another agent closed the ticket it waited for, the operator lifted a blocker.
 * Before this only a person could take it up again, so a night ended at the first park.
 *
 * - Only a park of the runtime is watched. A goal the operator paused is the operator's.
 * - What the session does itself is no news: its own turns only move the mark.
 * - A change counts when it is the same on two looks, so a half-written state does not.
 * - Each automatic start doubles the wait for the next one. A goal that parks again at
 *   once costs a few continuations per hour, not a loop.
 * - Only a SAIPEN 0.x project has a state a machine can read for this (`saipen json`).
 *   Any other goal waits for the operator, as before, and so does one that was parked
 *   before a restart.
 * - The state is read when the goal parks; until that read answers, nothing is compared.
 *
 * One timer for all of them, and none while nothing is parked.
 */

export const PARKED_GOAL_LOOK_MS = 60_000;
export const PARKED_GOAL_FIRST_WAIT_MS = 5 * 60_000;
export const PARKED_GOAL_LONGEST_WAIT_MS = 60 * 60_000;
/** The stamp of a folder without a readable SAIPEN state. */
const NO_BOARD = "-";
const GOALS_MAX = 128;

export interface ParkedGoalTarget {
  targetID: string;
  status: string;
  pauseOrigin?: string | null;
}

export interface ParkedGoalWatchDeps {
  /** The folder of the SAIPEN project this session works in, undefined without SAIPEN. */
  folderOf(sessionId: string): string | undefined;
  /** The state of its SAIPEN store, "-" where none can be read. */
  readStamp(folder: string): string | Promise<string>;
  isBusy(sessionId: string): boolean;
  /** Takes the goal up again through the ordinary command; false when it was refused. */
  resume(sessionId: string, targetId: string): Promise<boolean>;
  log?(message: string, detail: Record<string, unknown>): void;
  now?(): number;
}

interface ParkedGoal {
  targetId: string;
  /** Kept here: a parked session may be unloaded meanwhile. */
  folder: string;
  parked: boolean;
  /** Undefined while the read taken at the park has not answered. */
  stamp?: string;
  /** That read, so a look waits for it instead of comparing against nothing. */
  settling?: Promise<void>;
  /** A stamp seen once; the next look decides. */
  candidate?: string;
  starts: number;
  notBefore: number;
  starting?: boolean;
}

export interface ParkedGoalWatch {
  noteTarget(sessionId: string, target: ParkedGoalTarget | null): void;
  look(): Promise<void>;
  stop(): void;
}

export function createParkedGoalWatch(deps: ParkedGoalWatchDeps): ParkedGoalWatch {
  const goals = new Map<string, ParkedGoal>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  const now = () => deps.now?.() ?? Date.now();

  const keepTime = (): void => {
    const wanted = !stopped && [...goals.values()].some((goal) => goal.parked);
    if (wanted && !timer) {
      timer = setInterval(() => void look(), PARKED_GOAL_LOOK_MS);
      timer.unref?.();
    } else if (!wanted && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  /** The mark at the park. A folder SAIPEN cannot read is not watched. */
  const settle = async (sessionId: string, goal: ParkedGoal, folder: string): Promise<void> => {
    let stamp = NO_BOARD;
    try {
      stamp = await deps.readStamp(folder);
    } catch {
      stamp = NO_BOARD;
    }
    if (goals.get(sessionId) !== goal || goal.folder !== folder || goal.stamp !== undefined) return;
    if (stamp === NO_BOARD) {
      goals.delete(sessionId);
      keepTime();
      return;
    }
    goal.stamp = stamp;
  };

  const noteTarget = (sessionId: string, target: ParkedGoalTarget | null): void => {
    if (stopped) return;
    const known = goals.get(sessionId);
    if (target?.status === "paused" && target.pauseOrigin === "system") {
      const folder = deps.folderOf(sessionId);
      if (!folder) {
        goals.delete(sessionId);
      } else {
        const goal: ParkedGoal =
          known?.targetId === target.targetID
            ? known
            : { targetId: target.targetID, folder, parked: true, starts: 0, notBefore: 0 };
        Object.assign(goal, { folder, parked: true, stamp: undefined, candidate: undefined });
        goals.delete(sessionId);
        if (goals.size >= GOALS_MAX) goals.delete(goals.keys().next().value!);
        goals.set(sessionId, goal);
        goal.settling = settle(sessionId, goal, folder);
      }
    } else if (known && target?.status === "active" && target.targetID === known.targetId) {
      // Started again, by this watch or by the operator. The operator's start begins anew.
      if (known.starting) known.parked = false;
      else goals.delete(sessionId);
    } else {
      goals.delete(sessionId);
    }
    keepTime();
  };

  const lookAt = async (sessionId: string, goal: ParkedGoal): Promise<void> => {
    if (goal.settling) await goal.settling;
    if (goals.get(sessionId) !== goal || !goal.parked || goal.stamp === undefined) return;
    const stamp = await deps.readStamp(goal.folder);
    // Not readable right now: no news, and no reason to forget the mark.
    if (stamp === NO_BOARD) return;
    // Forgotten, parked again or started while SAIPEN answered: this look is stale.
    if (goals.get(sessionId) !== goal || !goal.parked || goal.starting || goal.stamp === undefined) return;
    if (deps.isBusy(sessionId)) {
      goal.stamp = stamp;
      goal.candidate = undefined;
      return;
    }
    if (stamp === goal.stamp) {
      goal.candidate = undefined;
      return;
    }
    if (stamp !== goal.candidate) {
      goal.candidate = stamp;
      return;
    }
    if (now() < goal.notBefore) return;
    goal.starts += 1;
    goal.notBefore =
      now() +
      Math.min(PARKED_GOAL_LONGEST_WAIT_MS, PARKED_GOAL_FIRST_WAIT_MS * 2 ** (goal.starts - 1));
    const before = goal.stamp;
    goal.stamp = stamp;
    goal.candidate = undefined;
    goal.starting = true;
    let started = false;
    try {
      started = await deps.resume(sessionId, goal.targetId);
    } finally {
      goal.starting = false;
      // It did not start, so the change is still unanswered: the next try is after the wait.
      if (!started) goal.stamp = before;
      deps.log?.("SAIPEN changed: a parked goal is taken up again", {
        sessionId,
        started,
        starts: goal.starts,
        targetId: goal.targetId,
      });
    }
  };

  const look = async (): Promise<void> => {
    for (const [sessionId, goal] of [...goals]) {
      if (stopped || !goal.parked || goal.starting || goals.get(sessionId) !== goal) continue;
      try {
        await lookAt(sessionId, goal);
      } catch (error) {
        deps.log?.("a parked goal could not be taken up again", {
          error: error instanceof Error ? error.message : String(error),
          sessionId,
        });
      }
    }
  };

  return {
    noteTarget,
    look,
    stop: () => {
      stopped = true;
      goals.clear();
      keepTime();
    },
  };
}
