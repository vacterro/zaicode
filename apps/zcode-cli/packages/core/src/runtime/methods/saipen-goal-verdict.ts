import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GoalCompletionDisposition, goalCompletionEvidenceGap } from "../deps.js";
import type { GoalCompletionVerificationOutput } from "../deps.js";
import { readSaipenGoalEvidence, withGoalCompletionEvidence } from "./saipen-goal-evidence.js";
import { parseSaipenAutomation, projectionText, saipenContinuationAuthority } from "./saipen-goal-authority.js";
import type { SaipenAutomation } from "./saipen-goal-authority.js";

/**
 * ZAICODE: deterministic /goal verdict for SAIPEN workspaces.
 *
 * In a project with `.saipen/`, /goal means "finish every ticket that can be
 * finished without a human". The board is the ground truth, so the verifier
 * reads BOARD.md + STATE.md instead of asking a model to re-read the whole
 * transcript (which on a long SAIPEN session took minutes and, on any
 * provider hiccup, reported "Goal incomplete" without progress).
 *
 * Whether work is left is SAIPEN's own answer when it can give one (`saipen
 * status --json`: claimed / top workable ticket, closure) -- ZAICODE's System
 * Read Model (T-41) does not re-interpret the protocol. BOARD.md + STATE.md
 * are the fallback when the projection is unavailable, and still name the
 * BLOCKED tickets the autonomy push below looks at.
 *
 * Returns null when the workspace has no SAIPEN memory, or when the board is
 * clear but the objective is not a SAIPEN continuation (the model verifier
 * then judges that objective).
 *
 * SAIHANDOFF F-05 (Q5): the COMPLETE answer carries a receipt of the records the
 * decision read, and a completion claim whose receipt cannot be produced is
 * reported UNVERIFIED instead of complete -- see saipen-goal-evidence.ts.
 */

interface SaipenTicket {
  id: string;
  title: string;
  blocker?: string;
}

interface SaipenBoard {
  todo: SaipenTicket[];
  doing: SaipenTicket[];
  blocked: SaipenTicket[];
  done: number;
}

const IDLE_PHASES = new Set(["", "done", "idle", "none"]);

/** Objectives that mean "continue SAIPEN until the board is clear" (START sends `/goal cc all`). */
const SAIPEN_CONTINUATION_OBJECTIVE =
  /^(?:cc|сс|ccc|ссс|cc all|сс all|all|saipen(?: continue)?(?: all)?|continue(?: all)?|finish(?: all)?(?: tickets)?)[\s.!]*$/iu;

export function isSaipenContinuationObjective(objective: string): boolean {
  return SAIPEN_CONTINUATION_OBJECTIVE.test(objective.trim());
}

function frontMatterValue(content: string, key: string): string {
  const match = new RegExp(`^${key}:\\s*(?:"([^"]*)"|'([^']*)'|([^\\r\\n]*))`, "m").exec(content);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").trim();
}

