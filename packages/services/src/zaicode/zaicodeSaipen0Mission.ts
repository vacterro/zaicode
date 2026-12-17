/**
 * SAIPEN 0.0.1 Director adapter: one `saipen json` snapshot (schema
 * `saipen.v1`) mapped onto the mission snapshot the Director already reads.
 *
 * The 8.x Director bridge asked a Python engine for a mission card; 0.0.1
 * keeps the same facts in one document. This module only translates:
 *
 *   goal + checkpoint -> mission card (objective, id, verify, checks)
 *   goal.status/auto  -> the autonomy verdict the Director classifies
 *   tasks             -> ticket states (todo/active/blocked/done)
 *   tasks + order     -> workable_work: only tasks actionable now, by SAIPEN's
 *                        own rules (dependencies, ownership, blocks), in its order
 *   inbox             -> the pending count the UI may show
 *
 * It schedules nothing: the Director decides, SAIPEN only reports. SAIPEN is
 * optional -- no binary or no store is an honest `governed: false` / `ok: false`
 * with the reason, never an error the Director has to wait on.
 */
import type {
  SaipenMissionAuthority,
  SaipenMissionAutonomy,
  SaipenMissionCard,
  SaipenMissionRuntimeIdentity,
  SaipenTicketSectionState,
  ZaicodeSaipenMissionSnapshot,
} from "./zaicodeSaipenMissionFormat.js";
import {
  decideSaipenV1,
  readSaipenV1,
  saipenV1Next,
  SAIPEN_V1_SCHEMA,
  type SaipenV1Decision,
  type SaipenV1Snapshot,
  type SaipenV1Task,
} from "./zaicodeSaipenV1.js";

export interface Saipen0MissionDeps {
  /** Explicit 0.0.1 binary; otherwise resolveSaipen0Executable (SAIPEN0_HOME, ~/.saipen0 where it exists, else ~/.saipen). */
  exe?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Test hook: replace the `<exe> json` process call. */
  run?: (exe: string, args: string[], cwd: string) => Promise<string>;
}

/** SAIPEN task status -> the ticket section state the Director vocabulary uses. */
export function saipenV1TicketState(task: Pick<SaipenV1Task, "status">): SaipenTicketSectionState {
  switch (task.status) {
    case "done":
      return "DONE";
    case "active":
      return "DOING";
    case "blocked":
      return "BLOCKED";
    case "todo":
      return "TODO";
    default:
      return "UNKNOWN";
  }
}

export function saipenV1TicketStates(snapshot: SaipenV1Snapshot): Record<string, SaipenTicketSectionState> {
  const states: Record<string, SaipenTicketSectionState> = {};
  for (const task of snapshot.tasks) {
    if (task.id) states[task.id] = saipenV1TicketState(task);
  }
  return states;
}

/**
 * The card names the work the Director would run: the goal while it is not
 * done; after it (or without one) the first actionable registered task, so a
 * done goal's id and objective never label work that belongs to a task.
 */
function missionCardFrom(
  snapshot: SaipenV1Snapshot,
  workspacePath: string,
  autonomy: SaipenMissionAutonomy,
): SaipenMissionCard {
  const goal = snapshot.goal;
  // 被阻塞的目标不能冒充已就绪的独立任务，否则审批和租约都会指向错误的工作。
  const goalLive = goal !== null && goal.status !== "done" &&
    !(goal.status === "blocked" && autonomy.actionable && autonomy.executable_work);
  const task =
    !goalLive && autonomy.executable_work
      ? snapshot.tasks.find((t) => t.id === autonomy.executable_work) ?? null
      : null;
  return {
    schema: 0,
    project_root: workspacePath,
    ticket_id: goalLive ? goal.id : task?.id ?? "none",
    phase: goal?.status ?? "none",
    objective: goalLive ? goal.objective : task ? `${task.id}: ${task.title}` : "",
    verify: (goalLive ? goal.acceptance : task?.accept ?? []).join("\n"),
    source_receipts: [],
    write_scope: [],
    write_ownership: {
      exclusive: true,
      conflict_count: 0,
      conflicts: [],
      owner_id: "saipen.v1",
      rejected_paths: [],
    },
    guidance: {
      selected: [],
      selected_count: 0,
      catalog_count: 0,
      selected_bytes: 0,
      catalog_bytes: 0,
      bytes_saved: 0,
    },
    completion_proof: { tier: SAIPEN_V1_SCHEMA, required_checks: snapshot.checksConfigured },
    toolchain_preflight: { ready: true, tools: {}, missing: [] },
  };
}

