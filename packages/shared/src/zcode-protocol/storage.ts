import { z } from "zod";
import { zcodeWorkspaceRefSchema } from "../zcode-protocol-legacy-types.js";

export const STORAGE_RETENTION_NEVER = 0;
export const MAX_STORAGE_RETENTION_MINUTES = 10 * 365 * 24 * 60;
/**
 * T-748 / MODE2-37 §7: automatic history deletion is OPT-IN.
 *
 * The previous default (auto cleanup on, 30-minute window) reaped any session
 * that merely stayed idle for half an hour — closing a runtime, closing to the
 * tray or leaving a project unattended was enough to lose its transcript. A
 * default must never be the reason conversation history disappears. The
 * operator's explicit retention preference (including a finite window) remains
 * authoritative, and explicit deletion is unaffected.
 */
export const DEFAULT_STORAGE_RETENTION_CONFIG = {
  autoCleanupEnabled: false,
  retentionMinutes: 0,
  scanIntervalMinutes: 5,
  allowManualCleanup: true,
};

const count = z.number().int().nonnegative();
export const zcodeStorageRetentionConfigSchema = z.object({
  autoCleanupEnabled: z.boolean(),
  retentionMinutes: count.max(MAX_STORAGE_RETENTION_MINUTES),
  scanIntervalMinutes: z.number().int().min(1).max(24 * 60),
  allowManualCleanup: z.boolean(),
}).strict();
export const zcodeStorageConfigUpdateSchema = zcodeStorageRetentionConfigSchema.partial();
export const zcodeStorageCleanupResultSchema = z.object({
  status: z.enum(["completed", "disabled", "skipped_active_work", "failed"]),
  // T-553: "skipped_active_work" alone merged three different truths into one
  // operator-facing status. The reason names the actual cause; it stays optional
  // so a result without one is still a valid pass result (older producers).
  reason: z.enum(["scan_in_progress", "disposed", "foreign_lease"]).optional(),
  deletedSessions: count,
  remainingEligible: count,
  remainingEligibleKnown: z.boolean().optional(),
  cursorPersisted: z.boolean().optional(),
  preservedActive: count,
  durationMs: z.number().nonnegative(),
  reclaimedBytes: count.optional(),
  error: z.string().optional(),
}).strict();
export const zcodeStorageOptimizeResultSchema = z.object({
  beforeBytes: count,
  afterBytes: count,
  reclaimedBytes: count,
  vacuumed: z.boolean(),
  walBusy: count,
  reason: z.enum(["active_work", "insufficient_space", "wal_busy"]).optional(),
}).strict().refine(value => value.reclaimedBytes <= Math.max(0, value.beforeBytes - value.afterBytes), {
  message: "Reclaimed bytes exceed the measured size difference",
});
export type StorageRetentionConfig = z.infer<typeof zcodeStorageRetentionConfigSchema>;
export const zcodeStorageCleanNowRequestSchema = z.object({
  /**
   * Explicit Clear All: delete idle sessions regardless of the retention
   * window. Eligibility still protects running work, pins, goals and queued
   * inputs.
   */
  purgeAllIdle: z.boolean().optional(),
}).strict();
export type StorageCleanNowRequest = z.infer<typeof zcodeStorageCleanNowRequestSchema>;
export const zcodeStorageOptimizeRequestSchema = z.object({
  /**
   * Explicit Clear All: compact even while a window still holds an idle
   * session. Running work itself was already stopped by the clear action.
   */
  force: z.boolean().optional(),
}).strict();
export type StorageOptimizeRequest = z.infer<typeof zcodeStorageOptimizeRequestSchema>;
export type StorageCleanupPassResult = z.infer<typeof zcodeStorageCleanupResultSchema>;
export type StorageOptimizeResult = z.infer<typeof zcodeStorageOptimizeResultSchema>;

const pinRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const zcodeStoragePinFactSchema = z.object({ pinned: z.boolean(), revision: pinRevision }).strict();
export const zcodeStoragePinStateSchema = z.union([
  zcodeStoragePinFactSchema,
  z.object({ pinned: z.null(), revision: z.literal(0) }).strict(),
]);
export const zcodeStoragePinTargetSchema = z.object({
  sessionId: z.string().trim().min(1),
  workspace: zcodeWorkspaceRefSchema,
}).strict();
export const zcodeStoragePinUpdateSchema = zcodeStoragePinTargetSchema.extend({
  pinned: z.boolean(),
  expectedRevision: pinRevision,
  importLegacy: z.literal(true).optional(),
}).strict().refine(value => !value.importLegacy || (value.pinned && value.expectedRevision === 0), {
  message: "Legacy import can only initialize positive protection",
});
export type StoragePinState = z.infer<typeof zcodeStoragePinStateSchema>;
export type StoragePinTarget = z.infer<typeof zcodeStoragePinTargetSchema>;
export type StoragePinUpdate = z.infer<typeof zcodeStoragePinUpdateSchema>;
