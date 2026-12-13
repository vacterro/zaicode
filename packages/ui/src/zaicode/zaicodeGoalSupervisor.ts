/**
 * T-222 (SRC-153 R002/R003): Auto Goal as a completion SUPERVISOR.
 *
 * Old T-204 contract: Auto Goal invisibly appended the goal suffix to a prompt.
 * That is a one-shot text transform -- it says nothing about whether the goal
 * ever finished, and a retry, a compaction, a provider switch or a restart could
 * append it again, or stop appending it while the goal was still open.
 *
 * New contract: Auto Goal ON means "for user work submitted under this project,
 * keep the associated goal intent progressing until SAIPEN says the goal is
 * complete, blocked on a real operator/external dependency, explicitly
 * stopped, or otherwise terminal."
 *
 * This module is the authoritative intent/supervision state. It does NOT
 * schedule anything: SAIPEN owns execution, and the existing continuation paths
 * (zaicodeContinue, zaicodeAutostart) remain the only senders. What is owned
 * here is one logical intent per project prompt, which intents are still worth
 * continuing, a truthful compact state for the composer, and the send/no-send
 * rules an external owner asks before it re-sends.
 *
 * Non-goal, stated so it cannot drift: no second scheduler.
 */

/** Terminal and non-terminal supervision outcomes, in the operator words. */
export type ZaicodeGoalOutcome = "active" | "recovering" | "waiting" | "blocked" | "complete" | "stopped";

export interface ZaicodeGoalIntent {
  /** Stable identity: one prompt under one project yields one intent. */
  intentId: string;
  projectKey: string;
  sessionId: string | null;
  /** SAIPEN objective text. */
  objective: string;
  /** Monotonic creation order; serialisation uses it, never wall clock. */
  seq: number;
  outcome: ZaicodeGoalOutcome;
  /** How many automatic continuations this intent has already spent. */
  continuations: number;
  /** Epoch ms when this goal campaign began (survives restart via durable ledger). */
  startedAtMs?: number;
  /** Set once the operator stopped it: no owner may resurrect this intent. */
  stopped: boolean;
  /**
   * T-234: one continuation send is in flight. The claim that sets it is
   * synchronous, so two observers, a re-render or a wake-up can never both send.
   */
  pending?: boolean;
  /** Epoch ms of the last claimed continuation (evidence for "did the turn end since?"). */
  lastContinuationAt?: number;
  /** Consecutive failed continuation sends; an intent that cannot send is not hammered. */
  failures?: number;
}

/** What an external observation reports back about an intent. */
export interface ZaicodeGoalObservation {
  /** The host/SAIPEN still reports the goal as active (not merely "session is running"). */
  goalActive?: boolean;
  /** A recoverable continuation condition exists (retry armed, router fallback, restart residue). */
  recoverable?: boolean;
  /** A real blocker requiring operator input or an external dependency. */
  operatorBlocked?: boolean;
  /** The session is running right now. */
  running?: boolean;
  /** The session waits for an operator answer (its own waiting flag). */
  waiting?: boolean;
}

/** One intent may spend at most this many automatic continuations. */
export const ZAICODE_GOAL_MAX_CONTINUATIONS = 20;
/** Bounded intent table: one short entry per live project goal. */
const MAX_INTENTS = 200;

const intents = new Map<string, ZaicodeGoalIntent>();
let seq = 0;

/**
 * T-282: the durable goal records moved to zaicodeGoalLedgers (budget + handback),
 * and this file re-exports them so their callers keep one import site.
 */
export {
  clearZaicodeGoalHandback,
  noteZaicodeGoalHandback,
  spentZaicodeGoalContinuations,
  zaicodeGoalHandback,
  zaicodeGoalHandbackKind,
  zaicodeGoalHandbackStands,
} from "./zaicodeGoalLedgers.js";
import { subscribeSessionRetirement } from "./zaicodeCleanupFence.js";

/** Deterministic id: project + session + objective, so a resubmit cannot fork one. */
export function zaicodeGoalIntentId(projectKey: string, sessionId: string | null, objective: string): string {
  return projectKey.trim() + "::" + (sessionId ?? "-") + "::" + objective.trim();
}