function authorityFrom(snapshot: SaipenV1Snapshot): SaipenMissionAuthority {
  const goal = snapshot.goal;
  return {
    execution_intent: SAIPEN_V1_SCHEMA,
    continuation_authority: goal ? (goal.auto ? "autonomous" : "paused") : "none",
    authority_source: snapshot.root || null,
    authority_until: null,
    goal_ingress: null,
    saipen_home: null,
  };
}

/**
 * What the registered tasks leave for this host to do, by SAIPEN's own rules
 * (`task::actionable` / `task::waiting_on` in the SAIPEN 0.x registry):
 *
 * - a task waits while any task in its `after` is not done (an id that names
 *   no task counts as not done, so a hand-written typo keeps it waiting);
 * - a `todo` task whose dependencies are done is actionable;
 * - an `active` task belongs to the session that started it: it is
 *   actionable here only when unowned or owned by one of `ownSessions` (the
 *   Director's own executor session, so its work survives a model switch);
 *   owned by another session it is that session's work;
 * - `blocked` tasks wait on something outside reach and hold up nothing else.
 *
 * `task_order` is SAIPEN's working order, used for ordering only: it lists
 * every unfinished task, waiting and blocked ones included, so it is never
 * read as "executable" by itself.
 */
export interface Saipen0TaskAnalysis {
  /** Actionable now, in SAIPEN's working order. */
  ready: SaipenV1Task[];
  /** Active in another session. */
  ownedElsewhere: SaipenV1Task[];
  /** Explicitly blocked. */
  blocked: SaipenV1Task[];
  /** Unfinished, not blocked, but waiting on a dependency that is not done. */
  waiting: Array<{ task: SaipenV1Task; on: string[] }>;
}

export function saipen0TaskAnalysis(
  snapshot: Pick<SaipenV1Snapshot, "tasks" | "taskOrder">,
  ownSessions: readonly string[] = [],
): Saipen0TaskAnalysis {
  const done = new Set(snapshot.tasks.filter((t) => t.status === "done").map((t) => t.id));
  const position = new Map(snapshot.taskOrder.map((id, index) => [id, index]));
  const ordered = snapshot.tasks
    .filter((t) => t.id && t.status !== "done")
    .map((t, index) => ({ t, index }))
    .sort((a, b) => (position.get(a.t.id) ?? 1e9 + a.index) - (position.get(b.t.id) ?? 1e9 + b.index))
    .map(({ t }) => t);
  const own = new Set(ownSessions.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim()));
  const analysis: Saipen0TaskAnalysis = { ready: [], ownedElsewhere: [], blocked: [], waiting: [] };
  for (const task of ordered) {
    const on = [...new Set([...task.after, ...task.waitingOn])].filter((id) => !done.has(id));
    if (task.status === "blocked") {
      analysis.blocked.push(task);
    } else if (on.length > 0) {
      analysis.waiting.push({ task, on });
    } else if (task.status === "todo") {
      analysis.ready.push(task);
    } else if (task.status === "active") {
      const owner = task.session?.trim() ?? "";
      if (!owner || own.has(owner)) analysis.ready.push(task);
      else analysis.ownedElsewhere.push(task);
    }
    // Any other status is not a state this build schedules: it is left alone.
  }
  return analysis;
}

function taskList(tasks: readonly SaipenV1Task[]): string {
  return tasks.map((t) => t.id).join(", ");
}

/**
 * Map one parsed snapshot to the autonomy block the Director's disposition
 * classifier consumes. It judges the whole authorized project state, not the
 * goal alone (SAIHANDOFF ZAICODE COMPLETE REBIRTH, P1 Director false terminal):
 *
 * 1. An explicit pause (`saipen goal pause`: an unfinished goal with auto off,
 *    or a goal status this build does not know) stops everything: SAIPEN's
 *    own Stop hook does the same.
 * 2. An open autonomous goal is work.
 * 3. Otherwise (no goal, a done goal, a blocked goal) registered tasks that
 *    are actionable are work: a missing or completed goal never hides them,
 *    and a blocked goal or task never holds up independent ones.
 * 4. Nothing actionable but unfinished work remains: it is reported as what
 *    it waits for (another session, an external blocker, dependencies), never
 *    as terminal.
 * 5. Handoffs waiting in the inbox with nothing else to do: the operator's
 *    call. An inbox file is untrusted input, so it grants no execution
 *    authority by itself; an operator `cc` (the session hooks) or an open
 *    goal takes it in.
 * 6. Only a project with none of the above is idle (terminal), and then it
 *    reports no next action and no workable work.
 */
