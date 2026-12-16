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
 *   task_order        -> workable_work ids, in SAIPEN's own working order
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
  /** Explicit 0.0.1 binary; otherwise resolved from SAIPEN0_HOME / ~/.saipen0. */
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

function missionCardFrom(snapshot: SaipenV1Snapshot, workspacePath: string): SaipenMissionCard {
  const goal = snapshot.goal;
  return {
    schema: 0,
    project_root: workspacePath,
    ticket_id: goal?.id ?? "none",
    phase: goal?.status ?? "none",
    objective: goal?.objective ?? "",
    verify: (goal?.acceptance ?? []).join("\n"),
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
 * Map one parsed snapshot to the autonomy block the Director's disposition
 * classifier consumes. The decisions come from `decideSaipenV1`, so the same
 * closed vocabulary the protocol reader uses is the one the Director files.
 */
export function saipen0AutonomyFrom(
  snapshot: SaipenV1Snapshot,
  decision: SaipenV1Decision = decideSaipenV1(snapshot),
): SaipenMissionAutonomy {
  const goal = snapshot.goal;
  const next = saipenV1Next(snapshot);
  const workable = [...snapshot.taskOrder];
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
    next_action: next || (workable[0] ? `task ${workable[0]}` : null),
    last_event: null,
    state_blocker: null,
    lease_state: null,
    lease_generation: null,
    workable_work: workable,
    due_operator_actions: [],
    operator_gates: [],
    board_errors: [],
    progress_verdict: null,
  };
  switch (decision.kind) {
    case "continuable":
      return {
        ...base,
        verdict: "RUN_WORK",
        classification: "ACTIVE_WORK",
        may_mutate: true,
        actionable: true,
        active_work: decision.goal,
        executable_work: workable[0] ?? decision.goal,
        reason: decision.next ? `checkpoint next: ${decision.next}` : "goal open and autonomous",
      };
    case "waiting":
      return {
        ...base,
        verdict: "WAIT_EXTERNAL",
        classification: "WAITING",
        reason: decision.reason || "the goal is blocked",
        stop_reason: decision.reason || "the goal is blocked",
        state_blocker: decision.reason || "the goal is blocked",
      };
    case "paused":
      return {
        ...base,
        verdict: "OPERATOR_ACTION_DUE",
        classification: "PAUSED",
        requires_human: true,
        reason: "the goal is paused (saipen goal pause)",
        stop_reason: "the goal is paused (saipen goal pause)",
      };
    case "done":
      return { ...base, verdict: "IDLE", classification: "DONE", quiescent: true, reason: "the goal is done" };
    case "no-goal":
      return { ...base, verdict: "IDLE", classification: "NO_GOAL", quiescent: true, reason: "no goal set in .saipen0" };
    case "absent":
    default:
      return {
        ...base,
        verdict: "IDLE",
        quiescent: true,
        reason: decision.kind === "absent" ? decision.reason ?? "SAIPEN 0.0.1 is not present" : "SAIPEN 0.0.1 is not present",
      };
  }
}

export function saipen0MissionSnapshotFrom(
  workspacePath: string,
  snapshot: SaipenV1Snapshot,
  options: { exe?: string | null; durationMs?: number; payloadBytes?: number } = {},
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
  return {
    governed: true,
    ok: true,
    projectIdentity: snapshot.root || workspacePath,
    projectRoot: workspacePath,
    runtime,
    missionCard: missionCardFrom(snapshot, workspacePath),
    autonomy: saipen0AutonomyFrom(snapshot, decision),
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