/**
 * Idempotent registration. A retry, a compaction, a provider switch, an app
 * restart or a worker replacement that re-presents the same logical prompt
 * returns the SAME intent (created: false) instead of forking a second goal.
 * A different objective under the same session is genuinely different work and
 * gets its own intent (serial, per existing queue rules).
 */
export function registerZaicodeGoalIntent(input: {
  projectKey: string;
  sessionId?: string | null;
  objective: string;
  /**
   * True when this call is a NEW user submission (composer submit), not a
   * re-presentation (retry, compaction, feed). A new submission after a
   * TERMINAL lifecycle -- explicitly stopped, or already completed -- is the
   * intentional reset-and-resume sequence: the finished lifecycle is replaced
   * by a fresh one under the same deterministic id, so two competing goal
   * owners can never exist and a new user action never inherits the previous
   * goal's terminal outcome or its spent continuation budget. A *live*
   * lifecycle is never replaced: a re-presentation, and a resubmit while the
   * goal is still open, both return the same intent. Re-presentations never
   * resurrect.
   */
  fresh?: boolean;
}): { intent: ZaicodeGoalIntent; created: boolean } {
  const projectKey = input.projectKey.trim();
  const objective = input.objective.trim();
  const sessionId = input.sessionId ?? null;
  if (!projectKey || !objective) {
    return {
      intent: { intentId: "", projectKey, sessionId, objective, seq: 0, outcome: "waiting", continuations: 0, stopped: false },
      created: false,
    };
  }
  const intentId = zaicodeGoalIntentId(projectKey, sessionId, objective);
  const existing = intents.get(intentId);
  // A fresh submission replaces ANY terminal lifecycle, not only a stopped one:
  // after a completed goal the same prompt is genuinely new work, and hiding it
  // behind the finished intent would report the new run as complete and inherit
  // the old run's spent continuation budget.
  if (existing && !(isZaicodeGoalTerminal(existing.outcome) && input.fresh)) {
    return { intent: existing, created: false };
  }
  seq += 1;
  // T-242: the budget is durable, so where a lifecycle STARTS is a decision, not
  // an accident. A genuine new submission (fresh -- the composer path) starts
  // from zero and clears its old ledger entry: "a new user action never inherits
  // ... its spent continuation budget" still holds, now across a reload. Every
  // other creation -- the observation feed re-registering a goal it finds in a
  // brief after a reload, a restored session -- resumes what that goal already
  // spent, so a reload can never hand the same objective a second full budget.
  const { continuations, startedAtMs } = resolveInitialZaicodeGoalBudget(intentId, Boolean(input.fresh));
  // T-282: a new human instruction is a qualifying change -- the old wall is gone.
  if (input.fresh) clearZaicodeGoalHandback(intentId);
  const intent: ZaicodeGoalIntent = { intentId, projectKey, sessionId, objective, seq, outcome: "active", continuations, startedAtMs, stopped: false };
  sawRunning.delete(intentId);
  restoredGoals.delete(intentId);
  intents.set(intentId, intent);
  bumpGoalVersion();
  for (const key of intents.keys()) {
    if (intents.size <= MAX_INTENTS) break;
    intents.delete(key);
  }
  return { intent, created: true };
}

/** The live (non-terminal) intent of a session or project, newest first. */
export function zaicodeGoalLiveIntent(projectKey: string, sessionId?: string | null): ZaicodeGoalIntent | null {
  const key = projectKey.trim();
  const candidates = [...intents.values()]
    .filter((intent) => intent.projectKey === key)
    .filter((intent) => (sessionId ? intent.sessionId === sessionId || intent.sessionId === null : true))
    .filter((intent) => !isZaicodeGoalTerminal(intent.outcome))
    .sort((a, b) => b.seq - a.seq);
  return candidates[0] ?? null;
}

export function zaicodeGoalIntentById(intentId: string): ZaicodeGoalIntent | null {
  return intents.get(intentId) ?? null;
}