export function saipen0AutonomyFrom(
  snapshot: SaipenV1Snapshot,
  decisionIn: SaipenV1Decision = decideSaipenV1(snapshot),
  options: { ownSessions?: readonly string[] } = {},
): SaipenMissionAutonomy {
  let decision = decisionIn;
  const goal = snapshot.goal;
  const next = saipenV1Next(snapshot);
  const tasks = saipen0TaskAnalysis(snapshot, options.ownSessions);
  const readyIds = tasks.ready.map((t) => t.id);
  const pendingInbox = snapshot.inbox.pending.length;
  const base: SaipenMissionAutonomy = {
    verdict: "IDLE",
    reason: "",
    may_mutate: false,
    requires_human: false,
    stop_reason: "",
    next_command: "saipen brief",
    classification: null,
    actionable: false,
    quiescent: false,
    phase: goal?.status ?? null,
    active_work: null,
    executable_work: null,
    next_action: null,
    last_event: null,
    state_blocker: null,
    lease_state: null,
    lease_generation: null,
    workable_work: [],
    due_operator_actions: [],
    operator_gates: [],
    board_errors: [],
    progress_verdict: null,
  };
  if (decision.kind === "absent") {
    return {
      ...base,
      quiescent: true,
      reason: decision.reason ?? "SAIPEN 0.0.1 is not present",
    };
  }
  // SAIPEN's own rule: an unfinished goal with autonomy off (`saipen goal
  // pause`) stops all of the project's work, a blocked one included.
  if (decision.kind !== "paused" && goal && goal.status !== "done" && !goal.auto) {
    decision = { kind: "paused", goal: goal.id };
  }
  if (decision.kind === "paused") {
    const reason = goal && goal.status !== "open" && goal.status !== "done" && goal.status !== "blocked"
      ? `the goal has a status this build does not drive (${goal.status}): treated as paused`
      : "the goal is paused (saipen goal pause): no work continues until the operator resumes it";
    return {
      ...base,
      verdict: "OPERATOR_ACTION_DUE",
      classification: "PAUSED",
      requires_human: true,
      reason,
      stop_reason: reason,
      next_command: "saipen goal resume",
    };
  }
  const inboxNote = pendingInbox > 0 ? `; ${pendingInbox} handoff(s) waiting in the inbox` : "";
  if (decision.kind === "continuable") {
    const activeOwn = tasks.ready.find((t) => t.status === "active");
    return {
      ...base,
      verdict: "RUN_WORK",
      classification: "ACTIVE_WORK",
      may_mutate: true,
      actionable: true,
      active_work: decision.goal,
      executable_work: activeOwn?.id ?? readyIds[0] ?? decision.goal,
      next_action: next || (readyIds[0] ? `task ${readyIds[0]}` : `goal ${decision.goal}`),
      workable_work: readyIds,
      reason: (decision.next ? `checkpoint next: ${decision.next}` : "goal open and autonomous") + inboxNote,
    };
  }
  const goalNote =
    decision.kind === "waiting"
      ? `the goal is blocked (${decision.reason || "no reason given"})`
      : decision.kind === "done"
        ? "the goal is done"
        : "no goal is set";
  if (tasks.ready.length > 0) {
    const first = tasks.ready[0]!;
    return {
      ...base,
      verdict: "RUN_WORK",
      classification: first.status === "active" ? "ACTIVE_WORK" : "QUEUED_WORK",
      may_mutate: true,
      actionable: true,
      active_work: first.status === "active" ? first.id : null,
      executable_work: first.id,
      next_action: `task ${first.id}`,
      workable_work: readyIds,
      reason: `${goalNote}; registered task(s) actionable: ${taskList(tasks.ready)}${inboxNote}`,
    };
  }
  if (tasks.ownedElsewhere.length > 0) {
    const owners = tasks.ownedElsewhere.map((t) => `${t.id} (session ${t.session})`).join(", ");
    return {
      ...base,
      verdict: "AWAIT_WORKER",
      classification: "WAITING",
      reason: `${goalNote}; the remaining actionable work is active in another session: ${owners}${inboxNote}`,
      stop_reason: `work owned by another session: ${owners}`,
      next_command: "saipen task list",
    };
  }
  const blockers = [
    ...tasks.blocked.map((t) => `${t.id} blocked: ${t.blocked ?? "no reason given"}`),
    ...tasks.waiting.map((w) => `${w.task.id} waits for ${w.on.join(", ")}`),
    ...(decision.kind === "waiting" ? [goalNote] : []),
  ];
  if (blockers.length > 0) {
    const detail = blockers.join("; ");
    return {
      ...base,
      verdict: "WAIT_EXTERNAL",
      classification: "WAITING",
      reason: `nothing actionable: ${detail}${inboxNote}`,
      stop_reason: detail,
      state_blocker: detail,
      next_command: "saipen task list",
    };
  }
  if (pendingInbox > 0) {
    const names = snapshot.inbox.pending.join(", ");
    const reason =
      `${goalNote}; no registered work; ${pendingInbox} handoff(s) waiting in the inbox (${names}). ` +
      "An inbox file grants no execution authority by itself: the operator takes it in (`cc` in a session, or `saipen goal set`).";
    return {
      ...base,
      verdict: "OPERATOR_ACTION_DUE",
      classification: "INBOX_PENDING",
      requires_human: true,
      reason,
      stop_reason: reason,
      next_command: "saipen handoff list",
    };
  }
  return {
    ...base,
    verdict: "IDLE",
    classification: decision.kind === "done" ? "DONE" : "NO_GOAL",
    quiescent: true,
    reason: decision.kind === "done" ? "the goal is done and no registered work is left" : "no goal set and no registered work in the SAIPEN store",
  };
}

