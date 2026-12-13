import { create } from "zustand";
import type { ZaicodeProjectRuntimeState } from "@zcode/shared";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";
import {
  classifyZaicodeContinueFailure,
  type ZaicodeContinueFailureClass,
} from "./zaicodeContinueFailure.js";
export { zaicodeSessionBriefOf, type ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";
import { zaicodeProjectContinueHandle } from "./zaicodeContinueRegistry.js";
export {
  registerZaicodeProjectContinue,
  useZaicodeContinueHandlesVersion,
  zaicodeProjectContinueHandle,
} from "./zaicodeContinueRegistry.js";

/**
 * Continue without opening (SRC-043): one decision for a single session
 * (the row's ▶ button, Alt+Click) and one smart plan for CONTINUE ALL, plus
 * the "next finished, not yet seen" queue behind the DONE button.
 *
 * Pure rules live here; the sidebar publishes the facts (session briefs),
 * each project row registers how to reach its own host (local or remote),
 * and nothing is sent that the plan did not list.
 */

// ---------------------------------------------------------------- facts


export function briefEqual(a: ZaicodeSessionBrief, b: ZaicodeSessionBrief): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.title === b.title &&
    a.projectKey === b.projectKey &&
    a.running === b.running &&
    a.foregroundExecutionId === b.foregroundExecutionId &&
    a.foregroundStartedAt === b.foregroundStartedAt &&
    a.waiting === b.waiting &&
    a.failed === b.failed &&
    a.interrupted === b.interrupted &&
    a.manuallyStopped === b.manuallyStopped &&
    a.crashCut === b.crashCut &&
    a.updatedAt === b.updatedAt &&
    a.model === b.model &&
    a.unreadAt === b.unreadAt &&
    a.goalStatus === b.goalStatus &&
    a.goalObjective === b.goalObjective &&
    JSON.stringify(a.queue ?? null) === JSON.stringify(b.queue ?? null) &&
    JSON.stringify(a.failure ?? null) === JSON.stringify(b.failure ?? null)
  );
}

export function areZaicodeSessionBriefsEqual(
  prev: readonly ZaicodeSessionBrief[],
  next: readonly ZaicodeSessionBrief[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!briefEqual(prev[i]!, next[i]!)) return false;
  }
  return true;
}

function briefSignature(brief: ZaicodeSessionBrief): string {
  return [
    brief.sessionId,
    brief.title,
    brief.projectKey,
    brief.running ? 1 : 0,
    brief.foregroundExecutionId ?? "",
    brief.foregroundStartedAt ?? "",
    brief.waiting ? 1 : 0,
    brief.failed ? 1 : 0,
    brief.interrupted ? 1 : 0,
    brief.manuallyStopped ? 1 : 0,
    brief.crashCut ? 1 : 0,
    brief.updatedAt,
    brief.model ?? "",
    brief.unreadAt ?? "",
    brief.goalStatus ?? "",
    brief.goalObjective ?? "",
    brief.queue ? JSON.stringify(brief.queue) : "",
    brief.failure ? JSON.stringify(brief.failure) : "",
  ].join("\u0001");
}

interface ZaicodeSessionBriefState {
  sessions: ZaicodeSessionBrief[];
  signature: string;
  publish: (sessions: ZaicodeSessionBrief[]) => void;
}

/** Published by the sidebar on every task-list change; unchanged facts keep their identity. */
export const useZaicodeSessionBriefs = create<ZaicodeSessionBriefState>((set, get) => ({
  sessions: [],
  signature: "",
  publish: (sessions) => {
    const current = get().sessions;
    if (areZaicodeSessionBriefsEqual(current, sessions)) return;
    const signature = sessions.length <= 100 ? sessions.map(briefSignature).join("\u0002") : `count:${sessions.length}:${sessions[0]?.sessionId ?? ""}`;
    set({ sessions, signature });
  },
}));

// ---------------------------------------------------------------- next finished

/**
 * Finished sessions the operator has not looked at, oldest first: the DONE
 * button walks them like an inbox. Opening one marks it seen, so the next
 * click always lands on the next one -- the same order every time.
 */
export function zaicodeDoneUnseen(sessions: readonly ZaicodeSessionBrief[]): ZaicodeSessionBrief[] {
  return sessions
    .filter(
      (session) =>
        session.unreadAt !== null &&
        !session.running &&
        !session.waiting &&
        !session.failed &&
        !session.interrupted,
    )
    .sort(
      (left, right) => left.unreadAt! - right.unreadAt! || left.title.localeCompare(right.title),
    );
}