export function parseSaipenBoardForGoal(content: string): SaipenBoard {
  const board: SaipenBoard = { todo: [], doing: [], blocked: [], done: 0 };
  let section = "";
  for (const line of content.split(/\r?\n/)) {
    const heading = /^## (\w+)/.exec(line);
    if (heading) {
      section = heading[1]!.toUpperCase();
      continue;
    }
    const ticket = /^- \[[ /x]\] (T-\d+)\s+(?:\[P\d\]\s+)?([^|]*)/.exec(line.trim());
    if (!ticket) continue;
    const blockerMatch = /\|\s*(?:blocker|blocked):\s*([^|]+)/i.exec(line);
    const blocker = blockerMatch ? blockerMatch[1]!.trim() : undefined;
    const entry: SaipenTicket = { id: ticket[1]!, title: ticket[2]!.trim(), blocker };
    const realBlocker = Boolean(blocker && !/^(?:none|-|n\/a|null)$/i.test(blocker));
    // A TODO ticket that carries a blocker is blocked, not actionable.
    if (section === "TODO" && realBlocker) board.blocked.push(entry);
    else if (section === "TODO") board.todo.push(entry);
    else if (section === "DOING") board.doing.push(entry);
    else if (section === "BLOCKED") board.blocked.push(entry);
    else if (section === "DONE") board.done += 1;
  }
  return board;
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
  // canonical SAIPEN machine markers for a human-only wait. These are the exact
  // codes the engine writes into BOARD `blocker:`; they were missing, so `cc all`
  // pushed operator/vendor tickets back to the agent as engineering choices.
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

function isHumanBlockedTicket(ticket: SaipenTicket, stateNextAction: string): boolean {
  const text = `${ticket.blocker ?? ""} ${ticket.title}`;
  if (isHumanOnlyBlocker(text)) return true;
  // A WAIT that names this ticket with a human-only reason keeps it blocked too.
  return new RegExp(`\\b${ticket.id}\\b`).test(stateNextAction) && isHumanOnlyBlocker(stateNextAction);
}

/**
 * Loop guard: the same blocker is pushed back to the agent at most this many
 * times per process. A ticket the agent still cannot move after that is
 * accepted as blocked, so a goal never spins forever on one wall.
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

/** The part of `saipen status --json` the verdict reads. */
export interface SaipenGoalProjection {
  phase: string;
  claimedTicket: string | null;
  topWorkableTicket: string | null;
  closureComplete: boolean | null;
  blocker: string | null;
  /** Revision and rule version the receipt cites; absent when the answer did not carry them. */
  projectIdentity?: string;
  protocolVersion?: string;
  head?: string;
  /**
   * T-309: SAIPEN's own continuation authority, from the `automation` block of the
   * SAME `saipen status --json` answer (SRC-021 R2/R3). Absent when that answer
   * predates the block, carries another schema version, or names a disposition
   * outside the closed set: authority ZAICODE does not have, so nothing is
   * inferred from it.
   */
  automation?: SaipenAutomation;
}

export function parseSaipenGoalProjection(output: string): SaipenGoalProjection | null {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(output.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || raw.ok === false || typeof raw.phase !== "string") return null;
  const automation = (raw.automation ?? {}) as Record<string, unknown>;
  const projectIdentity = projectionText(raw.project_identity);
  const protocolVersion = projectionText(raw.protocol_version);
  const head = projectionText(raw.head);
  const authority = parseSaipenAutomation(raw.automation);
  return {
    phase: raw.phase,
    claimedTicket: projectionText(raw.claimed_ticket),
    topWorkableTicket: projectionText(raw.top_workable_ticket),
    closureComplete: typeof automation.closure_complete === "boolean" ? automation.closure_complete : null,
    blocker: projectionText(raw.blocker),
    // Omitted rather than nulled: an older answer keeps the shape a caller already reads.
    ...(projectIdentity ? { projectIdentity } : {}),
    ...(protocolVersion ? { protocolVersion } : {}),
    ...(head ? { head } : {}),
    ...(authority ? { automation: authority } : {}),
  };
}

const PROJECTION_TIMEOUT_MS = 20_000;
const PROJECTION_MAX_BYTES = 4 * 1024 * 1024;
const UNSAFE_CMD_PATH = /["%\r\n]/;

/**
 * `saipen status --json` through the SAIPEN 8.x launcher in the home the operator
 * names in SAIPEN_HOME; null when unavailable. SAIPEN 8.x is retired: a
 * `saipen_home:` line in the project's old STATE.md binds nothing any more.
 */
export function readSaipenGoalProjection(workspaceRoot: string, _stateContent: string): Promise<SaipenGoalProjection | null> {
  const home = process.env.SAIPEN_HOME?.trim();
  if (!home) return Promise.resolve(null);
  const windows = process.platform === "win32";
  const launcher = join(home, "bin", windows ? "saipen.cmd" : "saipen");
  if (!existsSync(launcher)) return Promise.resolve(null);
  // cmd.exe runs the .cmd launcher with every path quoted whole; a path that could escape the quotes is refused.
  if (windows && (UNSAFE_CMD_PATH.test(launcher) || UNSAFE_CMD_PATH.test(workspaceRoot))) return Promise.resolve(null);
  const [file, args] = windows
    ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${launcher}" status --json --project-root "${workspaceRoot}""`]]
    : [launcher, ["status", "--json", "--project-root", workspaceRoot]];
  // Asynchronous on purpose: the agent process keeps serving its stdio protocol while SAIPEN answers (2-4 s).
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: workspaceRoot,
        encoding: "utf8",
        timeout: PROJECTION_TIMEOUT_MS,
        maxBuffer: PROJECTION_MAX_BYTES,
        windowsHide: true,
        windowsVerbatimArguments: windows,
      },
      (error, stdout) => resolve(error && !stdout ? null : parseSaipenGoalProjection(stdout)),
    );
  });
}

const DECIDE_YOURSELF =
  "Decide yourself: take the conventional engineering default, record it as a DEC line in LOG, implement it, close the ticket. Do not ask the operator; only credentials, payments, physical actions, destructive or legal steps need a human.";

/**
 * SAIHANDOFF F-05 (Q5): the verdict a SAIPEN workspace gets when its own evidence
 * cannot back a completion claim. It carries no next action, so the runtime neither
 * continues the goal nor files it as done: the goal stays open and the receipt says
 * what was missing.
 */
function unverifiedGoalCompletion(gap: string): GoalCompletionVerificationOutput {
  return {
    disposition: GoalCompletionDisposition.InvalidOrUnverified,
    passed: false,
    reason: `UNVERIFIED: ${gap}. The goal is not marked complete.`,
  };
}

export async function saipenGoalVerdict(input: {
  workspaceRoot: string;
  objective: string;
  /** The goal the verdict is about: the receipt binds the decision to it. */
  goalId?: string;
  /** Test seam: SAIPEN's projection (null = unavailable). Omitted = ask SAIPEN. */
  projection?: SaipenGoalProjection | null;
}): Promise<GoalCompletionVerificationOutput | null> {
  const memory = join(input.workspaceRoot, ".saipen");
  const boardPath = join(memory, "BOARD.md");
  const statePath = join(memory, "STATE.md");
  if (!existsSync(memory)) return null;
  const continuation = isSaipenContinuationObjective(input.objective);
  let board: SaipenBoard;
  let phase = "";
  let nextAction = "";
  let state = "";
  try {
    board = parseSaipenBoardForGoal(readFileSync(boardPath, "utf8"));
    state = readFileSync(statePath, "utf8");
    phase = frontMatterValue(state, "phase");
    nextAction = frontMatterValue(state, "next_action");
  } catch {
    // The memory is here but unreadable, so nothing about this workspace can be
    // checked. A continuation becomes UNVERIFIED -- never complete, and never handed
    // to a model that would have no board of its own to read either.
    return continuation
      ? unverifiedGoalCompletion("the SAIPEN board or state record could not be read")
      : null;
  }
  // Counted from the bytes just parsed, before SAIPEN's projection can clear the
  // board, so a reader recomputing them from the hashed bytes gets the same numbers.
  const boardCounts = {
    done: board.done,
    actionable: board.doing.length + board.todo.length,
    blockedIds: board.blocked.map((ticket) => ticket.id),
  };

  const projection = input.projection === undefined ? await readSaipenGoalProjection(input.workspaceRoot, state) : input.projection;
  const evidence = readSaipenGoalEvidence({
    workspaceRoot: input.workspaceRoot,
    goalId: input.goalId ?? null,
    objective: input.objective,
    projection: projection ?? null,
    board: boardCounts,
  });
  // T-309: SAIPEN's own authority answers FIRST. A projection that names claimed or
  // top-workable tickets while reporting an operator-required wait must not be read as
  // "open work": that reading is what turned one blocked decision into an unbounded
  // continuation loop. The suspension hands back no next action, so no turn is sent.
  const authority = saipenContinuationAuthority(projection ?? null, nextAction);
  if (authority.kind === "suspend") {
    return withGoalCompletionEvidence(
      {
        passed: false,
        reason: authority.reason,
        disposition: authority.disposition,
      },
      evidence,
    );
  }
  if (projection) {
    const open = projection.claimedTicket ?? projection.topWorkableTicket;
    if (open && projection.closureComplete !== true) {
      const title = [...board.doing, ...board.todo, ...board.blocked].find((ticket) => ticket.id === open)?.title ?? "";
      return withGoalCompletionEvidence(
        {
          passed: false,
          reason: `SAIPEN reports open work: ${open} (phase ${projection.phase}).`,
          nextAction: `cc — continue SAIPEN: ${open} ${title}`.trim().slice(0, 200),
          disposition: GoalCompletionDisposition.Continue,
        },
        evidence,
      );
    }
    // SAIPEN says nothing workable is left; the blocked-ticket handling below still applies.
    board = { ...board, doing: [], todo: [] };
    phase = "";
  }

  const actionable = [...board.doing, ...board.todo];
  const stateBusy = !IDLE_PHASES.has(phase.toLowerCase()) && !/^WAIT:/i.test(nextAction);
  if (actionable.length > 0 || stateBusy) {
    const next = actionable[0];
    // T-309: with no projection this is the only reading of SAIPEN there is, and it
    // cannot tell a long ticket from a wall. The bound is the identity of the WORK
    // itself -- ticket, blocker, how much is actionable, phase, next action -- never
    // elapsed time and never a retry count. It also excludes SAIPEN's event counter:
    // every automatic turn writes its own checkpoint, so a counter that a repeated
    // `cc` advances by itself would make each identical attempt look new and buy the
    // next one (T-557). Two turns that moved no board, phase or next action are the
    // same attempt repeated. A denied push suspends (parks) instead of falling
    // through to a completion claim the board contradicts.
    const identity = [
      input.workspaceRoot,
      next?.id ?? phase,
      next?.blocker ?? "",
      actionable.length,
      phase,
      nextAction,
    ].join("|");
    if (!takeAutonomousPush(identity)) {
      return withGoalCompletionEvidence(
        {
          passed: false,
          reason:
            `SAIPEN still reports ${actionable.length} actionable ticket(s) (${next?.id ?? `phase ${phase}`}) and its STATE has not changed across repeated identical continuation attempts. ` +
            "The goal is not complete and this session cannot move it: further identical attempts are suspended.",
          disposition: GoalCompletionDisposition.BlockedExternal,
        },
        evidence,
      );
    }
    return withGoalCompletionEvidence(
      {
        passed: false,
        reason: next
          ? `SAIPEN board still has ${actionable.length} actionable ticket(s) (${board.doing.length} doing, ${board.todo.length} todo).`
          : `SAIPEN STATE is in phase ${phase} (${nextAction || "work in progress"}).`,
        nextAction: next ? `cc — continue SAIPEN: ${next.id} ${next.title}`.slice(0, 200) : "cc — continue SAIPEN",
        disposition: GoalCompletionDisposition.Continue,
      },
      evidence,
    );
  }

  if (!continuation) return null;

  // Blocked tickets whose blocker is an engineering choice go back to the agent.
  const autonomousBlockers = board.blocked.filter((ticket) => !isHumanBlockedTicket(ticket, nextAction));
  for (const next of autonomousBlockers) {
    if (!takeAutonomousPush(`${input.workspaceRoot}|${next.id}|${next.blocker ?? ""}`)) continue;
    return withGoalCompletionEvidence(
      {
        passed: false,
        reason: `Ticket ${next.id} is BLOCKED on something the agent can resolve ("${(next.blocker || next.title).slice(0, 120)}"). ${DECIDE_YOURSELF}`,
        nextAction: `cc — unblock ${next.id} and resolve autonomously: make the standard engineering choice, implement missing files, and complete.`.slice(0, 200),
        disposition: GoalCompletionDisposition.Continue,
      },
      evidence,
    );
  }

  // A WAIT that is not a human-only need is also the agent's to resolve.
  if (/^WAIT:/i.test(nextAction) && !isHumanOnlyBlocker(nextAction)) {
    if (takeAutonomousPush(`${input.workspaceRoot}|WAIT|${nextAction}`)) {
      return withGoalCompletionEvidence(
        {
          passed: false,
          reason: `SAIPEN is waiting on "${nextAction.slice(0, 140)}", which needs no human. ${DECIDE_YOURSELF}`,
          nextAction: "cc — resolve the WAIT autonomously: decide, record the decision, continue the board.",
          disposition: GoalCompletionDisposition.Continue,
        },
        evidence,
      );
    }
  }

  const blocked = board.blocked.map((ticket) => ticket.id).join(", ");
  const humanBlocked = board.blocked.filter((ticket) => isHumanBlockedTicket(ticket, nextAction));
  // A WAIT that names a human need is the same remaining human dependency as a
  // BLOCKED ticket; a non-human WAIT was already handed back to the agent above.
  const humanWait = /^WAIT:/i.test(nextAction) && isHumanOnlyBlocker(nextAction);
  if (board.blocked.length > 0 || humanWait) {
    // SAIHANDOFF F-01 (Q1): autonomous exhaustion is NOT objective completion.
    // A board clear of human-free work whose only remainder is blocked on a human
    // used to answer passed: true, and the host then set the goal COMPLETE while the
    // blocker stood. Report the disposition, claim nothing, and hand no next action
    // back, so the goal stays open and resumable instead of being finished.
    const humanOnly = humanBlocked.length > 0 || humanWait;
    const remainder =
      board.blocked.length > 0
        ? `${board.blocked.length} ticket(s) (${blocked})`
        : `the operator decision SAIPEN is waiting on`;
    return withGoalCompletionEvidence(
      {
        disposition: humanOnly
          ? GoalCompletionDisposition.BlockedHuman
          : GoalCompletionDisposition.BlockedExternal,
        passed: false,
        reason: humanOnly
          ? `SAIPEN still needs a human for ${remainder} after ${board.done} done; the goal is not complete.`
          : `SAIPEN still has ${remainder} this session cannot resolve after ${board.done} done; the goal is not complete and its remainder is outside the session.`,
      },
      evidence,
    );
  }

  // SAIHANDOFF F-05 (Q5): the completion claim is the one answer that has to be
  // checkable, so it is the one answer that needs the receipt. Without the records
  // behind it the verdict is UNVERIFIED: the goal stays open and nothing is filed
  // as done, instead of a sentence asserting a state no reader can reconstruct.
  const gap = evidence
    ? goalCompletionEvidenceGap(evidence)
    : "the SAIPEN board or log record could not be read";
  if (gap) return withGoalCompletionEvidence(unverifiedGoalCompletion(gap), evidence);

  return withGoalCompletionEvidence(
    {
      disposition: GoalCompletionDisposition.Complete,
      passed: true,
      reason: `SAIPEN board clear: ${board.done} done, nothing left.`,
      nextAction: "",
    },
    evidence,
  );
}
