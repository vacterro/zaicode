/**
 * T-825: an automatic goal continuation that changes nothing must end.
 *
 * Measured 2026-12-13 on a live session: the board was clear, the only remainder was
 * the operator looking at the game, and the goal still ran 293 continuations in three
 * hours -- 198 of the last 200 ran the same single command. The verdict that caused it
 * is corrected in `completion-quality.ts`; this is the guard for every other way to
 * reach the same loop. It parks the goal, it never completes one.
 *
 * What counts:
 * - PROOF of progress: a file edit this goal has not made yet, or a SAIPEN goal, task
 *   or blocker in a state it has not been in yet. It clears everything.
 * - A NEW ANSWER: a tool result not seen before. Another command with the same answer is
 *   not one, and neither is the same answer with another clock time, duration or hash.
 * REPEAT continuations without a new answer, or UNCHANGED ones without proof, ask for the
 * source identity. Reading it costs seconds, so it is read when a count begins and when a
 * limit is reached, not in between. A source that moved meanwhile (a shell edit, another
 * agent, the operator) is progress as well -- but repeated commands that only leave
 * generated files behind are not, so without any new answer it counts MOVED times.
 *
 * Nothing here limits a goal that works, however long: every proof starts it over.
 */
import { createHash } from "node:crypto";
import { modelMessageContentToText } from "@zcode/contracts";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { GoalCompletionDisposition } from "../deps.js";
import type { GoalCompletionVerificationOutput, SessionGoal } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveSaipenProgressStamp, SAIPEN_PROGRESS_UNKNOWN } from "./goal-stall-saipen.js";
import { resolveRuntimeSourceFingerprint } from "./independent-challenger.js";
import { SOURCE_EDIT_TOOL_NAMES } from "./quality-evidence-producer.js";

export const GOAL_STALL_REPEAT_LIMIT = 5;
export const GOAL_STALL_UNCHANGED_LIMIT = 15;
/** The same without a source identity: "nothing changed" is then assumed, not proven. */
export const GOAL_STALL_UNPROVEN_LIMIT = 30;
export const GOAL_STALL_MOVED_LIMIT = 3;
/** Hashes of 24 bytes; a goal that outgrows this repeats an answer thousands of steps old. */
const SEEN_MAX = 4096;

interface GoalStallState {
  targetId: string;
  /** How far the conversation has been read. */
  last?: RuntimeMessageEntry;
  /** Edits, answers and SAIPEN states this goal has had. */
  seen: Set<string>;
  /** The source when the count began; null while no count runs. */
  baseline: { fingerprint?: string } | null;
  repeats: number;
  unchanged: number;
  moved: number;
}

const states = new WeakMap<object, GoalStallState>();

/** Adds it, forgetting the oldest one when full; true when it was not there. */
function remember(state: GoalStallState, kind: string, text: string): boolean {
  const key = createHash("sha256").update(`${kind}:${text}`).digest("base64").slice(0, 24);
  const fresh = !state.seen.delete(key);
  state.seen.add(key);
  if (state.seen.size > SEEN_MAX) state.seen.delete(state.seen.values().next().value!);
  return fresh;
}

/** The same without what differs each time anyway: times, durations, hashes, long numbers. */
export function steadyText(text: string): string {
  return text
    .replace(/\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d)?(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)?/g, "#")
    .replace(/\b\d\d?:\d\d(?::\d\d)?(?:[.,]\d+)?\b/g, "#")
    .replace(/\b(?=[0-9a-f-]*\d)[0-9a-f-]{7,}\b/gi, "#")
    .replace(/\d+[.,]\d+|\d{4,}|\d+(?=\s?(?:ms|s|sec|seconds?|min|minutes?)\b)/g, "#")
    .replace(/\s+/g, " ");
}

interface Step {
  worked: boolean;
  answered: boolean;
  edited: boolean;
}