export function isZaicodeGoalTerminal(outcome: ZaicodeGoalOutcome): boolean {
  return outcome === "complete" || outcome === "stopped";
}

/**
 * Fold one authoritative observation into the intent outcome. SAIPEN state,
 * never chat text, decides completion: goal reported inactive with no blocker
 * and no pending recovery is terminal.
 */
export function observeZaicodeGoalIntent(intentId: string, observation: ZaicodeGoalObservation): ZaicodeGoalIntent | null {
  const intent = intents.get(intentId);
  if (!intent) return null;
  if (intent.stopped) return intent;
  let outcome: ZaicodeGoalOutcome = intent.outcome;
  if (observation.operatorBlocked) {
    outcome = "blocked";
  } else if (observation.goalActive === true) {
    if (observation.recoverable) outcome = "recovering";
    else if (observation.waiting && !observation.running) outcome = "waiting";
    else if (observation.waiting || observation.running) outcome = "active";
    else outcome = "waiting";
  } else if (observation.goalActive === false && !observation.recoverable) {
    outcome = "complete";
  } else if (observation.recoverable) {
    outcome = "recovering";
  }
  // A fold that changes nothing must not publish a new version: the observation feed
  // runs on every published brief, and an unconditional bump would make every consumer
  // re-run for a state that did not move (an observer that folds on change would then
  // fold forever).
  if (outcome === intent.outcome) return intent;
  const next: ZaicodeGoalIntent = { ...intent, outcome };
  intents.set(intentId, next);
  bumpGoalVersion();
  return next;
}

/**
 * May an owner send a continuation for this intent? Terminal intents, blocked ones
 * and an intent whose previous send has not settled answer no: a blocked state is
 * exposed, not hammered, and a pending send is not sent twice.
 */
export type { ZaicodeGoalContinuationBudgetSpec } from "./zaicodeGoalBudgetGate.js";

export function mayContinueZaicodeGoal(
  intentId: string,
  /** T-650/MODE-2 §13: continuation safety cap or full elapsed-time resource envelope. */
  continuationLimitOrBudget?: number | ZaicodeGoalContinuationBudgetSpec,
): { send: boolean; reason: string; reasonId?: string } {
  const intent = intents.get(intentId);
  if (!intent) return { send: false, reason: "no such goal intent", reasonId: "zaicode.goalReason.noIntent" };
  if (intent.stopped) return { send: false, reason: "the operator stopped this goal", reasonId: "zaicode.goalReason.operatorStopped" };
  if (intent.outcome === "complete") return { send: false, reason: "the goal is complete", reasonId: "zaicode.goalReason.complete" };
  if (intent.outcome === "blocked") return { send: false, reason: "the goal is blocked on a real dependency", reasonId: "zaicode.goalReason.blockedDependency" };
  const budgetCheck = checkZaicodeGoalContinuationBudget({
    intentId,
    continuations: intent.continuations,
    startedAtMs: intent.startedAtMs,
    defaultLimit: ZAICODE_GOAL_MAX_CONTINUATIONS,
    continuationLimitOrBudget,
  });
  if (!budgetCheck.allowed) {
    const reason = budgetCheck.reason ?? "continuation budget exhausted";
    return { send: false, reason, reasonId: ZAICODE_GOAL_REASON_IDS[reason] };
  }
  if (intent.pending) return { send: false, reason: "a continuation is already in flight", reasonId: "zaicode.goalReason.alreadyInFlight" };
  return { send: true, reason: "the goal is still open", reasonId: "zaicode.goalReason.stillOpen" };
}

/** Record that one automatic continuation went out; sets the in-flight mark. */
export function recordZaicodeGoalContinuation(intentId: string, now: number = Date.now()): ZaicodeGoalIntent | null {
  const intent = intents.get(intentId);
  if (!intent) return null;
  // T-242/MODE-2 §13: persist both continuation count and campaign start anchor.
  const spent = intent.continuations + 1;
  const startedAtMs = intent.startedAtMs ?? now;
  writeZaicodeGoalContinuationLedger(intentId, spent);
  const next: ZaicodeGoalIntent = {
    ...intent,
    continuations: spent,
    startedAtMs,
    outcome: "recovering",
    pending: true,
    lastContinuationAt: now,
    failures: 0,
  };
  intents.set(intentId, next);
  bumpGoalVersion();
  return next;
}

