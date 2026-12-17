import { readSaipenV1, saipenRebirthGoverns, type SaipenV1ReadResult } from "@zcode/shared/node";
import { saipenV1NextTask, saipenV1TaskCounts, type SaipenV1Snapshot } from "@zcode/shared";
import { GoalCompletionDisposition } from "../deps.js";
import type { GoalCompletionVerificationOutput } from "../deps.js";

/**
 * ZAICODE: deterministic /goal verdict for SAIPEN 0.x projects.
 *
 * In a project a SAIPEN 0.x store governs (`.saipen/` marked `saipen-rebirth 1`,
 * or `.saipen0/`, here or above), a SAIPEN continuation objective (`cc`, `cc
 * all`, ...) means "carry the project's SAIPEN work to the end". SAIPEN's own
 * snapshot (`saipen json`, schema saipen.v1) is the ground truth, so the
 * verifier reads it instead of asking a model to re-read the transcript.
 *
 * Returns null when no 0.x store governs the workspace (a retired 8.x
 * `.saipen/` alone included) or the objective is not a SAIPEN continuation: the
 * model verifier then judges that objective.
 */

/** Objectives that mean "carry the project's SAIPEN work to the end". */
const SAIPEN_CONTINUATION_OBJECTIVE =
  /^(?:cc|сс|ccc|ссс|cc all|сс all|all|saipen(?: continue)?(?: all)?|continue(?: all)?|finish(?: all)?(?: tickets)?)[\s.!]*$/iu;

export function isSaipenContinuationObjective(objective: string): boolean {
  return SAIPEN_CONTINUATION_OBJECTIVE.test(objective.trim());
}

/**
 * The only things a human is really needed for. Everything else a blocked
 * ticket or a WAIT can say — "missing README", "wiki is only a stub", "needs a
 * decision: 4 pages or an empty wiki", "no upstream answer" — is an
 * engineering choice the agent makes itself: pick the conventional default,
 * record the decision, do the work. (Operator request: "the agent must really
 * figure it out by itself".) Patterns cover English, Estonian and Russian.
 */
const HUMAN_ONLY_PATTERNS: readonly RegExp[] = [
  // secrets and accounts
  /credential|password|passphrase|\bsecret\b|api[\s_-]?key|(?:api|access|auth|bearer|github|npm|pypi)[\s_-]?token|\b2fa\b|\botp\b|captcha|\blog ?in\b|\bsign[\s-]?in\b|oauth|parool|salasõna|sisselogimi|пароль|логин|учётн|учетн|авториз|вход в/i,
  // money
  /payment|billing|purchase|invoice|credit card|subscription upgrade|maks(e|a)|arve|оплат|платеж|покупк/i,
  // hands and eyes on real things
  /physical|hardware|device in hand|plug|cable|printer|manual[\s-]?verif|visual(ly)? verif|füüsili|seadme|физическ|вручную провер|оборудован/i,
  // destructive or irreversible, needs explicit authority
  /destructive|irreversib|drop (table|database)|force[\s-]?push|delete (the )?(repo|branch|history)|wait:\s*destructive|pöördumatu|kustuta(da)? (repo|ajalugu)|необратим|удалить (репозитор|историю)/i,
  // legal and licensing
  /legal|licen[cs]e (approval|decision)|copyright|gdpr|juriidil|litsents|юридическ|лицензи/i,
  // explicitly an operator-only action
  /only (the )?(operator|human|user) can|operator must|human must|needs? (an? )?(operator|human)|operaator peab|kasutaja peab ise|только (оператор|пользователь)|оператор должен/i,
  // machine markers for a human-only wait that SAIPEN blockers carry; without
  // them `cc all` pushed operator/vendor work back to the agent as an
  // engineering choice.
  /\bOPERATOR_REQUIRED\b|\bWAIT_USER(?:_DECISION)?\b|\bVENDOR_ACCEPTANCE_BLOCKED\b|\bLIVE_VENDOR\b/i,
  // external resources only an operator can supply: a paid/subscribed account,
  // a real vendor clock roll, or a live paid quota exhaustion.
  /\bEXTERNAL_(?:PAID_RESOURCE|VENDOR_CLOCK|PAID_SUBSCRIPTION)\b/i,
  // a genuinely fresh/clean Windows machine for installer acceptance is an
  // operator-provided environment (a VM, Windows Sandbox or a dedicated profile),
  // not something an agent can conjure on the developer's own machine. SRC-110:R003
  // is exactly this: running the installer on a clean VM needs a human handover.
  /\bFRESH_MACHINE_ACCEPTANCE_UNAVAILABLE\b|\b(?:clean|fresh)\s+(?:windows\s+)?(?:vm|machine|profile|environment)\b|first[- ]time user can install|no developer setup|UNAVAILABLE_ENVIRONMENT/i,
  // a paid generation request is a spend decision the agent may not make alone
  /\bpaid[\s_-]?(request|subscription|resource)\b/i,
];

