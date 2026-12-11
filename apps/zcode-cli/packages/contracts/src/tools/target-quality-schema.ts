import { z } from "zod";
import {
  ZAICODE_QUALITY_LEVELS,
  ZAICODE_QUALITY_OBLIGATIONS,
  ZAICODE_QUALITY_OBLIGATION_STATUSES,
} from "@zcode/shared";
import { GoalCompletionDispositionSchema } from "./goal-completion-disposition.js";

/**
 * T-650 / SAIHANDOFF MODE 2 §7-8: strict quality-gate contract attached to a
 * goal completion verification verdict.
 */
export const GoalCompletionQualitySchema = z
  .object({
    level: z.enum(ZAICODE_QUALITY_LEVELS),
    obligations: z
      .array(
        z
          .object({
            id: z.enum(ZAICODE_QUALITY_OBLIGATIONS),
            evidence: z.string().min(1),
            status: z.enum(ZAICODE_QUALITY_OBLIGATION_STATUSES).optional(),
            justification: z.string().min(1).optional(),
            evidenceId: z.string().min(1).optional(),
            evidenceKind: z.string().min(1).optional(),
            artifactPath: z.string().min(1).optional(),
            artifactDigest: z.string().min(1).optional(),
            executionId: z.string().min(1).optional(),
            producerId: z.string().min(1).optional(),
            sourceFingerprint: z.string().min(1).optional(),
            goalId: z.string().min(1).optional(),
            result: z.enum(["PASS", "FAIL", "APPROVED", "REJECTED", "NOT_APPLICABLE"]).optional(),
            exitCode: z.number().int().optional(),
            recordedAt: z.string().optional(),
            requirementIds: z.array(z.string().min(1)).optional(),
          })
          .strict(),
      )
      .max(16),
    sourceFingerprint: z.string().min(1).optional(),
    escalationStep: z.string().min(1).optional(),
    strategyExhausted: z.boolean().optional(),
    missingObligations: z.array(z.enum(ZAICODE_QUALITY_OBLIGATIONS)).optional(),
    protocolDisposition: GoalCompletionDispositionSchema.optional(),
    reviewDisposition: GoalCompletionDispositionSchema.optional(),
  })
  .strict();
