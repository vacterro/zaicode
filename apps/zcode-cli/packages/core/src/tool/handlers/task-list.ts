import {
  TASK_LIST_TOOL_NAME,
  TaskListInputJsonSchema,
  TaskListInputSchema,
  TaskListOutputJsonSchema,
  TaskListOutputSchema,
  type TaskListInput,
  type TaskListOutput,
} from "@zcode/contracts";
import { classifyRuntimeTaskHealth } from "../../runtime-task/hygiene.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const TASK_LIST_PROVIDER_DESCRIPTION = [
  "Lists the agent's own background tasks with health, age and verified liveness.",
  "Use before starting a replacement test to find obsolete attempts you own.",
  "Read-only: use TaskStop to stop a task.",
].join("\n");

const taskListHandler: ToolHandler = async (input, context) => {
  TaskListInputSchema.parse(input as TaskListInput);
  const registry = context.runtimeTaskRegistry;
  if (!registry) return { tasks: [] } satisfies TaskListOutput;
  const now = Date.now();
  const tasks = Object.values(registry.all())
    .filter((task) => task.status === "running" || task.status === "lost")
    .map((task) => ({
      task_id: task.taskId,
      status: task.status,
      health: classifyRuntimeTaskHealth(task, { now }),
      description: task.description,
      age_ms: Math.max(0, now - task.startedAt.getTime()),
      last_confirmed_at: task.lastConfirmedAt ?? null,
      pid: task.pid ?? null,
      output_file: task.outputFile ?? null,
    }))
    .sort((left, right) => left.task_id.localeCompare(right.task_id));
  return { tasks } satisfies TaskListOutput;
};

export const taskListToolEntry: ToolEntry = {
  capability: "List owned background tasks and their health",
  metadata: {
    name: TASK_LIST_TOOL_NAME,
    description: TASK_LIST_PROVIDER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 10_000,
    maxOutputBytes: 50_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: taskListHandler,
  inputSchema: TaskListInputJsonSchema,
  outputSchema: TaskListOutputJsonSchema,
  runtimeInputSchema: TaskListInputSchema,
  runtimeOutputSchema: TaskListOutputSchema,
  permission: {
    permission: "taskOutput",
    reason: "TaskList reads this agent's background task registry",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 50_000,
    maxModelBytes: 50_000,
    strategy: "truncate",
    preview: { maxBytes: 50_000, direction: "head" },
  },
  timeout: { defaultMs: 10_000, maxMs: 10_000, allowCallOverride: false },
  cancellation: {
    supported: false,
    cleanup: "none",
    userVisibleMessage: "TaskList is read-only",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
