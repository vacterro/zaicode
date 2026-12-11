/**
 * Completion-stage classification (T-596 / SRC-439 R005).
 *
 * A turned-in message, a ticket checkbox, and a verified goal are different
 * facts. This module keeps them distinct and refuses to promote a claim to a
 * verified stage without the objective evidence that stage requires. It is
 * pure data logic: no dispatch, no writes, no authority of its own.
 */

import {
  ZAICODE_DIRECTOR_COMPLETION_STAGES,
  type ZaicodeCompletionStage,
} from "@zcode/shared";

/** Evidence a stage claim must carry before it can be accepted. */
/** Work types that may legitimately complete without changing source. */
export type DirectorWorkType =
  | "IMPLEMENTATION_WORK"
  | "AUDIT_ONLY"
  | "DOCUMENTATION"
  | "CONFIGURATION"
  | "NO_CHANGE_VERIFICATION"
  | "BUG_INVALIDATED"
  | "EXTERNAL_DEPENDENCY";

const NO_DELTA_WORK_TYPES = new Set<DirectorWorkType>([
  "AUDIT_ONLY",
  "DOCUMENTATION",
  "CONFIGURATION",
  "NO_CHANGE_VERIFICATION",
  "BUG_INVALIDATED",
]);

export interface StageEvidence {
  /** Actual code delta exists in the project at the claimed source head. */
  codeDelta: boolean;
  /** Relevant tests passed in the applicable runtime. */
  testsPassed: boolean;
  /** Build/artifact matches the claimed source head. */
  buildMatches: boolean;
  /** SAIPEN ticket is terminal with durable closure evidence. */
  ticketTerminal: boolean;
  /** Independent audit accepted the verified state. */
  auditAccepted: boolean;
  /** T-597: completion rules differ by work type. Defaults to implementation. */
  workType?: DirectorWorkType;
}

/** What an executor (or the model) claimed, before any verification. */
export interface StageClaim {
  stage: ZaicodeCompletionStage;
  evidence: StageEvidence;
}

const STAGE_REQUIREMENTS: Readonly<Record<ZaicodeCompletionStage, readonly (keyof StageEvidence)[]>> = {
  TURN_COMPLETED: [],
  TASK_COMPLETED: ["codeDelta"],
  TICKET_COMPLETED: ["codeDelta", "testsPassed", "ticketTerminal"],
  GOAL_CLAIMED_COMPLETE: ["codeDelta", "testsPassed", "ticketTerminal"],
  GOAL_VERIFIED_COMPLETE: ["codeDelta", "testsPassed", "buildMatches", "ticketTerminal"],
  AUDIT_ACCEPTED: ["codeDelta", "testsPassed", "buildMatches", "ticketTerminal", "auditAccepted"],
  PROJECT_ACCEPTED: ["codeDelta", "testsPassed", "buildMatches", "ticketTerminal", "auditAccepted"],
};

/** True when the claim's evidence satisfies the requirements of its stage. */
export function stageEvidenceSufficient(claim: StageClaim): boolean {
  return STAGE_REQUIREMENTS[claim.stage].every((key) => {
    if (key === "codeDelta") {
      return (
        claim.evidence.codeDelta ||
        NO_DELTA_WORK_TYPES.has(claim.evidence.workType ?? "IMPLEMENTATION_WORK")
      );
    }
    return claim.evidence[key];
  });
}

/**
 * The highest stage a claim is actually entitled to, given its evidence.
 * A GOAL_CLAIMED_COMPLETE claim with only a code delta is really only
 * TASK_COMPLETED. Never returns a stage above the one claimed.
 */
export function effectiveCompletionStage(claim: StageClaim): ZaicodeCompletionStage {
  if (stageEvidenceSufficient(claim)) return claim.stage;
  const claimIndex = ZAICODE_DIRECTOR_COMPLETION_STAGES.indexOf(claim.stage);
  for (let index = claimIndex - 1; index >= 0; index -= 1) {
    const candidate: ZaicodeCompletionStage | undefined = ZAICODE_DIRECTOR_COMPLETION_STAGES[index];
    if (candidate && stageEvidenceSufficient({ stage: candidate, evidence: claim.evidence })) {
      return candidate;
    }
  }
  return "TURN_COMPLETED";
}

/**
 * A DONE claim is only believable when the code delta and objective test
 * results exist. Presence of a ticket checkbox alone is never enough.
 */
export function isVerifiedDone(claim: StageClaim): boolean {
  const stage = effectiveCompletionStage(claim);
  return (
    (stage === "GOAL_VERIFIED_COMPLETE" ||
      stage === "AUDIT_ACCEPTED" ||
      stage === "PROJECT_ACCEPTED") &&
    // T-597: a no-delta work type is legitimate when every other objective
    // gate passed; implementation still requires a real source delta.
    (claim.evidence.codeDelta || NO_DELTA_WORK_TYPES.has(claim.evidence.workType ?? "IMPLEMENTATION_WORK")) &&
    claim.evidence.testsPassed
  );
}
