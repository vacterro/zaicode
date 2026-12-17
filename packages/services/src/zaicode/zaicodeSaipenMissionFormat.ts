/**
 * Types, operational disposition classifier, and compact context formatter for
 * canonical SAIPEN mission snapshots (Handoff §§2-3, §6).
 */

export interface SaipenMissionGuidanceItem {
  id: string;
  owner: string;
  guidance: string;
  matched_signals: number;
}

export interface SaipenMissionScopeConflict {
  ticket: string;
  owner: string;
  conflicting_ticket: string;
  requested_path: string;
  owned_path: string;
}

export interface SaipenMissionWriteOwnership {
  exclusive: boolean;
  conflict_count: number;
  conflicts: SaipenMissionScopeConflict[];
  owner_id: string;
  rejected_paths: string[];
}

export interface SaipenMissionCard {
  schema: number;
  project_root: string;
  ticket_id: string;
  phase: string;
  objective: string;
  verify: string;
  source_receipts: string[];
  write_scope: string[];
  write_ownership: SaipenMissionWriteOwnership;
  guidance: {
    selected: SaipenMissionGuidanceItem[];
    selected_count: number;
    catalog_count: number;
    selected_bytes: number;
    catalog_bytes: number;
    bytes_saved: number;
  };
  completion_proof: { tier: string; required_checks: string[] };
  toolchain_preflight: { ready: boolean; tools: Record<string, string | null>; missing: string[] };
}

export interface SaipenMissionAutonomy {
  verdict: string;
  reason: string;
  may_mutate: boolean;
  requires_human: boolean;
  stop_reason: string;
  next_command: string;
  classification: string | null;
  actionable: boolean;
  quiescent: boolean;
  phase: string | null;
  active_work: string | null;
  executable_work: string | null;
  next_action: string | null;
  last_event: string | null;
  state_blocker: string | null;
  lease_state: string | null;
  lease_generation: number | null;
  workable_work: string[];
  due_operator_actions: unknown[];
  operator_gates: unknown[];
  board_errors: string[];
  progress_verdict: string | null;
}

export interface SaipenMissionAuthority {
  execution_intent: string | null;
  continuation_authority: string | null;
  authority_source: string | null;
  authority_until: string | null;
  goal_ingress: string | null;
  saipen_home: string | null;
}

export interface SaipenMissionRuntimeIdentity {
  pythonPath: string;
  toolsDir: string;
  launcherPath: string;
  protocolVersion: string | null;
}

export interface SaipenMissionTelemetry {
  durationMs: number;
  payloadBytes: number;
  cacheHit: boolean;
}

export type SaipenTicketSectionState = "DONE" | "DOING" | "TODO" | "BLOCKED" | "UNKNOWN";

export interface ZaicodeSaipenMissionSnapshot {
  governed: boolean;
  ok: boolean;
  error?: string;
  projectIdentity: string | null;
  projectRoot: string;
  runtime: SaipenMissionRuntimeIdentity | null;
  missionCard: SaipenMissionCard | null;
  autonomy: SaipenMissionAutonomy | null;
  authority: SaipenMissionAuthority | null;
  ticketStates: Record<string, SaipenTicketSectionState>;
  /** SAIPEN 0.0.1 handoff inbox names (read-only; no competing scheduler). */
  inbox?: { pending: string[]; taken: string[] };
  /** SAIPEN 0.0.1 session brief from the project's SessionStart hook. */
  brief?: string | null;
  telemetry: SaipenMissionTelemetry;
}

export interface ReadSaipenMissionOptions {
  activeScopes?: Record<string, readonly string[]>;
  writePaths?: readonly string[];
  ownerId?: string | null;
  /**
   * SAIPEN 0.x: host sessions whose `active` tasks are this caller's own (the
   * Director's executor session), so it resumes them instead of waiting on itself.
   */
  ownSessions?: readonly string[];
  ticketIds?: readonly string[];
  maxGuidanceItems?: number;
  fresh?: boolean;
}

export type SaipenMissionOperationalDisposition =
  | { kind: "NOT_GOVERNED" }
  | { kind: "UNAVAILABLE"; reason: string }
  | { kind: "TERMINAL"; reason: string }
  | { kind: "BLOCKED"; blockerCode: string; reason: string; nextCommand: string; requiresHuman: boolean }
  | { kind: "AWAIT_WORKER"; reason: string; nextCommand: string }
  | {
      kind: "RUNNABLE";
      verdict: string;
      classification: string;
      ticketId: string | null;
      nextCommand: string;
      reason: string;
    };