export function saipen0MissionSnapshotFrom(
  workspacePath: string,
  snapshot: SaipenV1Snapshot,
  options: { exe?: string | null; durationMs?: number; payloadBytes?: number; ownSessions?: readonly string[] } = {},
): ZaicodeSaipenMissionSnapshot {
  const runtime: SaipenMissionRuntimeIdentity = {
    pythonPath: "",
    toolsDir: "",
    launcherPath: options.exe ?? "",
    protocolVersion: snapshot.version || "0.0.1",
  };
  if (!snapshot.present) {
    return {
      governed: false,
      ok: true,
      projectIdentity: null,
      projectRoot: workspacePath,
      runtime: null,
      missionCard: null,
      autonomy: null,
      authority: null,
      ticketStates: {},
      telemetry: { durationMs: options.durationMs ?? 0, payloadBytes: options.payloadBytes ?? 0, cacheHit: false },
    };
  }
  const decision = decideSaipenV1(snapshot);
  const autonomy = saipen0AutonomyFrom(snapshot, decision, { ownSessions: options.ownSessions });
  return {
    governed: true,
    ok: true,
    projectIdentity: snapshot.root || workspacePath,
    projectRoot: workspacePath,
    runtime,
    missionCard: missionCardFrom(snapshot, workspacePath, autonomy),
    autonomy,
    authority: authorityFrom(snapshot),
    ticketStates: saipenV1TicketStates(snapshot),
    inbox: { pending: [...snapshot.inbox.pending], taken: [...snapshot.inbox.taken] },
    telemetry: { durationMs: options.durationMs ?? 0, payloadBytes: options.payloadBytes ?? 0, cacheHit: false },
  };
}

/**
 * Read `saipen json` in the project and map it. A missing binary, exit
 * failure or unparsable document is `ok: false` with the reason; it is never
 * dressed up as "no work".
 */
export async function readSaipen0MissionSnapshot(
  workspacePath: string,
  deps: Saipen0MissionDeps = {},
  options: { ownSessions?: readonly string[] } = {},
): Promise<ZaicodeSaipenMissionSnapshot> {
  const startedMs = Date.now();
  const read = await readSaipenV1(workspacePath, deps);
  const durationMs = Date.now() - startedMs;
  if (!read.snapshot) {
    return {
      governed: true,
      ok: false,
      error: read.reason ?? "SAIPEN 0.0.1 snapshot unavailable",
      projectIdentity: null,
      projectRoot: workspacePath,
      runtime: null,
      missionCard: null,
      autonomy: null,
      authority: null,
      ticketStates: {},
      telemetry: { durationMs, payloadBytes: 0, cacheHit: false },
    };
  }
  const mission = saipen0MissionSnapshotFrom(workspacePath, read.snapshot, {
    exe: deps.exe ?? null,
    durationMs,
    ownSessions: options.ownSessions,
  });
  if (read.decision.kind === "absent" && mission.governed) {
    return {
      governed: false,
      ok: true,
      projectIdentity: null,
      projectRoot: workspacePath,
      runtime: null,
      missionCard: null,
      autonomy: null,
      authority: null,
      ticketStates: {},
      telemetry: mission.telemetry,
    };
  }
  return mission;
}
