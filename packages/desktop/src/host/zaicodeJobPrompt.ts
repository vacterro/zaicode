import { isZaicodeRawCommand, zaicodeJobTaskText } from "@zcode/shared";

/** 任务正文 = agent 指令 + 分隔线 + 任务标题与指令；不在队列层改写 agent 人格。 */
export function buildZaicodeJobPrompt(input: {
  jobId: string;
  jobTitle: string;
  jobInstructions: string;
  agentInstructions: string;
  /** Delegation or helper paragraph (T-10), appended after the task. */
  delegationSection?: string;
}): string {
  // SRC-038 hit and go: an empty task runs `/goal cc all`; a slash command or a bare SAIPEN
  // shortcut goes alone and first -- behind a persona paragraph it would be plain prose, and
  // the SAIPEN operator template would file it as a new ticket.
  const task = zaicodeJobTaskText(input.jobInstructions);
  if (isZaicodeRawCommand(task)) return task;
  const sections = [input.agentInstructions.trim()];
  sections.push("---");
  sections.push(`ZAICODE task ${input.jobId}: ${input.jobTitle}`.trim());
  sections.push(task);
  if (input.delegationSection) sections.push(input.delegationSection.trim());
  return sections.filter((section) => section.length > 0).join("\n\n");
}

/**
 * T52: the prompt that continues an interrupted run in its own session. The session already holds
 * the task and what was done, so the model is told to check before it acts: nothing is done twice.
 * Raw commands have no durable goal generation on the job row. Automatic replay is held.
 */
export function buildZaicodeJobContinuationPrompt(input: {
  jobId: string;
  jobTitle: string;
  jobInstructions: string;
  delegationSection?: string;
}): string {
  const task = zaicodeJobTaskText(input.jobInstructions);
  if (isZaicodeRawCommand(task)) throw new Error(RAW_REPLAY_HOLD);
  return [
    `ZAICODE task ${input.jobId}: ${input.jobTitle}`.trim(),
    "The previous run of this task stopped before it finished: the app closed, the worker stopped " +
      "or its model ran out. Continue from where it stopped. First check what this session and the " +
      "files already show as done, do not repeat finished steps, then finish the task and verify it.",
    `The task, for reference:\n${task}`,
    input.delegationSection?.trim() ?? "",
  ]
    .filter((section) => section.length > 0)
    .join("\n\n");
}

export const RAW_REPLAY_HOLD = "Raw command recovery held: original goal generation unavailable";
