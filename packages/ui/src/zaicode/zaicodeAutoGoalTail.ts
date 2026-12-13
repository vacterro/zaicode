import { useEffect, useSyncExternalStore } from "react";
import { isZaicodeSaipenOn } from "@zcode/shared";
import { logger } from "@/logger.js";
import {
  decideZaicodeSessionContinue,
  useZaicodeSessionBriefs,
  useZaicodeContinueHandlesVersion,
  type ZaicodeSessionBrief,
} from "./zaicodeContinue.js";
import { zaicodeContinueHandleFor } from "./zaicodeContinueHost.js";
import { useZaicodeAutoGoal, zaicodeAutoGoalEnabled, ZAICODE_AUTO_GOAL_OBJECTIVE } from "./zaicodeAutoGoal.js";
import { zaicodeGoalIntentId } from "./zaicodeGoalSupervisor.js";
import { useZaicodeHomeProjects } from "./home/ZaicodeHomeFleet.js";
import { useZaicodeRetryLedger } from "./zaicodeRetryPolicy.js";
import { useZaicodeSaipenSwitch } from "./zaicodeSaipenSwitch.js";
import { isZaicodeCleanupInProgress, isSessionRetired } from "./zaicodeCleanupFence.js";
import { zaicodeGoalTerminalAtArm, zaicodeGoalTerminalStatus } from "./zaicodeGoalTerminal.js";

/**
 * T-482 (SRC-345): the Auto Goal TAIL.
 *
 * Auto Goal ON used to ride inside every outgoing message as a trailing
 * "/goal cc all" line (zaicodeAutoGoal.withZaicodeAutoGoal). Two things were
 * wrong with that: it MUTATED the operator's own text, and the host never parses
 * a "/goal" line out of a `sendText` body (only the typed `sendGoalCommand`
 * envelope reaches the real /goal path). So the operator's words carried a goal
 * that was never set -- a false-green architecture.
 *
 * The tail replaces it. Auto Goal ON arms ONE typed, auto-owned goal operation
 * per target when the operator submits work; it is discharged exactly once,
 * through the REAL /goal path, after the real user-work queue drains:
 *   - "durable": the record lives in localStorage, so a reload does not lose it;
 *   - "dynamic": every new submission re-stamps the tail to the end of the batch,
 *     so it always trails the work it was armed behind;
 *   - "terminal": it fires only once the session is idle with no answer pending
 *     and the work ahead of it has actually run.
 *
 * It is NOT a bare `cc` (the objective goes through `{kind:"goal"}`, i.e.
 * `sendGoalCommand`, never `sendText`), it never forges operator authority
 * (origin `agent_runtime`, route `goal_autocontinuation`), it edits no goal
 * budget, and it never repeats on a timer: a refusal parks it in an honest
 * WAITING_OPERATOR state the operator can read.
 */

/** The reason stamped on every tail operation (SRC-345). */
export const AUTO_GOAL_QUEUE_DRAIN = "AUTO_GOAL_QUEUE_DRAIN";

/** Producer identity of the tail, so a capture attributes it without text sniffing. */
export const AUTO_GOAL_TAIL_PRODUCER_ID = "zaicode-auto-goal-tail";

const STORAGE_KEY = "zaicode-auto-goal-tail-v1";
/** Same cap as the intent table and its ledgers: one short record per target. */
const MAX_TAILS = 200;

/** The tail's own lifecycle. `waiting_operator` is terminal until the operator acts. */
export type ZaicodeAutoGoalTailState = "pending" | "in_flight" | "waiting_operator";

export interface ZaicodeAutoGoalTail {
  /** projectKey::sessionId -- the target this tail belongs to. */
  targetKey: string;
  projectKey: string;
  sessionId: string | null;
  objective: string;
  /** Monotonic re-stamp order: the newest submission owns the tail (dynamic reordering). */
  seq: number;
  armedAt: number;
  state: ZaicodeAutoGoalTailState;
  /** The reason, or the refusal that parked it. Never operator-attributed. */
  reason: string;
  commandId: string;
  failures: number;
  /**
   * T-524 (P0): whether this tail was armed by a NEW human submission over a
   * goal that had already reached its terminal state. The discriminator the
   * gate needs: a completed goal must never let an OLDER tail resurrect it, and
   * a tail the operator armed afterwards is genuinely new authorized work.
   */
  armedOverTerminalGoal: boolean;
}