/**
 * The atomic claim, and the only way a continuation is spent. The check and the
 * record happen in one synchronous step, so two observers (a re-render, a queue
 * wake-up, a background completion, two owners) cannot both win the same
 * opportunity: the loser's `mayContinueZaicodeGoal` already sees `pending`.
 */
export function claimZaicodeGoalContinuation(
  intentId: string,
  now: number = Date.now(),
  /** T-650/MODE-2 §13: derived allowance or elapsed-time budget envelope. */
  continuationLimitOrBudget?: number | ZaicodeGoalContinuationBudgetSpec,
): { claimed: true; intent: ZaicodeGoalIntent } | { claimed: false; reason: string; reasonId?: string } {
  const gate = mayContinueZaicodeGoal(
    intentId,
    typeof continuationLimitOrBudget === "object" && continuationLimitOrBudget !== null
      ? { nowMs: now, ...continuationLimitOrBudget }
      : continuationLimitOrBudget,
  );
  if (!gate.send) return { claimed: false, reason: gate.reason, ...(gate.reasonId ? { reasonId: gate.reasonId } : {}) };
  const intent = recordZaicodeGoalContinuation(intentId, now);
  if (!intent) return { claimed: false, reason: "no such goal intent", reasonId: "zaicode.goalReason.noIntent" };
  return { claimed: true, intent };
}

/** The send was accepted: the in-flight mark comes off and the intent keeps its budget. */
export function settleZaicodeGoalContinuation(intentId: string): ZaicodeGoalIntent | null {
  const intent = intents.get(intentId);
  if (!intent) return null;
  if (!intent.pending && (intent.failures ?? 0) === 0) return intent;
  const next: ZaicodeGoalIntent = { ...intent, pending: false, failures: 0 };
  intents.set(intentId, next);
  bumpGoalVersion();
  return next;
}

/**
 * The send was rejected. The claim is released so a later turn can try again, but the
 * failure is counted: an owner reads it to back off instead of hammering a host that
 * keeps saying no. A failed send is never retried on a timer -- the next real turn
 * end (or the operator's click) is the next opportunity.
 */
export function failZaicodeGoalContinuation(intentId: string): ZaicodeGoalIntent | null {
  const intent = intents.get(intentId);
  if (!intent) return null;
  const next: ZaicodeGoalIntent = { ...intent, pending: false, failures: (intent.failures ?? 0) + 1 };
  intents.set(intentId, next);
  bumpGoalVersion();
  return next;
}

/**
 * The operator explicit stop has higher priority than Auto Goal. It stops
 * every live intent of the session and marks them so no owner resurrects them.
 */
export function stopZaicodeGoalIntents(projectKey: string, sessionId?: string | null): number {
  let stoppedCount = 0;
  for (const [id, intent] of intents) {
    if (intent.projectKey !== projectKey.trim()) continue;
    if (sessionId && intent.sessionId !== sessionId && intent.sessionId !== null) continue;
    if (isZaicodeGoalTerminal(intent.outcome)) continue;
    intents.set(id, { ...intent, outcome: "stopped", stopped: true });
    // T-282: the operator's stop is a human decision, so it clears the wall too.
    clearZaicodeGoalHandback(id);
    bumpGoalVersion();
    stoppedCount += 1;
  }
  return stoppedCount;
}

/**
 * T-726: a deleted session takes its own goal with it. Only goals bound to that session stop; a goal
 * still waiting for its session id belongs to another prompt.
 */
export function stopZaicodeGoalsOfRetiredSessions(sessionIds: readonly string[]): number {
  let stoppedCount = 0;
  for (const [id, intent] of intents) {
    if (!intent.sessionId || !sessionIds.includes(intent.sessionId)) continue;
    if (isZaicodeGoalTerminal(intent.outcome)) continue;
    intents.set(id, { ...intent, outcome: "stopped", stopped: true });
    clearZaicodeGoalHandback(id);
    bumpGoalVersion();
    stoppedCount += 1;
  }
  return stoppedCount;
}

