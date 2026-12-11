/**
 * The A3 parent campaign's strategy escalation ladder (T-686 / QUALITY MAX §9).
 *
 * The defect this replaces: two full audit iterations that ended on exactly the
 * same open set parked the project in NO_PROGRESS and ended supervision. That is
 * the right refusal of a blind third identical audit -- and the wrong answer to
 * a repeated defect. A defect that survived one repair attempt is a signal to
 * supervise DIFFERENTLY (narrower reproduction, root cause, decomposition), not
 * a reason to abandon the engineering goal.
 *
 * The ladder is deliberately small and deterministic: the Host, not a model,
 * decides which level runs next, and every level states what makes it materially
 * different from the one before it. Level 0 is the ordinary corrective handoff
 * that already ran; the levels above it are the admissible alternatives. When
 * the ladder is exhausted the project parks in NO_PROGRESS with the reason
 * "escalation strategies exhausted" -- a justified terminal condition rather
 * than the first repetition.
 */

export const ZAICODE_AUDIT_STRATEGY_MAX_LEVEL = 3;

/**
 * How many fresh verified attempts an executor that closed its layer WITHOUT
 * moving the audited bytes may cost. Two is the same bounded shape the rest of
 * this codebase uses: one recovery, and one confirmation that the closure
 * really did not land, before the project parks with that exact reason.
 */
export const ZAICODE_AUDIT_NO_CHANGE_RECOVERY_LIMIT = 2;

/** One recorded rung, kept so a restart resumes the same strategy history. */
export interface ZaicodeAuditStrategyStep {
  level: number;
  at: string;
  /** The open-finding fingerprint the escalation answered. */
  findingFingerprint: string;
  /** The directive the escalated iteration carried. */
  directive: string;
}

/**
 * The directive for a level, or "" for level 0 (ordinary corrective handoff).
 *
 * Each text is addressed to the auditor -- it changes what evidence the next
 * verification must produce -- and it names the previous failure explicitly, so
 * the iteration is not a reworded repetition of the one that just failed.
 */
export function zaicodeAuditStrategyDirective(level: number): string {
  if (level === 1) {
    return [
      "ESCALATION LEVEL 1 -- NARROWER REPRODUCTION.",
      "The previous corrective handoff did not remove these findings. Before restating anything,",
      "reproduce the exact failing behaviour: run the check the finding names, quote the command",
      "and its real output, and state the smallest input that shows the defect. A finding you",
      "cannot reproduce must be reclassified or dropped with the reason, never copied forward.",
    ].join("\n");
  }
  if (level === 2) {
    return [
      "ESCALATION LEVEL 2 -- CHALLENGE THE PREVIOUS REPAIR.",
      "A repair was dispatched and the defect survived it. Read the previous handoff and the",
      "executor's claimed change, then inspect the ROOT CAUSE the repair assumed: is the",
      "implementation wrong, is the fix in the wrong layer, or did the executor close work",
      "without changing the bytes? Name the exact assumption that failed and the evidence",
      "that disproves it. Do not restate the first finding in new words.",
    ].join("\n");
  }
  if (level === 3) {
    return [
      "ESCALATION LEVEL 3 -- DECOMPOSE AND CHANGE STRATEGY.",
      "Two materially different attempts left the same findings. Decompose the failing",
      "requirement into independently verifiable sub-tasks that can each be proved fixed,",
      "and propose an ALTERNATIVE implementation strategy (different layer, different data",
      "flow, or an explicit no-change resolution when the defect is diagnostic or evidence-",
      "only). A further identical repair instruction is not an acceptable deliverable.",
    ].join("\n");
  }
  return "";
}

/** What the service records when it decides to escalate instead of stopping. */
export interface ZaicodeAuditStrategyEscalation {
  level: number;
  directive: string;
}

/**
 * Choose the next rung for a project whose open set just repeated.
 *
 * Pure and durable: the level lives on the project, so two Hosts (or a restart)
 * cannot both "escalate" from the same state into different levels. Returns null
 * when the ladder is exhausted and the caller must park honestly.
 */
export function zaicodeAuditStrategyNextStep(input: {
  currentLevel: number | null | undefined;
  findingFingerprint: string;
  at: string;
}): ZaicodeAuditStrategyEscalation | null {
  const current = Number.isInteger(input.currentLevel) ? (input.currentLevel as number) : 0;
  const next = current + 1;
  if (next > ZAICODE_AUDIT_STRATEGY_MAX_LEVEL) return null;
  return { level: next, directive: zaicodeAuditStrategyDirective(next) };
}

/**
 * The directive for a recovery iteration opened because the executor closed its
 * layer without moving the source.
 *
 * This is deliberately a distinct text, not level 1: the question here is not
 * "reproduce the defect" but "prove the claimed repair never happened, and say
 * what the executor must actually change". The iteration is still a normal
 * verified audit -- it may only conclude from bytes and commands.
 */
export function zaicodeAuditNoSourceChangeDirective(input: {
  layerRel: string;
  auditedSourceIdentity: string;
}): string {
  return [
    "RECOVERY -- EXECUTOR CLOSED WITHOUT MOVING THE SOURCE.",
    `${input.layerRel} was closed while the tree still sat at ${input.auditedSourceIdentity}.`,
    "Assertion of completion is not evidence of a change. Verify explicitly:",
    "- did the source move at all (git diff against the audited revision)?",
    "- if it did not, which required fix is still unimplemented, and what exact edit does it need?",
    "- if the correct resolution needs no source change, name the independent evidence that proves it,",
    "  and file that as the finding's resolution instead of demanding an artificial edit.",
    "Report the no-change outcome as evidence, not as an assumption.",
  ].join("\n");
}