export function zaicodeAutoGoalTailTarget(projectKey: string, sessionId: string | null): string {
  return projectKey.trim() + "::" + (sessionId ?? "-");
}

// --------------------------------------------------------------- durable store

let seqCounter = 0;

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readTails(): ZaicodeAutoGoalTail[] {
  const s = store();
  if (!s) return [];
  try {
    const raw = s.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { tails?: unknown }).tails)) return [];
    const out: ZaicodeAutoGoalTail[] = [];
    for (const row of (parsed as { tails: unknown[] }).tails.slice(0, MAX_TAILS)) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (typeof r.targetKey !== "string" || !r.targetKey.trim()) continue;
      if (typeof r.objective !== "string" || !r.objective.trim()) continue;
      const state = r.state === "in_flight" || r.state === "waiting_operator" ? r.state : "pending";
      out.push({
        targetKey: r.targetKey,
        projectKey: typeof r.projectKey === "string" ? r.projectKey : "",
        sessionId: typeof r.sessionId === "string" ? r.sessionId : null,
        objective: r.objective,
        seq: typeof r.seq === "number" && Number.isFinite(r.seq) ? r.seq : 0,
        armedAt: typeof r.armedAt === "number" && Number.isFinite(r.armedAt) ? r.armedAt : 0,
        state,
        reason: typeof r.reason === "string" ? r.reason : AUTO_GOAL_QUEUE_DRAIN,
        commandId: typeof r.commandId === "string" ? r.commandId : "",
        failures: typeof r.failures === "number" && Number.isFinite(r.failures) ? r.failures : 0,
        // A record written before T-524 cannot prove it was armed over a
        // finished goal, and "cannot prove" must never grant an automatic send.
        armedOverTerminalGoal: r.armedOverTerminalGoal === true,
      });
    }
    return out;
  } catch {
    return [];
  }
}

let tails: ZaicodeAutoGoalTail[] = readTails();
// Seed the re-stamp counter above anything already on disk, so a reload cannot
// hand a stale tail a newer seq than a fresh submission.
for (const t of tails) seqCounter = Math.max(seqCounter, t.seq);
/**
 * Unknown admission (SRC-345). `in_flight` is only ever written while a dispatch
 * is genuinely in progress, and it is cleared by the send's settle/catch. Finding
 * one at module init means the process that wrote it died before the promise
 * resolved: we cannot know whether the host admitted that goal. Re-sending could
 * run a second `/goal`; silently dropping it would lose the operator's armed tail.
 * Resolve it the honest way -- park it for the operator -- so exactly-once holds
 * (at most one send) and the state is readable rather than stuck forever.
 */
const RESTART_UNKNOWN_ADMISSION = "the send was cut off by a restart; repeat the goal if it did not land";
if (tails.some((t) => t.state === "in_flight")) {
  tails = tails.map((t) =>
    t.state === "in_flight" ? { ...t, state: "waiting_operator" as const, reason: RESTART_UNKNOWN_ADMISSION } : t,
  );
  writeTails();
}

function writeTails(): void {
  const s = store();
  if (!s) return;
  try {
    s.setItem(STORAGE_KEY, JSON.stringify({ tails }));
  } catch {
    // Applies for this window; the next start reads what did land.
  }
}

// -- live subscription (UI reads the armed tail) ------------------------------
let version = 0;
const listeners = new Set<() => void>();
function bumpVersion(): void {
  version += 1;
  for (const notify of listeners) {
    try {
      notify();
    } catch {
      // One deaf listener never blocks the rest.
    }
  }
}
export function useZaicodeAutoGoalTailVersion(): number {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => version,
    () => version,
  );
}

/**
 * T-815: the tail's goal is SAIPEN's own `cc all`. Where SAIPEN is switched off there is nothing for
 * it to continue: it used to go out as a plain "continue" after every ordinary answer.
 */