subscribeSessionRetirement(stopZaicodeGoalsOfRetiredSessions);

/** Auto Goal turned off mid-run: nothing new is registered, live goals are not killed. */
export function detachZaicodeGoalSupervision(projectKey: string): number {
  let detached = 0;
  for (const [id, intent] of intents) {
    if (intent.projectKey !== projectKey.trim()) continue;
    if (isZaicodeGoalTerminal(intent.outcome)) continue;
    intents.set(id, { ...intent, outcome: "waiting" });
    bumpGoalVersion();
    detached += 1;
  }
  return detached;
}

/**
 * The compact truthful readout. One short line, the operator words, never a
 * cockpit: Auto Goal ON/OFF is the switch business; this is the goal.
 */
export const ZAICODE_GOAL_STATE_EN: Record<string, string> = {
  on: "Auto Goal ON",
  off: "Auto Goal OFF",
  stopped: "Goal stopped",
  active: "Goal active",
  recovering: "Goal recovering",
  waiting: "Goal waiting",
  blocked: "Goal blocked",
  complete: "Goal complete",
};

export const ZAICODE_GOAL_STATE_IDS: Record<string, string> = {
  on: "zaicode.goalState.autoGoalOn",
  off: "zaicode.goalState.autoGoalOff",
  stopped: "zaicode.goalState.goalStopped",
  active: "zaicode.goalState.goalActive",
  recovering: "zaicode.goalState.goalRecovering",
  waiting: "zaicode.goalState.goalWaiting",
  blocked: "zaicode.goalState.goalBlocked",
  complete: "zaicode.goalState.goalComplete",
};

export function describeZaicodeGoalState(
  autoGoalEnabled: boolean,
  intent: ZaicodeGoalIntent | null,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  const prefixId = autoGoalEnabled ? "zaicode.goalState.autoGoalOn" : "zaicode.goalState.autoGoalOff";
  if (!intent) return fmt ? fmt(prefixId) : ZAICODE_GOAL_STATE_EN[autoGoalEnabled ? "on" : "off"]!;
  const stateKey =
    intent.outcome === "active" ? "active"
    : intent.outcome === "recovering" ? "recovering"
    : intent.outcome === "waiting" ? "waiting"
    : intent.outcome === "blocked" ? "blocked"
    : intent.outcome === "complete" ? "complete"
    : "stopped";
  if (!fmt) return `${ZAICODE_GOAL_STATE_EN[autoGoalEnabled ? "on" : "off"]!} - ${ZAICODE_GOAL_STATE_EN[stateKey]!}`;
  return fmt("zaicode.goalState.describeLine", {
    prefix: fmt(prefixId),
    state: fmt(ZAICODE_GOAL_STATE_IDS[stateKey]!),
  });
}

import { useSyncExternalStore } from "react";
import {
  checkZaicodeGoalContinuationBudget,
  resolveInitialZaicodeGoalBudget,
  type ZaicodeGoalContinuationBudgetSpec,
} from "./zaicodeGoalBudgetGate.js";
import {
  clearZaicodeGoalHandback,
  resetZaicodeGoalLedgersForTest,
  writeZaicodeGoalContinuationLedger,
} from "./zaicodeGoalLedgers.js";

export { zaicodeGoalHandbackRevision } from "./zaicodeGoalLedgers.js";

/** Extract the goal objective the outgoing prompt actually carries. */
export function zaicodeGoalObjectiveOf(text: string, fallback = "cc all"): string | null {
  const hit = /(^|\s)\/goal\s+([^\n]+)/.exec(text);
  const objective = (hit?.[2] ?? "").trim();
  if (objective) return objective;
  return text.trim() ? fallback : null;
}

// -- live subscription -------------------------------------------------------
// The intent table is a plain Map; owners that render (the composer readout)
// subscribe to a version counter bumped by every mutation below.