export function classifySaipenMissionDisposition(
  snapshot: ZaicodeSaipenMissionSnapshot | null | undefined,
): SaipenMissionOperationalDisposition {
  if (!snapshot || !snapshot.governed) return { kind: "NOT_GOVERNED" };
  if (!snapshot.ok || !snapshot.autonomy) {
    return { kind: "UNAVAILABLE", reason: snapshot.error ?? "SAIPEN mission snapshot unavailable" };
  }
  const auto = snapshot.autonomy;
  if (auto.board_errors.length > 0) {
    return {
      kind: "BLOCKED",
      blockerCode: "SAIPEN_BOARD_ERROR",
      reason: `SAIPEN board errors: ${auto.board_errors.join("; ")}`,
      nextCommand: auto.next_command || "saipen json",
      requiresHuman: true,
    };
  }
  if (auto.verdict === "AWAIT_WORKER") {
    return {
      kind: "AWAIT_WORKER",
      reason: auto.reason || "SAIPEN reports an active healthy worker lease",
      nextCommand: auto.next_command || "saipen json",
    };
  }
  if (auto.verdict === "IDLE" || auto.quiescent) {
    return {
      kind: "TERMINAL",
      reason: auto.reason || "SAIPEN reports quiescent/idle project with no actionable work",
    };
  }
  if (
    auto.requires_human ||
    auto.verdict === "OPERATOR_ACTION_DUE" ||
    auto.verdict === "WAIT_EXTERNAL" ||
    auto.verdict === "AMBIGUOUS_AUTHORITY" ||
    auto.verdict === "NO_PROGRESS_LOOP" ||
    auto.verdict === "INCOMPLETE_DISCOVERY"
  ) {
    const blockerDetail =
      auto.state_blocker && auto.state_blocker.toLowerCase() !== "none"
        ? auto.state_blocker
        : auto.stop_reason || auto.reason || auto.verdict;
    return {
      kind: "BLOCKED",
      blockerCode: auto.verdict,
      reason: blockerDetail,
      nextCommand: auto.next_command || "saipen json",
      requiresHuman: auto.requires_human,
    };
  }
  if (
    auto.may_mutate &&
    auto.actionable &&
    (auto.verdict === "RUN_WORK" || auto.verdict === "ADOPT_WORKER" || auto.verdict === "REPLACE_WORKER")
  ) {
    const cardTid = snapshot.missionCard?.ticket_id;
    return {
      kind: "RUNNABLE",
      verdict: auto.verdict,
      classification: auto.classification ?? "ACTIVE_WORK",
      ticketId: cardTid && cardTid !== "none" ? cardTid : auto.active_work ?? auto.executable_work ?? null,
      nextCommand: auto.next_command || "saipen brief",
      reason: auto.reason || "SAIPEN reports authorized actionable work",
    };
  }
  return {
    kind: "BLOCKED",
    blockerCode:
      auto.classification && auto.classification !== "ACTIVE_WORK" && auto.classification !== "QUEUED_WORK"
        ? auto.classification
        : auto.verdict || "SAIPEN_NOT_RUNNABLE",
    reason: auto.stop_reason || auto.reason || `SAIPEN verdict ${auto.verdict} is not runnable`,
    nextCommand: auto.next_command || "saipen json",
    requiresHuman: auto.requires_human,
  };
}

export function saipenMissionInputKeyPart(
  saipenMission?: ZaicodeSaipenMissionSnapshot | null,
): unknown[] | null {
  if (!saipenMission?.governed) return null;
  return [
    saipenMission.ok,
    saipenMission.projectIdentity,
    saipenMission.missionCard?.ticket_id ?? null,
    saipenMission.missionCard?.phase ?? null,
    saipenMission.missionCard?.write_ownership.exclusive ?? null,
    saipenMission.missionCard?.write_scope ?? [],
    saipenMission.missionCard?.objective ?? null,
    saipenMission.missionCard?.verify ?? null,
    saipenMission.autonomy?.executable_work ?? null,
    saipenMission.autonomy?.workable_work ?? [],
    saipenMission.autonomy?.may_mutate ?? false,
    saipenMission.autonomy?.requires_human ?? false,
    saipenMission.autonomy?.verdict ?? null,
    saipenMission.autonomy?.classification ?? null,
    saipenMission.autonomy?.actionable ?? null,
    saipenMission.autonomy?.last_event ?? null,
    saipenMission.autonomy?.state_blocker ?? null,
  ];
}