/** The next unseen finished session, skipping the one already open. */
export function nextZaicodeDoneSession(
  done: readonly ZaicodeSessionBrief[],
  activeSessionId: string | null,
): ZaicodeSessionBrief | null {
  return done.find((session) => session.sessionId !== activeSessionId) ?? null;
}

// ---------------------------------------------------------------- one session

/** SAIPEN's continue shortcut; a project without SAIPEN gets the plain word. */
export const ZAICODE_CONTINUE_SAIPEN_TEXT = "cc";
export const ZAICODE_CONTINUE_PLAIN_TEXT = "continue";
/** START's goal (`/goal cc all`): continue and close every ticket a human is not needed for. */
export const ZAICODE_CONTINUE_START_OBJECTIVE = "cc all";

export type ZaicodeContinueCommand =
  | { kind: "goal"; objective: string }
  | { kind: "text"; text: string };

export function describeZaicodeContinueCommand(command: ZaicodeContinueCommand): string {
  return command.kind === "goal" ? `/goal ${command.objective}` : command.text;
}

export type ZaicodeSessionContinueDecision =
  | { action: "send"; command: ZaicodeContinueCommand; why: string; whyId?: string }
  /** A human answer is what it needs: open it instead. */
  | { action: "open"; why: string; whyId?: string }
  | { action: "none"; why: string; whyId?: string };

/**
 * Explicit continue of one session (▶ on the row, Alt+Click): a goal it was
 * pursuing is taken up again with the same objective; otherwise SAIPEN's `cc`
 * (or "continue" outside SAIPEN).
 */
export function decideZaicodeSessionContinue(
  session: Pick<ZaicodeSessionBrief, "running" | "waiting" | "goalStatus" | "goalObjective">,
  hasSaipen: boolean,
): ZaicodeSessionContinueDecision {
  if (session.running) return { action: "none", why: "already working", whyId: "zaicode.continueWhy.alreadyWorking" };
  if (session.waiting) return { action: "open", why: "it waits for your answer", whyId: "zaicode.continueWhy.waitsForAnswer" };
  if (session.goalObjective && session.goalStatus && session.goalStatus !== "complete") {
    return {
      action: "send",
      command: hasSaipen
        ? { kind: "text", text: ZAICODE_CONTINUE_SAIPEN_TEXT }
        : { kind: "goal", objective: session.goalObjective },
      // SRC-341: "paused" alone carries no origin -- a blocked-verdict park is not an operator
      // Stop. State the observed status; never assert who stopped it.
      // ponytail: generic wording; thread the brief's origin here when the sidebar needs it.
      why: session.goalStatus === "paused" ? "its goal is paused, not finished" : "its goal is not finished",
      whyId: session.goalStatus === "paused" ? "zaicode.continueWhy.goalPaused" : "zaicode.continueWhy.goalNotFinished",
    };
  }
  return {
    action: "send",
    command: {
      kind: "text",
      text: hasSaipen ? ZAICODE_CONTINUE_SAIPEN_TEXT : ZAICODE_CONTINUE_PLAIN_TEXT,
    },
    why: "continue where it stopped",
    whyId: "zaicode.continueWhy.continueWhereStopped",
  };
}

// ---------------------------------------------------------------- project START (▶)

export type ZaicodeProjectStartDecision =
  /** MAIN already works or waits for an answer: show it, send nothing. */
  | { action: "open"; sessionId: string; why: string; whyId?: string }
  /** Continue an existing session in place; `makeMain` when it becomes the project's MAIN. */
  | {
      action: "send";
      sessionId: string;
      command: ZaicodeContinueCommand;
      why: string;
      whyId?: string;
      whyValues?: Record<string, string | number>;
      makeMain: boolean;
    }
  /** Nothing to continue: a fresh MAIN session gets START. */
  | { action: "fresh"; why: string; whyId?: string };

function startCommandFor(
  session: Pick<ZaicodeSessionBrief, "goalStatus" | "goalObjective">,
): ZaicodeContinueCommand {
  const unfinished =
    session.goalObjective && (session.goalStatus === "active" || session.goalStatus === "paused");
  return {
    kind: "goal",
    objective: unfinished ? session.goalObjective! : ZAICODE_CONTINUE_START_OBJECTIVE,
  };
}

