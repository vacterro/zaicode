/**
 * Director stop conditions (T-596 / SRC-439 R006, partial: pure decision logic).
 *
 * Deterministic host-side guards. The model cannot override these: they are
 * evaluated on machine facts (source identity, repeated findings, budget,
 * hard-wait) and produce an authoritative stop reason.
 */

export interface DirectorStopInput {
  /** Two distinct clean passes must be against the SAME source identity. */
  cleanPasses: { sourceIdentity: string }[];
  /** Stable finding ids from consecutive audits. */
  lastFindingIds: string[];
  currentFindingIds: string[];
  iteration: number;
  maxIterations: number | null;
  /** SAIPEN hard-wait / explicit operator Stop. */
  hardWait: boolean;
  operatorStopped: boolean;
}

export type DirectorStopReason =
  | "CLEAN_VERIFIED"
  | "NO_PROGRESS"
  | "ITERATION_LIMIT"
  | "HARD_WAIT"
  | "OPERATOR_STOPPED"
  | "NONE";

export function evaluateDirectorStop(input: DirectorStopInput): DirectorStopReason {
  if (input.operatorStopped) return "OPERATOR_STOPPED";
  if (input.hardWait) return "HARD_WAIT";

  if (input.cleanPasses.length >= 2) {
    const [first, second] = input.cleanPasses;
    if (first && second && first.sourceIdentity === second.sourceIdentity) {
      return "CLEAN_VERIFIED";
    }
  }

  const last = new Set(input.lastFindingIds);
  const current = input.currentFindingIds;
  if (
    current.length > 0 &&
    current.length === input.lastFindingIds.length &&
    current.every((id) => last.has(id))
  ) {
    return "NO_PROGRESS";
  }

  if (input.maxIterations !== null && input.iteration >= input.maxIterations) {
    return "ITERATION_LIMIT";
  }

  return "NONE";
}
