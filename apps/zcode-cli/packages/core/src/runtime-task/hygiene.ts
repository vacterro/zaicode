import { EXECUTION_LIVENESS_TTL_MS } from "@zcode/shared";
import type { RuntimeTaskSnapshot } from "./registry.js";

export type RuntimeTaskHealth =
  | "HEALTHY"
  | "LONG_RUNNING"
  | "WAITING_EXPECTED"
  | "PROGRESS_UNCONFIRMED"
  | "LIVENESS_UNCONFIRMED"
  | "STALL_SUSPECTED"
  | "RESOURCE_RUNAWAY_SUSPECTED"
  | "SUPERSEDED"
  | "ORPHAN_CONFIRMED"
  | "PROTECTED"
  | "TERMINATING"
  | "TERMINATION_UNCONFIRMED"
  | "SETTLEMENT_UNCONFIRMED"
  | "REAPED";

export interface RuntimeTaskHealthInput {
  now?: number;
  longRunningAfterMs?: number;
  superseded?: boolean;
  protected?: boolean;
  terminationRequested?: boolean;
  terminationUnconfirmed?: boolean;
  cpuPercent?: number;
  cpuRunawayPercent?: number;
  waitingExpected?: boolean;
  /**
   * Host-verified existence of the task's OWNED OS process tree. Unknown is not
   * exited: an expired timestamp alone never proves an orphan (T-629).
   */
  processExistence?: "alive" | "exited" | "unknown";
}

/** Registry statuses that CLAIM the task is over; settlement is a separate fact. */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "killed",
  "stopped",
]);

/**
 * Classifies one registry snapshot for resource hygiene. Telemetry is
 * diagnostic input only: a missing sample is not zero usage, and age alone
 * never authorizes termination.
 */
export function classifyRuntimeTaskHealth(
  task: RuntimeTaskSnapshot,
  input: RuntimeTaskHealthInput = {},
): RuntimeTaskHealth {
  const now = input.now ?? Date.now();
  if (input.terminationUnconfirmed || task.status === "lost") return "TERMINATION_UNCONFIRMED";
  if (input.terminationRequested) return "TERMINATING";
  if (TERMINAL_STATUSES.has(task.status)) {
    // T-629: a terminal registry status is a claim about the record, not proof
    // the owned OS tree is gone. Only a verified exit is REAPED; anything else
    // stays observable as an unsettled resource.
    return input.processExistence === "exited" ? "REAPED" : "SETTLEMENT_UNCONFIRMED";
  }
  // Operator protection outranks every cleanup-shaped label.
  if (input.protected) return "PROTECTED";
  // An explicitly expected wait is not drift. It never authorizes cleanup.
  if (input.waitingExpected) return "WAITING_EXPECTED";
  if (input.superseded) return "SUPERSEDED";
  if (typeof input.cpuPercent === "number" && input.cpuPercent >= (input.cpuRunawayPercent ?? 85)) {
    return "RESOURCE_RUNAWAY_SUSPECTED";
  }
  const confirmedAt = task.lastConfirmedAt ?? 0;
  if (!confirmedAt) return "PROGRESS_UNCONFIRMED";
  if (now - confirmedAt > EXECUTION_LIVENESS_TTL_MS) {
    // Expired telemetry is LIVENESS_UNCONFIRMED. ORPHAN_CONFIRMED additionally
    // requires the owned process to be verified gone. An internal timestamp
    // expiring is never permission to kill a process.
    return input.processExistence === "exited" ? "ORPHAN_CONFIRMED" : "LIVENESS_UNCONFIRMED";
  }
  if (now - task.startedAt.getTime() > (input.longRunningAfterMs ?? 10 * 60_000)) return "LONG_RUNNING";
  if (now - confirmedAt > EXECUTION_LIVENESS_TTL_MS / 2) return "STALL_SUSPECTED";
  return "HEALTHY";
}

export const HOST_CLEANABLE_HEALTH: ReadonlySet<RuntimeTaskHealth> = new Set([
  "SUPERSEDED",
  "ORPHAN_CONFIRMED",
]);

export function shouldHostCleanRuntimeTask(
  task: RuntimeTaskSnapshot,
  input: RuntimeTaskHealthInput = {},
): boolean {
  const health = classifyRuntimeTaskHealth(task, input);
  return HOST_CLEANABLE_HEALTH.has(health) && input.protected !== true;
}

/** Supersession is decided by explicit logical operation and attempt identity. */
export function findSupersededRuntimeTaskIds(
  tasks: readonly RuntimeTaskSnapshot[],
): ReadonlySet<string> {
  const latest = new Map<string, number>();
  for (const task of tasks) {
    if (!task.logicalOperationId || !task.attemptId || task.attemptSequence === undefined) continue;
    const current = latest.get(task.logicalOperationId) ?? -Infinity;
    if (task.attemptSequence > current) latest.set(task.logicalOperationId, task.attemptSequence);
  }
  const superseded = new Set<string>();
  for (const task of tasks) {
    if (!task.logicalOperationId || !task.attemptId || task.attemptSequence === undefined) continue;
    if (task.attemptSequence < (latest.get(task.logicalOperationId) ?? Infinity)) {
      superseded.add(task.taskId);
    }
  }
  return superseded;
}