const saipenOnFor = (projectKey: string, sessionId: string | null): boolean =>
  isZaicodeSaipenOn(useZaicodeSaipenSwitch.getState().state, { workspaceKey: projectKey, sessionId });

/** The armed tail for a target, or null. */
export function zaicodeAutoGoalTailFor(projectKey: string, sessionId: string | null): ZaicodeAutoGoalTail | null {
  const key = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  return tails.find((t) => t.targetKey === key) ?? null;
}

/** Every armed tail. The owner walks these; the UI may too. */
export function zaicodeAutoGoalTails(): readonly ZaicodeAutoGoalTail[] {
  return tails;
}

/**
 * Arm (or re-stamp) the tail for a target. Called on every eligible submission
 * while Auto Goal is ON. Idempotent per target and "dynamic": the newest
 * submission writes the newest seq, so the tail always trails the batch.
 */
export function armZaicodeAutoGoalTail(input: {
  projectKey: string;
  sessionId?: string | null;
  objective?: string;
}): ZaicodeAutoGoalTail | null {
  const projectKey = input.projectKey.trim();
  if (!projectKey) return null;
  const sessionId = input.sessionId ?? null;
  if (!saipenOnFor(projectKey, sessionId)) return null;
  const targetKey = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  const objective = (input.objective?.trim() || ZAICODE_AUTO_GOAL_OBJECTIVE);
  const armedOverTerminalGoal = zaicodeGoalTerminalAtArm(projectKey, sessionId);
  seqCounter += 1;
  const seq = seqCounter;
  const existing = tails.find((t) => t.targetKey === targetKey);
  const next: ZaicodeAutoGoalTail = {
    targetKey,
    projectKey,
    sessionId,
    objective,
    seq,
    armedAt: Date.now(),
    // A re-arm clears a previous wait only when the objective changed or the
    // operator submitted NEW work -- a fresh submission is a new opportunity.
    state: "pending",
    reason: AUTO_GOAL_QUEUE_DRAIN,
    commandId: `auto-goal:tail:${targetKey}:${seq}`,
    failures: existing?.failures ?? 0,
    armedOverTerminalGoal,
  };
  tails = [...tails.filter((t) => t.targetKey !== targetKey), next];
  if (tails.length > MAX_TAILS) {
    tails = [...tails].sort((a, b) => a.seq - b.seq).slice(-MAX_TAILS);
  }
  writeTails();
  bumpVersion();
  return next;
}

/** Drop the tail (settled, operator stop, Auto Goal off). */
export function clearZaicodeAutoGoalTail(projectKey: string, sessionId: string | null): void {
  const key = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  const next = tails.filter((t) => t.targetKey !== key);
  if (next.length === tails.length) return;
  tails = next;
  writeTails();
  bumpVersion();
}

/**
 * The draft composer has no sessionId yet, so a tail armed at first submit is
 * keyed on the null-session target. The moment the real session brief appears it
 * is moved onto that session -- the same draft binding the goal supervisor does,
 * so the chip and the owner address one target instead of two.
 */
export function rebindZaicodeAutoGoalTail(projectKey: string, sessionId: string): void {
  const from = zaicodeAutoGoalTailTarget(projectKey, null);
  const to = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  if (from === to) return;
  const draft = tails.find((t) => t.targetKey === from);
  if (!draft) return;
  if (tails.some((t) => t.targetKey === to)) {
    // A real-session tail already exists: the draft's intent is folded in, not forked.
    tails = tails.filter((t) => t.targetKey !== from);
  } else {
    tails = tails.map((t) => (t.targetKey === from ? { ...t, targetKey: to, sessionId } : t));
  }
  // The draft already watched its submitted work run; carry that proof onto the
  // session it just became, or the adopted tail would wait a second turn end for
  // evidence it already has.
  if (sawTurnEnd.delete(from)) sawTurnEnd.add(to);
  writeTails();
  bumpVersion();
}

function updateTail(targetKey: string, patch: Partial<ZaicodeAutoGoalTail>): ZaicodeAutoGoalTail | null {
  const current = tails.find((t) => t.targetKey === targetKey);
  if (!current) return null;
  const next = { ...current, ...patch };
  tails = tails.map((t) => (t.targetKey === targetKey ? next : t));
  writeTails();
  bumpVersion();
  return next;
}