/**
 * The project row's ▶ START (SRC-044): continue, never pile up sessions.
 * MAIN is taken up again in place (its unfinished goal, else `/goal cc all`);
 * without a MAIN, the newest session that was cut off or failed is continued
 * and becomes MAIN; only a project with nothing to continue gets a fresh one.
 * `sessions` is the project's list, newest first.
 */
export function decideZaicodeProjectStart(
  mainSessionId: string | null,
  sessions: readonly ZaicodeSessionBrief[],
): ZaicodeProjectStartDecision {
  if (mainSessionId) {
    const main = sessions.find((session) => session.sessionId === mainSessionId);
    if (main?.running)
      return { action: "open", sessionId: main.sessionId, why: "MAIN is already working", whyId: "zaicode.continueWhy.mainWorking" };
    if (main?.waiting)
      return { action: "open", sessionId: main.sessionId, why: "MAIN waits for your answer", whyId: "zaicode.continueWhy.mainWaits" };
    return {
      action: "send",
      sessionId: mainSessionId,
      command: main
        ? startCommandFor(main)
        : { kind: "goal", objective: ZAICODE_CONTINUE_START_OBJECTIVE },
      why: main?.interrupted ? "MAIN was cut off: continuing it" : "START in MAIN",
      whyId: main?.interrupted ? "zaicode.continueWhy.mainCutOff" : "zaicode.continueWhy.startInMain",
      makeMain: false,
    };
  }
  const stopped = sessions.find(
    (session) => !session.running && !session.waiting && (session.interrupted || session.failed),
  );
  if (stopped) {
    return {
      action: "send",
      sessionId: stopped.sessionId,
      command: startCommandFor(stopped),
      why: `continuing "${stopped.title}" (${stopped.failed ? "stopped on an error" : "cut off mid-turn"}); it becomes MAIN`,
      whyId: stopped.failed ? "zaicode.continueWhy.continuingStoppedError" : "zaicode.continueWhy.continuingCutOff",
      whyValues: { title: stopped.title },
      makeMain: true,
    };
  }
  return { action: "fresh", why: "no MAIN and nothing to continue: a fresh MAIN session", whyId: "zaicode.continueWhy.noMainFresh" };
}

// ---------------------------------------------------------------- continue all

export interface ZaicodeContinueProject {
  key: string;
  name: string;
  /** Switched off (Shift+Click): automatic work never touches it. */
  disabled: boolean;
  hasSaipen: boolean;
  /** T-41 read-model verdict; null while not read yet. */
  state: ZaicodeProjectRuntimeState | null;
  mainSessionId: string | null;
}

export type ZaicodeContinueStep =
  | {
      kind: "session";
      projectKey: string;
      projectName: string;
      sessionId: string;
      title: string;
      command: ZaicodeContinueCommand;
      why: string;
      whyId?: string;
      whyValues?: Record<string, string | number>;
      autoEligible: boolean;
    }
  /** No MAIN session yet: a fresh one becomes MAIN and gets the command. */
  | {
      kind: "start";
      projectKey: string;
      projectName: string;
      command: ZaicodeContinueCommand;
      why: string;
      whyId?: string;
      whyValues?: Record<string, string | number>;
      autoEligible: true;
    };

export interface ZaicodeContinuePlan {
  steps: ZaicodeContinueStep[];
  /** What was left alone and why (shown in the button's tooltip and the result). */
  skipped: { name: string; why: string; whyId?: string; whyValues?: Record<string, string | number> }[];
}

/**
 * The smart CONTINUE ALL: only work that was interrupted or is still open.
 *
 * - a session whose goal stopped or never finished takes that goal up again;
 * - a session whose last turn failed (limit, network) or was cut off mid-turn
 *   (crash, restart, Stop) continues;
 * - a SAIPEN project with open tickets and nothing running continues its MAIN
 *   session (`/goal cc all`), or starts one when it has none;
 * - finished sessions, running ones, switched-off projects and anything that
 *   waits for a human answer are left alone.
 */