let version = 0;
const listeners = new Set<() => void>();
function bumpGoalVersion(): void {
  version += 1;
  for (const notify of listeners) {
    try {
      notify();
    } catch {
      // One deaf listener never blocks the rest.
    }
  }
}

function subscribeGoalVersion(notify: () => void): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

/** Re-render the caller whenever any intent mutates. Returns the version. */
export function useZaicodeGoalVersion(): number {
  return useSyncExternalStore(subscribeGoalVersion, () => version, () => version);
}

/** Every intent in the table, newest first. The observation feed walks these. */
export function zaicodeGoalAllIntents(): ZaicodeGoalIntent[] {
  return [...intents.values()].sort((a, b) => b.seq - a.seq);
}

/** The session facts the feed reads. Mirrors ZaicodeSessionBrief, never imports UI. */
export interface ZaicodeGoalBriefFacts {
  sessionId: string;
  projectKey: string;
  running: boolean;
  waiting: boolean;
  manuallyStopped: boolean;
  goalStatus: "active" | "paused" | "budget_limited" | "complete" | null;
  goalObjective: string | null;
}

/**
 * Map one live session brief onto an observation. SAIPEN's goalStatus decides:
 * active = still open; complete = terminal; budget_limited = a real dependency
 * (plan/quota action only the operator can take); paused = parked, resumable
 * through the normal path, never terminal on its own. A session waiting for an
 * answer without running reads as waiting, not working.
 */
export function mapBriefToGoalObservation(brief: ZaicodeGoalBriefFacts): ZaicodeGoalObservation {
  if (brief.manuallyStopped) return { goalActive: false, recoverable: false };
  if (brief.goalStatus === "complete") return { goalActive: false, recoverable: false };
  if (brief.goalStatus === "budget_limited") return { goalActive: true, operatorBlocked: true };
  if (brief.goalStatus === "active") {
    return { goalActive: true, running: brief.running, waiting: brief.waiting };
  }
  return { goalActive: undefined, running: brief.running, waiting: brief.waiting };
}

/**
 * Fold one brief into supervision. Returns the intent after folding, or null
 * when this session carries no goal. Restart/session-restoration path: when
 * Auto Goal is on and the brief still names an objective but the table lost
 * the intent (fresh boot), the intent is re-registered rather than forked --
 * the id is deterministic, so re-registration IS the same intent.
 */
export function observeZaicodeGoalFromBrief(
  brief: ZaicodeGoalBriefFacts,
  autoGoalOn: boolean,
): ZaicodeGoalIntent | null {
  if (!brief.goalObjective || !brief.goalObjective.trim()) return null;
  const objective = brief.goalObjective.trim();
  const intentId = zaicodeGoalIntentId(brief.projectKey, brief.sessionId, objective);
  let intent = zaicodeGoalIntentById(intentId);
  // 草稿首发尚无 sessionId；绑定真实会话而不是复制第二个目标监督器。
  if (!intent) {
    const draft = [...intents.values()].find((candidate) => candidate.projectKey === brief.projectKey &&
      candidate.sessionId === null && candidate.objective === objective && !isZaicodeGoalTerminal(candidate.outcome));
    if (draft) {
      intents.delete(draft.intentId);
      writeZaicodeGoalContinuationLedger(draft.intentId, 0);
      writeZaicodeGoalContinuationLedger(intentId, draft.continuations);
      if (sawRunning.delete(draft.intentId)) sawRunning.add(intentId);
      restoredGoals.delete(draft.intentId);
      intent = { ...draft, intentId, sessionId: brief.sessionId };
      intents.set(intentId, intent);
      bumpGoalVersion();
    }
  }
  if (!intent && autoGoalOn && !brief.manuallyStopped) {
    intent = registerZaicodeGoalIntent({
      projectKey: brief.projectKey,
      sessionId: brief.sessionId,
      objective,
    }).intent;
    // 重开项目时没有本进程的 running 证据，但已持久化的 active 目标仍有一次恢复机会。
    if (brief.goalStatus === "active" && !brief.running && !brief.waiting) restoredGoals.add(intentId);
  }
  if (!intent) return null;
  return observeZaicodeGoalIntent(intentId, mapBriefToGoalObservation(brief));
}