// ------------------------------------------------------- the dispatch truth table

/** What the owner knows before it spends the tail. Mirrors the goal-continuation gate. */
export interface ZaicodeAutoGoalTailFacts {
  /** Auto Goal switch for the project. */
  autoGoalOn: boolean;
  /** Sidebar stop-all: no automatic send goes out. */
  halted: boolean;
  /** Project row switched off. */
  projectDisabled: boolean;
  /** The session is working right now: the user work has not drained. */
  running: boolean;
  /** The session waits for the operator's answer. */
  waiting: boolean;
  /** The operator pressed Stop on the last turn: nothing starts by itself until they do. */
  stopped: boolean;
  /** The last turn failed: the retry watch owns that, not this owner. */
  failed: boolean;
  /** A goal is already open (manual /goal, scheduler START, an earlier tail). */
  goalOpen: boolean;
  /** The target's goal already reached its terminal state (`complete`). */
  goalTerminal: boolean;
  /** This tail was armed by a new human submission over that finished goal. */
  armedOverTerminalGoal: boolean;
  /** This tail watched its submitted work run (the user-work queue drained). */
  sawTurnEnd: boolean;
  /** A dispatch is already in flight. */
  inFlight: boolean;
  /** A real refusal parked it: nothing auto-retries past that. */
  waitingOperator: boolean;
}

/**
 * May the tail go out right now? Pure, so the whole policy is a truth table the
 * tests read. Ordered from the operator's authority outwards, exactly like the
 * continuation owner -- every reason below is a fact about the world, and
 * anything absent means "no send".
 */
export function zaicodeAutoGoalTailShouldDispatch(facts: ZaicodeAutoGoalTailFacts): {
  dispatch: boolean;
  reason: string;
  reasonId?: string;
} {
  if (!facts.autoGoalOn) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.autoGoalOff", reasonId: "zaicode.autoGoalTail.reason.autoGoalOff" };
  if (facts.halted) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.halted", reasonId: "zaicode.autoGoalTail.reason.halted" };
  if (facts.projectDisabled) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.projectOff", reasonId: "zaicode.autoGoalTail.reason.projectOff" };
  if (facts.waitingOperator) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.waitingOperator", reasonId: "zaicode.autoGoalTail.reason.waitingOperator" };
  if (facts.inFlight) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.inFlight", reasonId: "zaicode.autoGoalTail.reason.inFlight" };
  if (facts.running) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.running", reasonId: "zaicode.autoGoalTail.reason.running" };
  if (facts.waiting) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.waiting", reasonId: "zaicode.autoGoalTail.reason.waiting" };
  if (facts.stopped) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.stopped", reasonId: "zaicode.autoGoalTail.reason.stopped" };
  if (facts.failed) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.failed", reasonId: "zaicode.autoGoalTail.reason.failed" };
  // T-524 (P0): a verified terminal goal is closed work. A tail armed before or
  // during that goal belongs to it and may never open a second one; only a tail
  // the operator armed over the finished goal is new authorization.
  if (facts.goalTerminal && !facts.armedOverTerminalGoal) {
    return { dispatch: false, reason: "zaicode.autoGoalTail.reason.goalTerminal", reasonId: "zaicode.autoGoalTail.reason.goalTerminal" };
  }
  if (facts.goalOpen) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.goalOpen", reasonId: "zaicode.autoGoalTail.reason.goalOpen" };
  if (!facts.sawTurnEnd) return { dispatch: false, reason: "zaicode.autoGoalTail.reason.noTurnEnd", reasonId: "zaicode.autoGoalTail.reason.noTurnEnd" };
  return { dispatch: true, reason: "zaicode.autoGoalTail.reason.drained", reasonId: "zaicode.autoGoalTail.reason.drained" };
}

/** The typed operation the tail dispatches -- a real goal, never a bare cc. */
export function zaicodeAutoGoalTailCommand(): { kind: "goal"; objective: string } {
  return { kind: "goal", objective: ZAICODE_AUTO_GOAL_OBJECTIVE };
}

