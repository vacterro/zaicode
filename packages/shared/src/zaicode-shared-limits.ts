/**
 * ZAICODE's read-only view of machine-wide subscription quotas (T-371).
 *
 * LIMISAW is the one producer: it polls the vendors, writes
 * `%LOCALAPPDATA%\SAI\Limits\snapshot.json` (schema `sai.limits/snapshot/1`)
 * once per sweep, and every consumer only reads that document. This module is
 * the serializable shape the desktop main process sends to the renderer.
 * Pure: no fs, no electron, no vendor calls.
 */

/** Vendors the compact ZAICODE indicator shows. Others stay in SAITULS. */
export const ZAICODE_SHARED_LIMITS_PROVIDERS = ["commandcode", "opencode-go"] as const;
export type ZaicodeSharedLimitsProviderId = (typeof ZAICODE_SHARED_LIMITS_PROVIDERS)[number];

export interface ZaicodeSharedLimitsWindow {
  readonly key: string;
  readonly label: string;
  readonly group: string;
  /** percent LEFT, 0..100; null when the producer has no reading */
  readonly remainingPercent: number | null;
  readonly available: boolean;
  readonly resetEpoch: number | null;
  readonly gatedBy: string | null;
}

export interface ZaicodeSharedLimitsAccount {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly name: string;
  /** the plan the provider itself stated; "" when it stated none */
  readonly plan: string;
  /** stable, non-secret identity (provider account id or key digest) */
  readonly stableId: string;
  /** typed producer status: OK / STALE / AUTH_REQUIRED / RATE_LIMITED / UNAVAILABLE / UNSUPPORTED / ERROR */
  readonly status: string;
  readonly ok: boolean;
  readonly carried: boolean;
  readonly error: string;
  readonly carriedNote: string;
  /** true only when the provider confirmed an identity; a local name is never one */
  readonly verifiedIdentity: boolean;
  readonly windows: readonly ZaicodeSharedLimitsWindow[];
}

export type ZaicodeSharedLimitsRead =
  | {
      readonly state: "ok";
      readonly checkedAtEpoch: number | null;
      readonly producerVersion: string;
      readonly accounts: readonly ZaicodeSharedLimitsAccount[];
    }
  | { readonly state: "absent" }
  | { readonly state: "invalid"; readonly detail: string };
