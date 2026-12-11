import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

export const TASK_LIST_TOOL_NAME = "TaskList";

export const TaskListInputSchema = z.object({}).strict();

export const TaskListTaskSchema = z.object({
  task_id: z.string(),
  status: z.string(),
  health: z.string(),
  description: z.string(),
  age_ms: z.number().nonnegative(),
  last_confirmed_at: z.number().nullable(),
  pid: z.number().nullable(),
  output_file: z.string().nullable(),
}).strict();

export const TaskListOutputSchema = z.object({ tasks: z.array(TaskListTaskSchema) }).strict();

export type TaskListInput = z.infer<typeof TaskListInputSchema>;
export type TaskListOutput = z.infer<typeof TaskListOutputSchema>;

export const TaskListInputJsonSchema = toToolJsonSchema(TaskListInputSchema);
export const TaskListOutputJsonSchema = toToolJsonSchema(TaskListOutputSchema);