/** Synchronous claim: two observers (a re-render, a wake-up, two owners) cannot both send. */
export function claimZaicodeAutoGoalTail(
  projectKey: string,
  sessionId: string | null,
): { claimed: true; tail: ZaicodeAutoGoalTail } | { claimed: false; reason: string; reasonId?: string } {
  const key = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  const current = tails.find((t) => t.targetKey === key);
  if (!current) return { claimed: false, reason: "zaicode.autoGoalTail.reason.noArmedTail", reasonId: "zaicode.autoGoalTail.reason.noArmedTail" };
  if (current.state === "in_flight") return { claimed: false, reason: "zaicode.autoGoalTail.reason.inFlight", reasonId: "zaicode.autoGoalTail.reason.inFlight" };
  if (current.state === "waiting_operator") return { claimed: false, reason: "zaicode.autoGoalTail.reason.waitingOperator", reasonId: "zaicode.autoGoalTail.reason.waitingOperator" };
  const next = updateTail(key, { state: "in_flight" });
  return next ? { claimed: true, tail: next } : { claimed: false, reason: "zaicode.autoGoalTail.reason.noArmedTail", reasonId: "zaicode.autoGoalTail.reason.noArmedTail" };
}

/** The send was admitted: the tail is spent. Exactly-once ends here. */
export function settleZaicodeAutoGoalTail(projectKey: string, sessionId: string | null): void {
  clearZaicodeAutoGoalTail(projectKey, sessionId);
}

/**
 * The send could not go out (transport). The claim is released and the failure
 * counted; the next real turn end is the next opportunity -- never a timer.
 */
export function failZaicodeAutoGoalTail(projectKey: string, sessionId: string | null): void {
  const key = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  const current = tails.find((t) => t.targetKey === key);
  if (!current) return;
  updateTail(key, { state: "pending", failures: current.failures + 1 });
}

/**
 * A real refusal (SAIPEN authority / operator required): park it honestly.
 * Nothing auto-retries past a refusal; the operator reads the state and decides.
 */
export function parkZaicodeAutoGoalTail(
  projectKey: string,
  sessionId: string | null,
  reason: string,
): void {
  const key = zaicodeAutoGoalTailTarget(projectKey, sessionId);
  updateTail(key, { state: "waiting_operator", reason });
}

/** Test seam: the store is process-local. */
export function resetZaicodeAutoGoalTailForTest(): void {
  tails = [];
  seqCounter = 0;
  try {
    store()?.removeItem(STORAGE_KEY);
  } catch {
    // nothing to clear
  }
  bumpVersion();
}

// ------------------------------------------------------------------ the owner

/**
 * Evidence that the work this tail was armed behind has actually run. Process
 * local on purpose: a reload drops "I watched it run", exactly like the goal
 * continuation owner's sawRunning -- a restored tail waits for its next real
 * turn end rather than firing on boot.
 */
const sawTurnEnd = new Set<string>();

function briefFor(projectKey: string, sessionId: string | null, sessions: readonly ZaicodeSessionBrief[]): ZaicodeSessionBrief | null {
  const own = sessions.filter((b) => b.projectKey === projectKey && !isSessionRetired(b.sessionId));
  if (sessionId) return own.find((b) => b.sessionId === sessionId) ?? null;
  // A draft tail (no session yet) only has a target when the project has exactly
  // one live session to adopt. With two, the loop above rebinds neither and this
  // returns null: an unresolved draft waits, it never guesses a session.
  return own.length === 1 ? (own[0] ?? null) : null;
}

/**
 * Mount once (ZaicodeAppRuntime, beside the goal continuation). Runs on every
 * published brief, switch or tail change; the claim makes a re-run harmless, so
 * no polling loop is needed -- the briefs ARE the clock.
 */