export function planZaicodeContinueAll(
  projects: readonly ZaicodeContinueProject[],
  sessions: readonly ZaicodeSessionBrief[],
): ZaicodeContinuePlan {
  const steps: ZaicodeContinueStep[] = [];
  const skipped: ZaicodeContinuePlan["skipped"] = [];
  for (const project of projects) {
    const own = sessions.filter((session) => session.projectKey === project.key);
    if (project.disabled) {
      skipped.push({ name: project.name, why: "switched off", whyId: "zaicode.continueWhy.switchedOff" });
      continue;
    }
    const waiting = own.filter((session) => session.waiting);
    if (waiting.length > 0) {
      skipped.push({
        name: project.name,
        why: `${waiting.length} session(s) wait for your answer`,
        whyId: "zaicode.continueWhy.sessionsWait",
        whyValues: { count: waiting.length },
      });
    }
    let continued = false;
    for (const session of own) {
      if (session.running || session.waiting) continue;
      const unfinishedGoal =
        session.goalObjective !== null &&
        (session.goalStatus === "active" || session.goalStatus === "paused");
      if (unfinishedGoal) {
        steps.push({
          kind: "session",
          projectKey: project.key,
          projectName: project.name,
          sessionId: session.sessionId,
          title: session.title,
          command: project.hasSaipen
            ? { kind: "text", text: ZAICODE_CONTINUE_SAIPEN_TEXT }
            : { kind: "goal", objective: session.goalObjective! },
          why: session.goalStatus === "paused" ? "goal is paused, not finished" : "goal not finished",
          whyId: session.goalStatus === "paused" ? "zaicode.continueWhy.goalPausedShort" : "zaicode.continueWhy.goalNotFinishedShort",
          autoEligible: !session.manuallyStopped && !session.failed,
        });
        continued = true;
      } else if (session.failed || session.interrupted) {
        steps.push({
          kind: "session",
          projectKey: project.key,
          projectName: project.name,
          sessionId: session.sessionId,
          title: session.title,
          command: {
            kind: "text",
            text: project.hasSaipen ? ZAICODE_CONTINUE_SAIPEN_TEXT : ZAICODE_CONTINUE_PLAIN_TEXT,
          },
          why: session.failed ? "stopped on an error" : "cut off mid-turn",
          whyId: session.failed ? "zaicode.continueWhy.stoppedOnError" : "zaicode.continueWhy.cutOffMidTurn",
          autoEligible: !session.manuallyStopped && !session.failed,
        });
        continued = true;
      }
    }
    if (continued || !project.hasSaipen || project.state !== "pending") continue;
    const start: ZaicodeContinueCommand = {
      kind: "goal",
      objective: ZAICODE_CONTINUE_START_OBJECTIVE,
    };
    const main = project.mainSessionId
      ? own.find((session) => session.sessionId === project.mainSessionId)
      : undefined;
    if (main && (main.running || main.waiting)) continue;
    if (project.mainSessionId) {
      steps.push({
        kind: "session",
        projectKey: project.key,
        projectName: project.name,
        sessionId: project.mainSessionId,
        title: main?.title ?? "MAIN",
        command: start,
        why: "SAIPEN has open tickets",
        whyId: "zaicode.continueWhy.saipenOpenTickets",
        autoEligible: true,
      });
    } else {
      steps.push({
        kind: "start",
        projectKey: project.key,
        projectName: project.name,
        command: start,
        why: "SAIPEN has open tickets, no MAIN yet",
        whyId: "zaicode.continueWhy.saipenOpenNoMain",
        autoEligible: true,
      });
    }
  }
  return { steps, skipped };
}

/** One line per step for the button's tooltip and the result notice. */
export function describeZaicodeContinueStep(step: ZaicodeContinueStep, fmt?: (id: string, values?: Record<string, string | number>) => string): string {
  const whyText = fmt && step.whyId ? fmt(step.whyId, step.whyValues) : step.why;
  if (!fmt) {
    const where =
      step.kind === "start"
        ? `${step.projectName} · new MAIN`
        : `${step.projectName} · ${step.title}`;
    return `${where} → ${describeZaicodeContinueCommand(step.command)} (${step.why})`;
  }
  const where =
    step.kind === "start"
      ? fmt("zaicode.continueStep.newMainWhere", { project: step.projectName })
      : fmt("zaicode.continueStep.sessionWhere", { project: step.projectName, title: step.title });
  return fmt("zaicode.continueStep.line", {
    where,
    command: describeZaicodeContinueCommand(step.command),
    why: whyText,
  });
}

// ---------------------------------------------------------------- reaching a host

