import type { ZaicodeAuditInteractionClass } from "./zaicode-audit-interaction-decision.js";

/**
 * One audit interaction a workflow policy resolved without a human.
 *
 * This is the durable form of a decision the guard took in the host. It exists
 * so that two questions can be answered after the process that took it is gone:
 * "was this interaction already resolved" (a cold restart replays it otherwise)
 * and "who decided this" (the answer must never read as a human approval).
 *
 * Every field is recorded by the host from trusted job metadata; none of it
 * comes from the model or from the question's prose.
 */
export interface ZaicodeAuditInteractionRecord {
  readonly interactionId: string;
  readonly jobId: string;
  readonly campaignId: string;
  readonly waveId: string;
  readonly classification: ZaicodeAuditInteractionClass;
  /**
   * The decider. Deliberately a single literal: the only entity that resolves an
   * audit interaction by itself is the workflow policy, and a record claiming
   * anything else would be making a claim nobody can back.
   */
  readonly decisionSource: "workflow_policy";
  /**
   * What actually happened. `continued_without_human_answer` is the runtime's
   * own no-answer semantics: no option was chosen and no approval was granted.
   */
  readonly resolution: "continued_without_human_answer";
  readonly timestamp: string;
  /** What the campaign was expected to do next when this was recorded. */
  readonly nextTransition: string;
}

/**
 * Closed vocabulary for why an audit produced a question instead of an answer.
 *
 * Kept beside the record because these are the failure modes the record has to
 * be able to describe. Nothing here is inferred: each value names evidence a
 * reader can go and look for.
 */
export type ZaicodeAuditInteractionFault =
  /** The tool was called with questions the runtime could not parse. */
  | "INVALID_QUESTION_SCHEMA"
  /** The interaction sat until the generic runtime deadline expired. */
  | "INTERACTION_TIMEOUT"
  /** The desktop renderer that would have shown the dialog was gone. */
  | "RENDERER_DISCONNECTED"
  /** The runtime reported a failed tool call rather than a question. */
  | "RUNTIME_TOOL_FAILURE"
  /** The worker running the wave ended before it could finish. */
  | "WORKER_INTERRUPTED"
  /** The wave completed but its report artifact is not on disk. */
  | "REPORT_NOT_WRITTEN"
  /** The report is on disk but failed the profile's own gate. */
  | "AUDIT_OUTPUT_INVALID";

export const ZAICODE_AUDIT_INTERACTION_FAULTS: readonly ZaicodeAuditInteractionFault[] = [
  "INVALID_QUESTION_SCHEMA",
  "INTERACTION_TIMEOUT",
  "RENDERER_DISCONNECTED",
  "RUNTIME_TOOL_FAILURE",
  "WORKER_INTERRUPTED",
  "REPORT_NOT_WRITTEN",
  "AUDIT_OUTPUT_INVALID",
];

export function isZaicodAuditInteractionRecord(value: unknown): value is ZaicodeAuditInteractionRecord {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ZaicodeAuditInteractionRecord>;
  return (
    typeof entry.interactionId === "string" &&
    entry.interactionId.length > 0 &&
    typeof entry.jobId === "string" &&
    typeof entry.campaignId === "string" &&
    typeof entry.waveId === "string" &&
    typeof entry.classification === "string" &&
    entry.decisionSource === "workflow_policy" &&
    entry.resolution === "continued_without_human_answer" &&
    typeof entry.timestamp === "string" &&
    typeof entry.nextTransition === "string"
  );
}
