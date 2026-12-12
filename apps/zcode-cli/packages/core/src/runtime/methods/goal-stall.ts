/**
 * T-825: an automatic goal continuation that changes nothing must end.
 *
 * Measured 2026-12-13 on a live session: the board was clear, the only remainder was
 * the operator looking at the game, and the goal still ran 293 continuations in three
 * hours -- 198 of the last 200 ran the same single command, each with about 1.5 million
 * input tokens and one `saipen status`. The verdict that caused it is corrected in
 * `completion-quality.ts`; this is the guard for every other way to reach the same loop.
 *
 * Progress is anything that can change the next verdict: different source, different
 * SAIPEN memory, or a command this goal has not run yet. Two limits:
 * - REPEAT: the continuation only repeated commands it had already run.
 * - UNCHANGED: commands differed, but the workspace provably stayed the same.
 *
 * State lives with the runtime. A restart forgets it, which costs at most one more run
 * up to the limit; it can never park a goal that has just been resumed.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { GoalCompletionDisposition } from "../deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveRuntimeSourceFingerprint } from "./independent-challenger.js";

export const GOAL_STALL_REPEAT_LIMIT = 5;
export const GOAL_STALL_UNCHANGED_LIMIT = 15;

interface GoalStallState {
  targetId: string;
  stamp: string;
  callIds: Set<string>;
  commands: Set<string>;
  repeats: number;
  unchanged: number;
}

const states = new WeakMap<object, GoalStallState>();

/** Forget the goal's history, so a resumed goal starts with the full allowance. */
export function resetGoalStall(runtime: AgentRuntimeInternal): void {
  states.delete(runtime);
}

function saipenStamp(workspaceRoot: string): string {
  return ["STATE.md", "BOARD.md", "LOG.md"]
    .map((name) => {
      try {
        const stat = statSync(join(workspaceRoot, ".saipen", name));
        return `${stat.size}:${stat.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

/** Record commands not seen before; true when there was at least one. */
function recordNewCommands(runtime: AgentRuntimeInternal, state: GoalStallState): boolean {
  let fresh = false;
  for (const entry of runtime.messageHistory?.borrowReadOnlyRuntimeEntries() ?? []) {
    if (!("message" in entry) || entry.message.role !== "assistant") continue;
    for (const call of entry.message.toolCalls ?? []) {
      if (state.callIds.has(call.id)) continue;
      state.callIds.add(call.id);
      const command = createHash("sha256")
        .update(`${call.name}:${JSON.stringify(call.input ?? null)}`)
        .digest("base64");
      if (state.commands.has(command)) continue;
      state.commands.add(command);
      fresh = true;
    }
  }
  return fresh;
}

/**
 * Count one more automatic continuation of `target`. Returns the verdict unchanged
 * while the goal moves, and a blocked one without a next action once it does not.
 */
export async function stopStalledGoal(
  runtime: AgentRuntimeInternal,
  target: SessionGoal,
  verification: GoalCompletionVerificationOutput,
): Promise<GoalCompletionVerificationOutput> {
  const workspaceRoot = runtime.workspaceRoot || runtime.workingDirectory || "";
  const fingerprint = await resolveRuntimeSourceFingerprint(runtime, workspaceRoot).catch(
    () => undefined,
  );
  const stamp = `${fingerprint ?? "unknown"}|${saipenStamp(workspaceRoot)}`;
  const previous = states.get(runtime);
  const state: GoalStallState =
    previous?.targetId === target.targetID
      ? previous
      : {
          targetId: target.targetID,
          stamp: "",
          callIds: new Set(),
          commands: new Set(),
          repeats: 0,
          unchanged: 0,
        };
  states.set(runtime, state);
  const newCommand = recordNewCommands(runtime, state);
  if (stamp !== state.stamp) {
    state.stamp = stamp;
    state.repeats = 0;
    state.unchanged = 0;
    return verification;
  }
  state.repeats = newCommand ? 0 : state.repeats + 1;
  // Without a source identity "nothing changed" is not proven, so only exact repeats count.
  state.unchanged = fingerprint ? state.unchanged + 1 : 0;
  const repeated = state.repeats >= GOAL_STALL_REPEAT_LIMIT;
  if (!repeated && state.unchanged < GOAL_STALL_UNCHANGED_LIMIT) return verification;
  const what = repeated
    ? `${state.repeats} continuations in a row only repeated commands that had already run`
    : `${state.unchanged} continuations in a row left the workspace unchanged`;
  resetGoalStall(runtime);
  const { nextAction: _unused, ...rest } = verification;
  return {
    ...rest,
    passed: false,
    disposition: GoalCompletionDisposition.BlockedHuman,
    reason: `${verification.reason} [automatic continuation stopped: ${what}, and nothing in the source or in .saipen changed. The goal stays open; resume it when the missing condition is met.]`,
  };
}