/** How a project row sends to its own host (local or remote workspace). */
export interface ZaicodeProjectContinueHandle {
  send: (
    sessionId: string,
    command: ZaicodeContinueCommand,
    options?: ZaicodeContinueOptions,
  ) => Promise<void>;
  /** Creates a fresh session, sends the command, returns its id. */
  start: (command: ZaicodeContinueCommand, options?: ZaicodeContinueOptions) => Promise<string>;
  /** Stops the running turn of a session (SCHEDULER conditions and stop times, SRC-046). */
  stop: (sessionId: string, expectedForegroundExecutionId?: string) => Promise<void>;
  /** Empties a session in place without opening it (CLEAR from the project row, SRC-049). */
  clear: (sessionId: string) => Promise<void>;
  /**
   * Stamps "finished while you looked elsewhere" on a session nobody has open
   * (SRC-131); opening it clears the stamp again through the same field.
   */
  markUnread: (sessionId: string) => Promise<void>;
  /** Authoritative background queue resume for unmounted sessions (T-361). */
  resumeQueue?: (sessionId: string) => Promise<void>;
}

export interface ZaicodeContinueOptions {
  modelSelection?: import("@zcode/shared/model-selection").ModelSelection;
  keepSessionMode?: boolean; // Only the model changes; session keeps its mode/plan.
  commandId?: string;
  /** Automatic recovery must not append another input to a busy or held session. */
  idleOnly?: boolean;
  /**
   * T-283 (SAIHANDOFF F-03): the provenance this send DECLARES for itself.
   *
   * An automatic continuation names its own route here so host admission records
   * `agent_runtime` / `goal_autocontinuation` instead of letting the
   * model-compatible user transport claim a fresh human decision. The field can
   * only ever REMOVE authority: admission derives `humanAuthored` from the
   * ingress and ignores any producer claim of it, so nothing here can grant one.
   * Absent = the ordinary operator ingress (a human submit, a retry, a queue
   * promotion), which keeps every existing sender's behaviour unchanged.
   */
  inputProvenance?: import("@zcode/shared/zcode-protocol-v4").InputProvenanceClaim;
  toolAllowlist?: readonly string[];
  toolDisallowlist?: readonly string[];
  /** Persist the owned session before first input dispatch; allows replay of the same command. */
  onCreated?: (sessionId: string) => void;
  /** Recheck scheduler ownership after asynchronous hydration/creation. */
  canDispatch?: () => boolean;
}

export interface ZaicodeContinueFailureDetail {
  step: ZaicodeContinueStep;
  message: string;
  classification: ZaicodeContinueFailureClass;
  /** A retryable failure may be rescheduled unchanged; a structural one must not. */
  retryable: boolean;
  operatorAction: string;
}

export interface ZaicodeContinueOutcome {
  sent: string[];
  failed: string[];
  failedSteps: ZaicodeContinueStep[];
  /** T-735: why each step failed and whether the same send may be retried. */
  failedDetails: ZaicodeContinueFailureDetail[];
  /** Fresh MAIN sessions created, by project key. */
  started: { projectKey: string; sessionId: string }[];
}

/** Runs a plan step by step (one host round trip at a time, so a slow host never floods). */
export async function runZaicodeContinuePlan(
  plan: ZaicodeContinuePlan,
  resolveHandle?: (projectKey: string) => ZaicodeProjectContinueHandle | null,
  maySend?: (step: ZaicodeContinueStep) => boolean,
): Promise<ZaicodeContinueOutcome> {
  const outcome: ZaicodeContinueOutcome = {
    sent: [], failed: [], failedSteps: [], failedDetails: [], started: [],
  };
  for (const step of plan.steps) {
    if (maySend && !maySend(step)) continue;
    const handle = zaicodeProjectContinueHandle(step.projectKey) ?? resolveHandle?.(step.projectKey);
    const line = describeZaicodeContinueStep(step);
    if (!handle) {
      const message = `${line}: project not connected`;
      outcome.failed.push(message);
      outcome.failedSteps.push(step);
      const verdict = classifyZaicodeContinueFailure(message);
      outcome.failedDetails.push({ step, message, ...verdict });
      continue;
    }
    try {
      if (step.kind === "start") {
        const sessionId = await handle.start(step.command);
        outcome.started.push({ projectKey: step.projectKey, sessionId });
      } else {
        await handle.send(step.sessionId, step.command);
      }
      outcome.sent.push(line);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome.failed.push(`${line}: ${message}`);
      outcome.failedSteps.push(step);
      const verdict = classifyZaicodeContinueFailure(error);
      outcome.failedDetails.push({ step, message, ...verdict });
    }
  }
  return outcome;
}
