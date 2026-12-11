import type { BackgroundExecutionSnapshot } from "@zcode/contracts";
import {
  findSupersededRuntimeTaskIds,
  shouldHostCleanRuntimeTask,
  type RuntimeTaskHealthInput,
} from "../../runtime-task/hygiene.js";
import type { RuntimeTaskSnapshot } from "../../runtime-task/registry.js";
import type { AgentRuntimeInternal } from "../internal.js";

export interface HostBackgroundCleanupResult {
  candidates: string[];
  stopped: string[];
  failed: string[];
}

/**
 * T-633: per-task process evidence for the periodic sweep. Facts come from the
 * execution port that OWNS the process (it already tracks the pid and the
 * lifecycle), never from a second OS scanner and never from a shared value
 * applied to every task. A task without a port-owned process, or a failed
 * probe, stays `unknown` — unknown is not permission to terminate.
 */
async function probeTaskProcessExistence(
  runtime: AgentRuntimeInternal,
  task: RuntimeTaskSnapshot,
): Promise<RuntimeTaskHealthInput["processExistence"]> {
  if (task.type !== "local_bash") return undefined;
  const port = runtime.executionPort;
  if (typeof port?.getBackgroundTask !== "function") return undefined;
  try {
    const snapshot: BackgroundExecutionSnapshot | undefined = await port.getBackgroundTask(
      task.taskId,
    );
    if (!snapshot) return undefined;
    return snapshot.status === "running" ? "alive" : "exited";
  } catch {
    return undefined;
  }
}

/**
 * T-633: a cancellation acknowledgement is not proof the owned process tree
 * exited. Only the owning port's terminal observation settles a stop; anything
 * else stays a failure so the task keeps its TERMINATION_UNCONFIRMED state.
 */
async function confirmTaskSettlement(
  runtime: AgentRuntimeInternal,
  task: RuntimeTaskSnapshot,
): Promise<boolean> {
  if (task.type !== "local_bash") {
    // Non-port tasks are settled by their own owner (subagent/workflow completion
    // already wrote a terminal status); there is no external tree to confirm.
    return true;
  }
  const port = runtime.executionPort;
  if (typeof port?.getBackgroundTask !== "function") return false;
  try {
    const snapshot = await port.getBackgroundTask(task.taskId);
    return snapshot !== undefined && snapshot.status !== "running";
  } catch {
    return false;
  }
}

/**
 * Host-owned reconciliation: no inference call and no synthetic operator turn.
 * Only registry facts that classify as superseded or confirmed orphan are
 * eligible; protected, useful long-running and unverified work stays visible.
 * Each task is classified with its own port observation (T-633).
 */
export async function reconcileHostBackgroundTasks(
  this: AgentRuntimeInternal,
  input: RuntimeTaskHealthInput = {},
): Promise<HostBackgroundCleanupResult> {
  const result: HostBackgroundCleanupResult = { candidates: [], stopped: [], failed: [] };
  const tasks = Object.values(this.runtimeTaskRegistry.all());
  const superseded = findSupersededRuntimeTaskIds(tasks);
  for (const task of tasks) {
    const decision: RuntimeTaskHealthInput = {
      ...input,
      superseded: input.superseded || superseded.has(task.taskId),
    };
    const processExistence = await probeTaskProcessExistence(this, task);
    if (processExistence !== undefined) decision.processExistence = processExistence;
    if (!shouldHostCleanRuntimeTask(task, decision)) continue;
    result.candidates.push(task.taskId);
    const stop = await this.stopBackgroundTask(task.taskId, {
      traceContext: task.traceContext ?? this.rootTraceContext,
    });
    if (!stop.ok) {
      result.failed.push(task.taskId);
      continue;
    }
    (await confirmTaskSettlement(this, task) ? result.stopped : result.failed).push(task.taskId);
  }
  return result;
}
