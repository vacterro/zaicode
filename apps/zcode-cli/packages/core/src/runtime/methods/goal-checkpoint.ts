import { createHash } from "node:crypto";
import { GoalCompletionDisposition } from "../deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { saipenProgressStamp } from "./goal-stall-saipen.js";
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

const CHECKPOINT = /\[safety checkpoint (\d+), state ([0-9a-f]{16}|unknown)\b/;

/** The goal's state as one token; "unknown" where the source cannot be identified, and never equal then. */
async function goalStateToken(runtime: AgentRuntimeInternal): Promise<string> {
  const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || "";
  const source = await resolveRuntimeSourceFingerprint(runtime, workspaceRoot).catch(() => undefined);
  if (!source) return "unknown";
  const stamp = runtime.config?.resolveSaipenProgressStamp
    ? await runtime.config.resolveSaipenProgressStamp(workspaceRoot)
    : await saipenProgressStamp(workspaceRoot);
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
  let last = { iteration: 0, state: "unknown" };
  try {
    const projection = await runtime.rebuildProjection();
    const timeline = projection.targetCompletionVerificationTimeline.filter(
      (item) => item.targetId === target.targetID,
    );
    timeline.forEach((item, index) => {
      iteration = Math.max(iteration, item.goalIteration ?? index + 1);
      const found = CHECKPOINT.exec(item.verification?.reason ?? "");
      if (found && Number(found[1]) > last.iteration) last = { iteration: Number(found[1]), state: found[2]! };
    });
  } catch {
    return verification;
  }
  if (iteration - last.iteration < GOAL_CHECKPOINT_INTERVAL) return verification;

  const state = await goalStateToken(runtime);
  const mark = `[safety checkpoint ${iteration}, state ${state}`;
  const circled = state !== "unknown" && state === last.state;
  runtime.logger?.[circled ? "warn" : "info"]("Goal passed a continuation checkpoint", {
    event: "target.continuation.checkpoint",
    module: "core.runtime",
    sessionId: runtime.sessionId,
    targetId: target.targetID,
    iteration,
    previousCheckpoint: last.iteration,
    progressed: !circled,
  });
  if (!circled) return { ...verification, reason: `${verification.reason} ${mark}: the goal continues.]` };
  const { nextAction: _unused, ...rest } = verification;
  return {
    ...rest,
    passed: false,
    disposition: GoalCompletionDisposition.BlockedHuman,
    reason:
      `${verification.reason} ${mark}: automatic continuation stopped, the source and SAIPEN are exactly as they were ` +
      `${iteration - last.iteration} continuations ago. The goal stays open; resume it to continue.]`,
  };
}