export function hasSaipenMissionObjective(
  saipenMission?: ZaicodeSaipenMissionSnapshot | null,
): boolean {
  return Boolean(
    saipenMission?.governed &&
      saipenMission.ok &&
      (saipenMission.missionCard?.objective?.trim() ||
        classifySaipenMissionDisposition(saipenMission).kind === "RUNNABLE"),
  );
}

export function formatCompactSaipenMissionContext(
  snapshot: ZaicodeSaipenMissionSnapshot | null | undefined,
): string {
  if (!snapshot) return "SAIPEN mission card: none";
  if (!snapshot.governed) return "SAIPEN mission card: non-SAIPEN workspace";
  if (!snapshot.ok) return `SAIPEN mission card: UNAVAILABLE (${snapshot.error ?? "unknown error"})`;
  const card = snapshot.missionCard;
  const auto = snapshot.autonomy;
  const auth = snapshot.authority;
  const disp = classifySaipenMissionDisposition(snapshot);
  const lines: string[] = [
    `SAIPEN project identity: ${snapshot.projectIdentity ?? "unknown"} (protocol=${snapshot.runtime?.protocolVersion ?? "unknown"})`,
    ...(snapshot.brief ? [`SAIPEN session brief: ${snapshot.brief.slice(0, 4000)}`] : []),
    `SAIPEN disposition: ${disp.kind}${
      disp.kind === "RUNNABLE"
        ? ` [${disp.verdict}/${disp.classification}] next=${disp.nextCommand}`
        : disp.kind === "BLOCKED"
          ? ` [${disp.blockerCode}] ${disp.reason} (next=${disp.nextCommand})`
          : disp.kind === "TERMINAL" || disp.kind === "AWAIT_WORKER"
            ? ` (${disp.reason})`
            : ""
    }`,
  ];
  if (auto) {
    lines.push(
      `SAIPEN routing: phase=${auto.phase ?? "unknown"} | active=${auto.active_work ?? "none"} | nextAction=${auto.next_action ?? "none"} | workable=${auto.workable_work.length} | mayMutate=${String(auto.may_mutate)} | requiresHuman=${String(auto.requires_human)} | blocker=${auto.state_blocker ?? "none"}`,
    );
    if (auto.workable_work.length) {
      lines.push(`Dependency-ready tasks in working order: ${auto.workable_work.join(", ").slice(0, 800)}. Selected: ${auto.executable_work ?? "none"}.`);
    }
  }
  if (auth) {
    lines.push(
      `SAIPEN authority: intent=${auth.execution_intent ?? "none"} | continuation=${auth.continuation_authority ?? "none"} | source=${auth.authority_source ?? "none"} | until=${auth.authority_until ?? "none"}`,
    );
  }
  if (card) {
    lines.push(
      `SAIPEN mission card (schema=${card.schema}): ticket=${card.ticket_id} | objective=${card.objective.slice(0, 600) || "(none)"}`,
    );
    if (card.verify) lines.push(`SAIPEN verification requirement: ${card.verify.slice(0, 400)}`);
    if (card.source_receipts.length > 0) lines.push(`SAIPEN source receipts: ${card.source_receipts.join(", ")}`);
    lines.push(
      `SAIPEN write scope: ${card.write_scope.length > 0 ? card.write_scope.join(", ") : "(unscoped)"} | exclusive=${String(card.write_ownership.exclusive)} (conflicts=${card.write_ownership.conflict_count}, rejected=${card.write_ownership.rejected_paths.length})`,
    );
    lines.push(
      `SAIPEN completion proof: tier=${card.completion_proof.tier} | checks=${card.completion_proof.required_checks.join("; ")}`,
    );
    lines.push(
      `SAIPEN toolchain preflight: ready=${String(card.toolchain_preflight.ready)}${card.toolchain_preflight.missing.length > 0 ? ` missing=[${card.toolchain_preflight.missing.join(", ")}]` : ""}`,
    );
    if (card.guidance.selected.length > 0) {
      const compact = card.guidance.selected.map((i) => `[${i.id}] ${i.guidance}`).join(" | ");
      lines.push(
        `SAIPEN scoped guidance (${card.guidance.selected_count}/${card.guidance.catalog_count}, saved ${card.guidance.bytes_saved}B): ${compact}`,
      );
    }
  }
  return lines.join("\n");
}