import { useEffect } from "react";
import { useZaicodeSessionBriefs } from "./zaicodeContinue.js";

/**
 * Live observation feed. Mounted once per composer: every published session
 * brief of this project is folded into supervision, so the intent tracks
 * SAIPEN's goalStatus (active/paused/budget_limited/complete), running and
 * waiting -- across compaction, provider switches, router fallback, worker
 * replacement and session restoration -- without any owner guessing from chat
 * text. Re-runs only when the published briefs actually change.
 */
export function useZaicodeGoalObservationFeed(projectKey: string, autoGoalOn: boolean): void {
  const sessions = useZaicodeSessionBriefs((state) => state.sessions);
  useEffect(() => {
    const key = projectKey.trim();
    if (!key) return;
    for (const brief of sessions) {
      if (brief.projectKey !== key) continue;
      if (!brief.goalObjective) continue;
      observeZaicodeGoalFromBrief(
        {
          sessionId: brief.sessionId,
          projectKey: brief.projectKey,
          running: brief.running,
          waiting: brief.waiting,
          manuallyStopped: brief.manuallyStopped,
          goalStatus: brief.goalStatus,
          goalObjective: brief.goalObjective,
        },
        autoGoalOn,
      );
    }
  }, [sessions, projectKey, autoGoalOn]);
}

/** Test seam: the bounded table is process-local. */
export function resetZaicodeGoalIntentsForTest(): void {
  intents.clear();
  sawRunning.clear();
  restoredGoals.clear();
  seq = 0;
  // T-242/T-282: tests assert on the spent budget and on the handback record, so the
  // durable half is reset too -- otherwise one test's records bleed into the next.
  resetZaicodeGoalLedgersForTest();
  bumpGoalVersion();
}

// ---------------------------------------------------------- T-234: the owner gate

/**
 * Intents this process has watched running. A goal is only continued after a real
 * turn of its own ended. Process-local: a reload drops this evidence. Restored
 * active objectives use the separate one-shot opportunity below; idle sessions
 * without an active goal do not become new work.
 */
const sawRunning = new Set<string>();
const restoredGoals = new Set<string>();

/** One boot-time opportunity from an authoritative open goal, distinct from a new submission. */
export function zaicodeGoalRestoredOpportunity(intentId: string): boolean {
  return restoredGoals.has(intentId);
}

/** The session brief was seen working: arm (or re-arm) its next continuation. */
export function noteZaicodeGoalSawRunning(intentId: string): void {
  sawRunning.add(intentId);
}

/** Has this intent paid for a turn end since its goal was submitted? */
export function zaicodeGoalSawRunning(intentId: string): boolean {
  return sawRunning.has(intentId);
}

/** Spend the evidence at the claim: one turn end buys exactly one continuation. */
export function spendZaicodeGoalSawRunning(intentId: string): void {
  sawRunning.delete(intentId);
  restoredGoals.delete(intentId);
}

/** What the owner asks before it spends one continuation. */
export interface ZaicodeGoalContinuationFacts {
  /** The project's Auto Goal switch (the one next to the composer send control). */
  autoGoalOn: boolean;
  /** The sidebar's stop-all ("no automatic send goes out"). */
  halted: boolean;
  /** The project row is switched off: automatic work never touches it. */
  projectDisabled: boolean;
  /** The session is working right now: the turn has not ended. */
  running: boolean;
  /** The session waits for an operator answer or permission: open it, never continue past it. */
  waiting: boolean;
  /** The last turn ended on an error: the retry watch owns that, not this owner. */
  failed: boolean;
  /** SAIPEN still reports this session's goal as active. */
  goalOpen: boolean;
  /**
   * T-282: a blocker or completion handback was already delivered for this
   * objective and the authority published no new state since. The wall stands.
   */
  handbackStands: boolean;
  /** This owner watched the session run since the goal was submitted. */
  sawRunning: boolean;
  /** An existing idle active goal was restored from the persisted session index. */
  restored?: boolean;
  /** A previous continuation send is still unaccounted for. */
  pending: boolean;
}