export function isHumanOnlyBlocker(text: string): boolean {
  return HUMAN_ONLY_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Loop guard: the same SAIPEN state is pushed back to the agent at most this
 * many times per process. Work the agent still cannot move after that is
 * accepted as stuck, so a goal never spins forever on one wall.
 */
const MAX_AUTONOMOUS_PUSHES = 2;
const autonomousPushes = new Map<string, number>();

function takeAutonomousPush(key: string): boolean {
  const count = autonomousPushes.get(key) ?? 0;
  if (count >= MAX_AUTONOMOUS_PUSHES) return false;
  autonomousPushes.set(key, count + 1);
  return true;
}

/** Test seam: forget the loop guard. */
export function resetSaipenGoalVerdictMemory(): void {
  autonomousPushes.clear();
}

const DECIDE_YOURSELF =
  "Decide yourself: take the conventional engineering default, record the decision in SAIPEN, implement it and continue. Do not ask the operator; only credentials, payments, physical actions, destructive or legal steps need a human.";

function unverifiedGoalCompletion(gap: string): GoalCompletionVerificationOutput {
  return {
    disposition: GoalCompletionDisposition.InvalidOrUnverified,
    passed: false,
    reason: `UNVERIFIED: ${gap}. The goal is not marked complete.`,
  };
}

/**
 * What progress means in a SAIPEN 0.x project: the goal's status and blocker,
 * every task's status, the checkpoint's next step, how many steps it records
 * done, and the commit it was taken at. Never a clock time: a rewrite that
 * moves nothing else is not progress.
 */
export function saipenProgressIdentity(snapshot: SaipenV1Snapshot): string {
  const goal = snapshot.goal;
  const checkpoint = snapshot.checkpoint;
  return [
    goal ? `${goal.id}:${goal.status}:${goal.blocked ?? ""}` : "-",
    ...snapshot.tasks.map((task) => `${task.id}:${task.status}:${task.blocked ?? ""}`).sort(),
    checkpoint ? `${checkpoint.next}|${checkpoint.done.length}|${checkpoint.head}` : "-",
  ].join("\n");
}

function counted(snapshot: SaipenV1Snapshot): string {
  const counts = saipenV1TaskCounts(snapshot);
  return `${counts.done} done, ${counts.active} active, ${counts.todo} todo, ${counts.blocked} blocked`;
}

/** Continue while the state moves; once it repeats unchanged, stop pushing and say so. */
function pushOrStop(
  identity: string,
  continued: GoalCompletionVerificationOutput,
  stuck: string,
): GoalCompletionVerificationOutput {
  if (takeAutonomousPush(identity)) return continued;
  return {
    passed: false,
    reason: `${stuck} SAIPEN's state has not changed across repeated identical continuation attempts; further identical attempts are suspended.`,
    disposition: GoalCompletionDisposition.BlockedExternal,
  };
}

export async function saipenGoalVerdict(input: {
  workspaceRoot: string;
  objective: string;
  /** The goal the verdict is about. */
  goalId?: string;
  /** Test seam: SAIPEN's snapshot. Omitted = run `saipen json`. */
  read?: (workspaceRoot: string) => Promise<SaipenV1ReadResult>;
}): Promise<GoalCompletionVerificationOutput | null> {
  if (!isSaipenContinuationObjective(input.objective)) return null;
  let governed = false;
  try {
    governed = saipenRebirthGoverns(input.workspaceRoot);
  } catch {
    governed = false;
  }
  if (!governed) return null;

  const read = await (input.read ?? readSaipenV1)(input.workspaceRoot);
  const snapshot = read.snapshot;
  // The store is here but SAIPEN could not answer, so nothing about this
  // project can be checked: never complete, and never handed to a model that
  // has no SAIPEN state of its own to read either.
  if (!snapshot || !snapshot.present) {
    return unverifiedGoalCompletion(`SAIPEN could not be read (${read.reason ?? "no snapshot"})`);
  }
  const root = input.workspaceRoot;
  const identity = `${root}|${saipenProgressIdentity(snapshot)}`;
  const decision = read.decision;
  const goal = snapshot.goal;

  if (decision.kind === "done") {
    return {
      disposition: GoalCompletionDisposition.Complete,
      passed: true,
      reason: `SAIPEN goal ${decision.goal} is done (${counted(snapshot)}).`,
      nextAction: "",
    };
  }
  if (decision.kind === "continuable") {
    const next = decision.next || decision.objective;
    return pushOrStop(
      identity,
      {
        passed: false,
        reason: `SAIPEN goal ${decision.goal} is open (${counted(snapshot)}).`,
        nextAction: `cc — continue SAIPEN goal ${decision.goal}: ${next}`.slice(0, 200),
        disposition: GoalCompletionDisposition.Continue,
      },
      `SAIPEN goal ${decision.goal} is open.`,
    );
  }
  if (decision.kind === "paused") {
    return {
      passed: false,
      reason: `SAIPEN goal ${decision.goal} is open with automatic continuation switched off; the operator resumes it.`,
      disposition: GoalCompletionDisposition.BlockedHuman,
    };
  }
  if (decision.kind === "waiting") {
    const reason = decision.reason || goal?.blocked || "no reason recorded";
    if (isHumanOnlyBlocker(reason)) {
      return {
        passed: false,
        reason: `SAIPEN goal ${decision.goal} is blocked on something only a human can do ("${reason.slice(0, 160)}"); the goal is not complete.`,
        disposition: GoalCompletionDisposition.BlockedHuman,
      };
    }
    return pushOrStop(
      `${identity}|WAIT`,
      {
        passed: false,
        reason: `SAIPEN goal ${decision.goal} is blocked on "${reason.slice(0, 140)}", which needs no human. ${DECIDE_YOURSELF}`,
        nextAction: `cc — unblock SAIPEN goal ${decision.goal} and resolve it autonomously.`,
        disposition: GoalCompletionDisposition.Continue,
      },
      `SAIPEN goal ${decision.goal} is blocked on "${reason.slice(0, 140)}".`,
    );
  }

  // No goal (`no-goal`): the registered tasks are the work.
  const nextTask = saipenV1NextTask(snapshot);
  const active = snapshot.tasks.find((task) => task.status === "active") ?? null;
  const work = active ?? nextTask;
  if (work) {
    return pushOrStop(
      identity,
      {
        passed: false,
        reason: `SAIPEN has open work (${counted(snapshot)}).`,
        nextAction: `cc — continue SAIPEN: ${work.id} ${work.title}`.trim().slice(0, 200),
        disposition: GoalCompletionDisposition.Continue,
      },
      `SAIPEN task ${work.id} is open.`,
    );
  }
  const blocked = snapshot.tasks.filter((task) => task.status === "blocked" || (task.status === "todo" && task.waitingOn.length > 0));
  if (blocked.length > 0) {
    const human = blocked.filter((task) => isHumanOnlyBlocker(`${task.blocked ?? ""} ${task.title}`));
    for (const task of blocked) {
      if (human.includes(task)) continue;
      if (!takeAutonomousPush(`${root}|${task.id}|${task.blocked ?? ""}`)) continue;
      return {
        passed: false,
        reason: `SAIPEN task ${task.id} is blocked on something the agent can resolve ("${(task.blocked || task.title).slice(0, 120)}"). ${DECIDE_YOURSELF}`,
        nextAction: `cc — unblock ${task.id} and resolve it autonomously.`.slice(0, 200),
        disposition: GoalCompletionDisposition.Continue,
      };
    }
    const ids = blocked.map((task) => task.id).join(", ");
    return {
      passed: false,
      reason:
        human.length > 0
          ? `SAIPEN still needs a human for ${blocked.length} task(s) (${ids}); the goal is not complete.`
          : `SAIPEN still has ${blocked.length} blocked task(s) (${ids}) this session cannot resolve; the goal is not complete.`,
      disposition: human.length > 0 ? GoalCompletionDisposition.BlockedHuman : GoalCompletionDisposition.BlockedExternal,
    };
  }
  return {
    disposition: GoalCompletionDisposition.Complete,
    passed: true,
    reason: `SAIPEN has no open goal or task (${counted(snapshot)}).`,
    nextAction: "",
  };
}
