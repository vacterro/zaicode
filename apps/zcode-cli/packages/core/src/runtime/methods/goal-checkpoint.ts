import { createHash } from "node:crypto";
import { GoalCompletionDisposition } from "../deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveSaipenProgressStamp, SAIPEN_PROGRESS_UNKNOWN } from "./goal-stall-saipen.js";
import { resolveRuntimeSourceFingerprint } from "./independent-challenger.js";

/**
 * T35: every this many automatic continuations a goal passes a safety checkpoint.
 *
 * It used to be a ceiling that parked the goal, and because the count never starts
 * over, a resumed goal parked again after its next step: a lifetime limit. A count
 * proves nothing about progress, so it ends nothing now. The stall guard
 * (goal-stall.ts) catches a goal that stands still step by step; the checkpoint adds
 * the long view it cannot have: a goal whose source AND SAIPEN state are exactly what
 * they were a whole interval ago went in circles, and only that parks it. Parked is
 * open and resumable, with a full interval ahead.
 */
export const GOAL_CHECKPOINT_INTERVAL = 10_000;

/**
 * The mark exactly as this file appends it: last in the verdict's reason, followed at
 * most by the stall guard's own stop (goal-stall.ts). A mark quoted anywhere else in the
 * verifier's words, or ending in anything the runtime never writes, is no checkpoint.
 */
const CHECKPOINT =
  /\[safety checkpoint (\d+), state ([0-9a-f]{16}|unknown): (?:where the goal started\.|the goal continues\.|automatic continuation stopped, the source and SAIPEN are exactly as they were \d+ continuations ago\. The goal stays open; resume it to continue\.)\](?: \[automatic continuation stopped: [^\]]*\])?$/;

/**
 * The goal's state as one token, and "unknown" -- never equal to anything -- where the
 * source cannot be identified or a SAIPEN store governs the folder but did not answer.
 * A folder without a store is judged by its source alone.
 */
async function goalStateToken(runtime: AgentRuntimeInternal): Promise<string> {
  const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || "";
  const source = await resolveRuntimeSourceFingerprint(runtime, workspaceRoot).catch(() => undefined);
  if (!source) return "unknown";
  const stamp = await resolveSaipenProgressStamp(runtime, workspaceRoot);
  if (stamp === SAIPEN_PROGRESS_UNKNOWN) return "unknown";
  return createHash("sha256").update(`${source}\n${stamp}`).digest("hex").slice(0, 16);
}

/**
 * The verdict unchanged between checkpoints. At one, the verdict carries the checkpoint
 * in its reason -- the goal's own durable timeline keeps it, so a restart loses neither
 * the count nor the comparison -- and either goes on as it was or is blocked.
 */
export async function passGoalCheckpoint(
  runtime: AgentRuntimeInternal,
  target: SessionGoal,
  verification: GoalCompletionVerificationOutput,
): Promise<GoalCompletionVerificationOutput> {
  let iteration = 0;
  let last: { iteration: number; state: string } | null = null;
  // The last checkpoint whose state was read: an unknown one in between keeps the count
  // going but compares with nothing, so it cannot buy a goal in circles another interval.
  let known: { iteration: number; state: string } | null = null;
  try {
    const projection = await runtime.rebuildProjection();
    const timeline = projection.targetCompletionVerificationTimeline.filter(
      (item) => item.targetId === target.targetID,
    );
    for (const [index, item] of timeline.entries()) {
      const at = item.goalIteration ?? index + 1;
      iteration = Math.max(iteration, at);
      // The runtime appends its mark after the verifier's words: a mark quoted in them, or
      // one naming a later continuation than this verdict's own, is no checkpoint.
      const found = (item.verification?.reason ?? "").match(CHECKPOINT);
      if (!found || Number(found[1]) > at) continue;
      const mark = { iteration: Number(found[1]), state: found[2]! };
      if (!last || mark.iteration > last.iteration) last = mark;
      if (mark.state !== "unknown" && (!known || mark.iteration > known.iteration)) known = mark;
    }
  } catch {
    return verification;
  }
  if (!last) {
    // The goal's first check records where it started, so the first checkpoint compares
    // with the start instead of only taking its own baseline. A goal that began before
    // this record existed keeps the old rule: its first checkpoint is its baseline.
    if (iteration <= 1) {
      const state = await goalStateToken(runtime);
      return { ...verification, reason: `${verification.reason} [safety checkpoint ${iteration}, state ${state}: where the goal started.]` };
    }
    last = { iteration: 0, state: "unknown" };
  }
  if (iteration - last.iteration < GOAL_CHECKPOINT_INTERVAL) return verification;

  const state = await goalStateToken(runtime);
  const mark = `[safety checkpoint ${iteration}, state ${state}`;
  const circled = state !== "unknown" && state === known?.state;
  runtime.logger?.[circled ? "warn" : "info"]("Goal passed a continuation checkpoint", {
    event: "target.continuation.checkpoint",
    module: "core.runtime",
    sessionId: runtime.sessionId,
    targetId: target.targetID,
    iteration,
    previousCheckpoint: last.iteration,
    progressed: !circled,
    stateKnown: state !== "unknown" && known !== null,
  });
  if (!circled) return { ...verification, reason: `${verification.reason} ${mark}: the goal continues.]` };
  const { nextAction: _unused, ...rest } = verification;
  return {
    ...rest,
    passed: false,
    disposition: GoalCompletionDisposition.BlockedHuman,
    reason:
      `${verification.reason} ${mark}: automatic continuation stopped, the source and SAIPEN are exactly as they were ` +
      `${iteration - known!.iteration} continuations ago. The goal stays open; resume it to continue.]`,
  };
}