/**
 * T-234: may ONE continuation go out for this goal right now? Pure, so the
 * whole gate is a truth table the tests can read. Ordered from the operator's
 * authority outwards: their switch, their stop-all, their disabled project, then
 * the session's own state, then the goal's, then our own bookkeeping.
 *
 * Note what is NOT here: a timer, a counter of idle minutes, or a clock. Every
 * reason below is a fact about the world, and anything absent means "no send".
 */
export const ZAICODE_GOAL_REASON_IDS: Record<string, string> = {
  "no such goal intent": "zaicode.goalReason.noIntent",
  "the operator stopped this goal": "zaicode.goalReason.operatorStopped",
  "the goal is complete": "zaicode.goalReason.complete",
  "the goal is blocked on a real dependency": "zaicode.goalReason.blockedDependency",
  "continuation budget exhausted": "zaicode.goalReason.budgetExhausted",
  "a continuation is already in flight": "zaicode.goalReason.alreadyInFlight",
  "the goal is still open": "zaicode.goalReason.stillOpen",
  "Auto Goal is off for this project": "zaicode.goalReason.autoGoalOff",
  "every automatic send is stopped": "zaicode.goalReason.allStopped",
  "the project is switched off": "zaicode.goalReason.projectSwitchedOff",
  "the turn is still running": "zaicode.goalReason.turnRunning",
  "the session waits for your answer": "zaicode.goalReason.sessionWaits",
  "the last turn failed: the retry watch owns it": "zaicode.goalReason.lastTurnFailed",
  "the goal is not open": "zaicode.goalReason.goalNotOpen",
  "the handback for this objective still stands: nothing new was published": "zaicode.goalReason.handbackStands",
  "no turn has ended since this goal was submitted": "zaicode.goalReason.noTurnEnded",
  "the persisted goal is open after project restoration": "zaicode.goalReason.restoredOpen",
  "the goal is open and its turn has ended": "zaicode.goalReason.openTurnEnded",
};

/** Localized form of a goal reason (English mirror when no formatter). */
export function zaicodeGoalReasonText(
  reason: string,
  reasonId: string | undefined,
  fmt?: (id: string, values?: Record<string, string | number>) => string,
): string {
  if (fmt && reasonId) return fmt(reasonId);
  return reason;
}

export function zaicodeGoalContinuationAllowed(facts: ZaicodeGoalContinuationFacts): {
  allowed: boolean;
  reason: string;
  reasonId?: string;
} {
  const deny = (reason: string) => ({ allowed: false, reason, reasonId: ZAICODE_GOAL_REASON_IDS[reason] });
  if (!facts.autoGoalOn) return deny("Auto Goal is off for this project");
  if (facts.halted) return deny("every automatic send is stopped");
  if (facts.projectDisabled) return deny("the project is switched off");
  if (facts.running) return deny("the turn is still running");
  if (facts.waiting) return deny("the session waits for your answer");
  if (facts.failed) return deny("the last turn failed: the retry watch owns it");
  if (!facts.goalOpen) return deny("the goal is not open");
  if (facts.handbackStands) {
    return deny("the handback for this objective still stands: nothing new was published");
  }
  if (facts.pending) return deny("a continuation is already in flight");
  if (!facts.sawRunning && !facts.restored) return deny("no turn has ended since this goal was submitted");
  if (facts.restored && !facts.sawRunning) return { allowed: true, reason: "the persisted goal is open after project restoration", reasonId: "zaicode.goalReason.restoredOpen" };
  return { allowed: true, reason: "the goal is open and its turn has ended", reasonId: "zaicode.goalReason.openTurnEnded" };
}

/** Re-export the preserved text contract so one import covers both halves. */
export {
  ZAICODE_AUTO_GOAL_SUFFIX,
  classifyOutgoingInput,
  isEligibleForAutoGoal,
  isStopCommand,
  withZaicodeAutoGoal,
  type OutgoingInputCategory,
  type OutgoingInputClassification,
} from "./zaicodeAutoGoal.js";