/** What the conversation added since the last look, one step per message that asked for work. */
function readSteps(runtime: AgentRuntimeInternal, state: GoalStallState): Step[] {
  const entries = runtime.messageHistory?.borrowReadOnlyRuntimeEntries() ?? [];
  const steps: Step[] = [{ worked: false, answered: false, edited: false }];
  const failed = new Set<string>();
  // Not found after a compaction: then all of it is read again, and nothing in it is new.
  const from = state.last ? entries.lastIndexOf(state.last) + 1 : 0;
  const fresh = entries.slice(from);
  for (const entry of fresh)
    if ("message" in entry && entry.message.isError && entry.message.toolCallId)
      failed.add(entry.message.toolCallId);
  for (const entry of fresh) {
    if (!("message" in entry)) continue;
    const { message } = entry;
    const step = steps[steps.length - 1]!;
    if (message.role === "user" && step.worked) {
      steps.push({ worked: false, answered: false, edited: false });
    } else if (message.role === "tool") {
      const text = steadyText(modelMessageContentToText(message.content));
      if (remember(state, "answer", text)) step.answered = true;
    } else if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        step.worked = true;
        if (!SOURCE_EDIT_TOOL_NAMES.has(call.name) || failed.has(call.id)) continue;
        if (remember(state, "edit", steadyText(JSON.stringify(call.input ?? null))))
          step.edited = true;
      }
    }
  }
  state.last = entries.at(-1);
  return steps;
}

function startState(runtime: AgentRuntimeInternal, targetId: string): GoalStallState {
  const state: GoalStallState = {
    targetId,
    seen: new Set(),
    baseline: null,
    repeats: 0,
    unchanged: 0,
    moved: 0,
  };
  states.set(runtime, state);
  return state;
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
  const readSource = () =>
    resolveRuntimeSourceFingerprint(runtime, workspaceRoot).catch(() => undefined);
  const known = states.get(runtime);
  const state = known?.targetId === target.targetID ? known : startState(runtime, target.targetID);

  const steps = readSteps(runtime, state);
  // A restarted runtime reads the stored conversation, so a count that had begun goes on.
  // One continuation is always left: the source it began with is not known any more.
  if (state !== known)
    for (const step of steps.slice(0, -1))
      if (step.worked)
        state.repeats = step.answered
          ? 0
          : Math.min(state.repeats + 1, GOAL_STALL_REPEAT_LIMIT - 1);

  const edited = steps.some((step) => step.edited);
  const stamp = await resolveSaipenProgressStamp(runtime, workspaceRoot);
  // A board that did not answer is no news: neither a step forward nor proof of standing still.
  const transition = stamp !== SAIPEN_PROGRESS_UNKNOWN && remember(state, "saipen", stamp);
  if (state === known && (edited || transition)) {
    state.baseline = null;
    state.repeats = 0;
    state.unchanged = 0;
    state.moved = 0;
    return verification;
  }
  if (!state.baseline) {
    state.baseline = { fingerprint: await readSource() };
    return verification;
  }

  const answered = steps.some((step) => step.answered);
  if (answered) state.moved = 0;
  state.repeats = answered ? 0 : state.repeats + 1;
  state.unchanged += 1;
  const repeated = state.repeats >= GOAL_STALL_REPEAT_LIMIT;
  const { fingerprint } = state.baseline;
  const limit = fingerprint ? GOAL_STALL_UNCHANGED_LIMIT : GOAL_STALL_UNPROVEN_LIMIT;
  if (!repeated && state.unchanged < limit) return verification;

  const now = await readSource();
  if (now && fingerprint && now !== fingerprint && state.moved < GOAL_STALL_MOVED_LIMIT) {
    state.baseline = { fingerprint: now };
    state.repeats = 0;
    state.unchanged = 0;
    state.moved += 1;
    return verification;
  }
  const what = repeated
    ? `${state.repeats} continuations in a row brought no new answer`
    : `${state.unchanged} continuations in a row changed nothing`;
  // A resumed goal starts with the full allowance, but not with a forgotten past.
  state.baseline = null;
  state.repeats = 0;
  state.unchanged = 0;
  state.moved = 0;
  const { nextAction: _unused, ...rest } = verification;
  return {
    ...rest,
    passed: false,
    disposition: GoalCompletionDisposition.BlockedHuman,
    reason: `${verification.reason} [automatic continuation stopped: ${what} in the source or in SAIPEN. The goal stays open; resume it when the missing condition is met.]`,
  };
}
