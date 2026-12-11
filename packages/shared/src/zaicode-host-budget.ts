/**
 * ZAICODE Host-owned goal budget (T-661 / SAIHANDOFF MODE 2 §12).
 *
 * The multiday campaign budget used to live in renderer `localStorage`, so the
 * renderer owned the operator's protection against an unbounded goal: a second
 * window, a cleared profile, a disabled store or a renderer that simply wrote a
 * smaller number could hand the same objective a fresh 72-hour envelope. The
 * elapsed envelope, the continuation count and the no-progress counter are now
 * committed by the desktop Host, which outlives renderer navigation, renderer
 * disconnects and Host restarts.
 *
 * Two invariants that make this accounting trustworthy rather than decorative:
 *
 * - spend never decreases. A record with FEWER continuations than the durable
 *   one is refused unless the caller declares an operator reset (a fresh
 *   submission legitimately starts a new campaign at zero).
 * - a campaign start never moves forward. The earliest observed `startedAtMs`
 *   wins, so a later timestamp cannot silently renew a spent elapsed envelope.
 */

import { z } from "zod";

export interface ZaicodeHostGoalBudgetRecord {
  readonly intentId: string;
  /** Continuations already spent by this campaign. */
  readonly continuations: number;
  /** Epoch ms the authorized campaign started; durable across restarts. */
  readonly startedAtMs: number;
  readonly activeExecutionMs: number;
  readonly providerWaitMs: number;
  readonly tokensUsed: number;
  readonly noProgressCount: number;
  readonly updatedAt: number;
}

const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const zaicodeHostGoalBudgetRecordSchema = z.strictObject({
  intentId: z.string().min(1),
  continuations: countSchema,
  startedAtMs: countSchema,
  activeExecutionMs: countSchema,
  providerWaitMs: countSchema,
  tokensUsed: countSchema,
  noProgressCount: countSchema,
  updatedAt: countSchema,
});

export type ZaicodeHostGoalBudgetRecordInput = z.infer<typeof zaicodeHostGoalBudgetRecordSchema>;

export const zaicodeHostGoalBudgetFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  hostGeneration: z.string().min(1),
  records: z.array(zaicodeHostGoalBudgetRecordSchema),
});

export type ZaicodeHostGoalBudgetFile = z.infer<typeof zaicodeHostGoalBudgetFileSchema>;

/**
 * Read request. An empty `intentIds` asks for the whole durable ledger, which is
 * what a renderer hydrates from after a reload.
 */
export const zaicodeHostGoalBudgetReadRequestSchema = z.strictObject({
  intentIds: z.array(z.string().min(1)).max(2000),
});

export type ZaicodeHostGoalBudgetReadRequest = z.infer<
  typeof zaicodeHostGoalBudgetReadRequestSchema
>;

export const zaicodeHostGoalBudgetReadResultSchema = z.strictObject({
  records: z.array(zaicodeHostGoalBudgetRecordSchema),
});

export type ZaicodeHostGoalBudgetReadResult = z.infer<
  typeof zaicodeHostGoalBudgetReadResultSchema
>;

/**
 * Write request. `record: null` clears one intent's accounting, which only a
 * declared reset may do; `allowReset` is how the operator's fresh submission
 * differs from a renderer that lost track and wants a smaller number. The
 * intent is named by the request, so a clear never has to guess.
 */
export const zaicodeHostGoalBudgetWriteRequestSchema = z.strictObject({
  intentId: z.string().min(1),
  record: zaicodeHostGoalBudgetRecordSchema.nullable(),
  allowReset: z.boolean().optional(),
});

export type ZaicodeHostGoalBudgetWriteRequest = z.infer<
  typeof zaicodeHostGoalBudgetWriteRequestSchema
>;

export const zaicodeHostGoalBudgetWriteResultSchema = z.strictObject({
  record: zaicodeHostGoalBudgetRecordSchema.nullable(),
  /** Set when the durable state was kept instead of the requested one. */
  keptDurable: z.boolean(),
});

export type ZaicodeHostGoalBudgetWriteResult = z.infer<
  typeof zaicodeHostGoalBudgetWriteResultSchema
>;

/**
 * The conservative merge of two observations of the same campaign.
 *
 * Used when a renderer hydrates: its own cached copy and the Host record may
 * disagree after a crash, and the answer that cannot silently extend a campaign
 * is the more spent one with the earlier start.
 */
export function mergeZaicodeHostGoalBudgetRecord(
  left: ZaicodeHostGoalBudgetRecord,
  right: ZaicodeHostGoalBudgetRecord,
): ZaicodeHostGoalBudgetRecord {
  const starts = [left.startedAtMs, right.startedAtMs].filter((value) => value > 0);
  return {
    intentId: left.intentId,
    continuations: Math.max(left.continuations, right.continuations),
    startedAtMs: starts.length > 0 ? Math.min(...starts) : 0,
    activeExecutionMs: Math.max(left.activeExecutionMs, right.activeExecutionMs),
    providerWaitMs: Math.max(left.providerWaitMs, right.providerWaitMs),
    tokensUsed: Math.max(left.tokensUsed, right.tokensUsed),
    noProgressCount: Math.max(left.noProgressCount, right.noProgressCount),
    updatedAt: Math.max(left.updatedAt, right.updatedAt),
  };
}