export function useZaicodeAutoGoalTail(): void {
  const sessions = useZaicodeSessionBriefs((state) => state.sessions);
  const autoGoalOff = useZaicodeAutoGoal((state) => state.off);
  const halted = useZaicodeRetryLedger((state) => state.halted);
  const tailVersion = useZaicodeAutoGoalTailVersion();
  const projectRows = useZaicodeHomeProjects((state) => state.rows);
  const handlesVersion = useZaicodeContinueHandlesVersion();
  const saipenSwitch = useZaicodeSaipenSwitch((state) => state.state);

  useEffect(() => {
    void tailVersion;
    void saipenSwitch;
    if (isZaicodeCleanupInProgress()) return;
    const autoGoalState = useZaicodeAutoGoal.getState();
    // Adopt the draft's tail onto the real session the moment its brief lands --
    // the same binding the goal supervisor does, so chip and owner agree on one
    // target instead of the draft keeping a parallel record forever. Only an
    // unambiguous candidate is adopted: with two live sessions in the project
    // there is no evidence which one the draft became, and guessing would aim the
    // terminal goal at the wrong session. (A null-session tail still dispatches:
    // briefFor below falls back to the project's brief.)
    for (const draft of zaicodeAutoGoalTails()) {
      if (draft.sessionId !== null) continue;
      const candidates = sessions.filter(
        (b) => b.projectKey === draft.projectKey && !isSessionRetired(b.sessionId),
      );
      const [candidate] = candidates;
      if (candidates.length === 1 && candidate) rebindZaicodeAutoGoalTail(draft.projectKey, candidate.sessionId);
    }
    for (const tail of zaicodeAutoGoalTails()) {
      if (isSessionRetired(tail.sessionId ?? "")) continue;
      const brief = briefFor(tail.projectKey, tail.sessionId, sessions);
      if (!brief) continue;
      // Armed while SAIPEN was on, switched off since.
      if (!saipenOnFor(tail.projectKey, brief.sessionId)) {
        clearZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
        sawTurnEnd.delete(tail.targetKey);
        continue;
      }
      if (brief.running) {
        sawTurnEnd.add(tail.targetKey);
        continue;
      }
      const autoGoalOn = zaicodeAutoGoalEnabled(autoGoalState, tail.projectKey);
      const goalOpen =
        brief.goalStatus === "active" || brief.goalStatus === "paused" || brief.goalStatus === "budget_limited";
      const goalTerminal = zaicodeGoalTerminalStatus(brief.goalStatus);
      const decision = zaicodeAutoGoalTailShouldDispatch({
        autoGoalOn,
        halted,
        projectDisabled: projectRows[tail.projectKey]?.disabled === true,
        // A turn that was cut short has not drained its work; right after a Stop the row still
        // reads that way, before the stop itself is written down.
        running: brief.running || brief.interrupted || brief.crashCut,
        waiting: brief.waiting,
        stopped: brief.manuallyStopped,
        failed: brief.failed,
        goalOpen,
        goalTerminal,
        armedOverTerminalGoal: tail.armedOverTerminalGoal,
        sawTurnEnd: sawTurnEnd.has(tail.targetKey),
        inFlight: tail.state === "in_flight",
        waitingOperator: tail.state === "waiting_operator",
      });
      if (!decision.dispatch) {
        // The turn that ended was cut by Stop; only a turn started after it may spend the tail.
        if (brief.manuallyStopped) sawTurnEnd.delete(tail.targetKey);
        // The operator's own switches clear the tail (nothing to keep); a real
        // goal block just waits, and the operator keeps reading it.
        if (!autoGoalOn || halted || projectRows[tail.projectKey]?.disabled === true) {
          clearZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
          sawTurnEnd.delete(tail.targetKey);
          continue;
        }
        // T-524 (P0): the goal this tail waited behind is verified terminal. The
        // tail is settled durably here, not merely skipped: a pending record in
        // localStorage would be re-dispatched by the next brief, reload or window.
        if (goalTerminal && !tail.armedOverTerminalGoal) {
          settleZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
          sawTurnEnd.delete(tail.targetKey);
          logger.info("[zaicode] Auto Goal tail settled on a terminal goal", {
            sessionId: brief.sessionId,
            projectKey: tail.projectKey,
            objective: tail.objective,
            goalStatus: brief.goalStatus,
          });
        }
        continue;
      }
      const handle = zaicodeContinueHandleFor({
        key: tail.projectKey,
        path: brief.workspacePath,
        ...(brief.workspaceIdentity ? { identity: brief.workspaceIdentity } : {}),
      });
      if (!handle) continue;
      // The SAME decision vocabulary the operator's ▶ uses, and it is
      // AUTHORITATIVE: a planner refusal parks the tail instead of sending.
      const send = decideZaicodeSessionContinue(
        {
          running: brief.running,
          waiting: brief.waiting,
          goalStatus: brief.goalStatus,
          goalObjective: brief.goalObjective,
        },
        projectRows[tail.projectKey]?.hasSaipen ?? true,
      );
      if (send.action !== "send") {
        parkZaicodeAutoGoalTail(tail.projectKey, tail.sessionId, send.why);
        sawTurnEnd.delete(tail.targetKey);
        continue;
      }
      const claim = claimZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
      if (!claim.claimed) continue;
      sawTurnEnd.delete(tail.targetKey);
      const command = zaicodeAutoGoalTailCommand();
      logger.info("[zaicode] Auto Goal tail", {
        sessionId: brief.sessionId,
        projectKey: tail.projectKey,
        reason: AUTO_GOAL_QUEUE_DRAIN,
        objective: command.objective,
        plan: send.action,
      });
      void handle
        .send(brief.sessionId, command, {
          idleOnly: true,
          commandId: claim.tail.commandId,
          inputProvenance: {
            origin: "agent_runtime",
            source: "goal_autocontinuation",
            originalUserIntentId: zaicodeGoalIntentId(
              tail.projectKey,
              brief.sessionId,
              command.objective ?? ZAICODE_AUTO_GOAL_OBJECTIVE,
            ),
            goalIntentId: claim.tail.targetKey,
            producerId: AUTO_GOAL_TAIL_PRODUCER_ID,
          },
          // Recheck the authoritative state at the moment of dispatch, not only
          // at the render that decided to dispatch (T-524): a goal that reached
          // its terminal state while this send was being prepared (or a tail
          // another observer already settled) must never open a second goal.
          canDispatch: () => {
            const live = useZaicodeSessionBriefs
              .getState()
              .sessions.find(
                (row) => row.sessionId === brief.sessionId && row.projectKey === tail.projectKey,
              );
            if (!live) return false;
            const liveTail = zaicodeAutoGoalTailFor(tail.projectKey, tail.sessionId);
            if (!liveTail || liveTail.commandId !== claim.tail.commandId || liveTail.state !== "in_flight") {
              return false;
            }
            if (live.running || live.waiting || live.manuallyStopped) return false;
            if (
              live.goalStatus === "active" ||
              live.goalStatus === "paused" ||
              live.goalStatus === "budget_limited"
            ) {
              return false;
            }
            return !(
              zaicodeGoalTerminalStatus(live.goalStatus) && !claim.tail.armedOverTerminalGoal
            );
          },
        })
        .then(() => {
          settleZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          // T-524: the pre-send recheck refused because the goal went terminal
          // while this send was prepared. That is settlement, not a failure.
          const live = useZaicodeSessionBriefs
            .getState()
            .sessions.find(
              (row) => row.sessionId === brief.sessionId && row.projectKey === tail.projectKey,
            );
          if (zaicodeGoalTerminalStatus(live?.goalStatus) && !claim.tail.armedOverTerminalGoal) {
            settleZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
            logger.info("[zaicode] Auto Goal tail settled on a terminal goal", {
              sessionId: brief.sessionId,
              projectKey: tail.projectKey,
              objective: tail.objective,
            });
            return;
          }
          // A refusal is not a transport hiccup: park it, never hammer. Anything
          // else releases the claim for the next real turn end.
          if (/refus|authoriz|safety valve|OPERATOR_REQUIRED|SAIPEN/i.test(message)) {
            parkZaicodeAutoGoalTail(tail.projectKey, tail.sessionId, "SAIPEN refused the terminal goal");
          } else {
            failZaicodeAutoGoalTail(tail.projectKey, tail.sessionId);
          }
          logger.warn("[zaicode] Auto Goal tail failed", { sessionId: brief.sessionId, error: message });
        });
    }
  }, [sessions, autoGoalOff, halted, tailVersion, projectRows, handlesVersion, saipenSwitch]);
}
