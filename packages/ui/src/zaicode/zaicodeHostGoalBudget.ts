/**
 * Renderer projection of the Host-owned goal budget ledger (T-661 §12).
 *
 * The multiday campaign budget used to belong to `localStorage`, which means the
 * renderer owned the operator's only protection against an unbounded campaign.
 * The desktop Host now owns the durable record; this module is the renderer side
 * of that contract:
 *
 *   hydrate  one read at startup fills the mirror from the Host
 *   read     the mirror when hydrated, the local cache otherwise
 *   write    local cache first (so a claim is never lost to a slow IPC), then
 *            the Host commit, whose refusal is reported instead of hidden
 *
 * Where no Host exists (web build, SSR, unit tests) every function degrades to
 * the local-only behaviour the renderer had before, never to a wider budget.
 */

import { logger } from "@/logger.js";
import type { ZaicodeHostGoalBudgetRecord } from "@zcode/shared";

export interface ZaicodeHostGoalBudgetBridge {
  readHostGoalBudget?(request: {
    intentIds: string[];
  }): Promise<{ records?: ZaicodeHostGoalBudgetRecord[] } | null>;
  writeHostGoalBudget?(request: {
    intentId: string;
    record: ZaicodeHostGoalBudgetRecord | null;
    allowReset?: boolean;
  }): Promise<{ record?: ZaicodeHostGoalBudgetRecord | null; keptDurable?: boolean } | null>;
}

function hostBudgetBridge(): ZaicodeHostGoalBudgetBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as { zcode?: ZaicodeHostGoalBudgetBridge }).zcode;
  if (!bridge) return null;
  return typeof bridge.readHostGoalBudget === "function" &&
    typeof bridge.writeHostGoalBudget === "function"
    ? bridge
    : null;
}

/** True only when the desktop Host really owns the durable ledger. */
export function zaicodeHostGoalBudgetAvailable(): boolean {
  return hostBudgetBridge() !== null;
}

/** The Host's durable records, keyed by intent. Null when no Host can be reached. */
const mirror = new Map<string, ZaicodeHostGoalBudgetRecord>();
let hydrated = false;
let hydration: Promise<boolean> | null = null;
/** A failed hydration is retried on a bounded cadence, never once per read. */
let retryAfterMs = 0;
const HYDRATION_RETRY_MS = 30_000;

function hydrate(force = false): Promise<boolean> {
  if (hydrated) return Promise.resolve(true);
  if (hydration) return hydration;
  if (!force && retryAfterMs > Date.now()) return Promise.resolve(false);
  const bridge = hostBudgetBridge();
  if (!bridge?.readHostGoalBudget) return Promise.resolve(false);
  hydration = (async () => {
    try {
      const result = await bridge.readHostGoalBudget!({ intentIds: [] });
      for (const record of result?.records ?? []) {
        if (!record || typeof record.intentId !== "string" || !record.intentId) continue;
        mirror.set(record.intentId, record);
      }
      hydrated = true;
      retryAfterMs = 0;
      return true;
    } catch (error) {
      retryAfterMs = Date.now() + HYDRATION_RETRY_MS;
      logger.warn("[zaicode] host goal budget could not be read; local accounting stands", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      hydration = null;
    }
  })();
  return hydration;
}

/**
 * Fill the mirror from the Host. Called implicitly by the first read; callers
 * that need the durable value in hand before they decide (a resumed campaign)
 * can await it.
 */
export function hydrateZaicodeHostGoalBudget(): Promise<boolean> {
  return hydrate();
}

/** True once the mirror reflects a successful Host read. */
export function zaicodeHostGoalBudgetHydrated(): boolean {
  return hydrated;
}

/**
 * The Host's record for one intent. Triggers the one-time hydration when the
 * Host is present, so a read after a reload converges on the durable value
 * without every caller having to await startup.
 */
export function zaicodeHostGoalBudgetMirror(intentId: string): ZaicodeHostGoalBudgetRecord | null {
  if (hostBudgetBridge()) void hydrate();
  return mirror.get(intentId) ?? null;
}

/**
 * Commit one campaign's accounting to the Host, if there is one.
 *
 * The local cache has already been written by the caller: this is the durable
 * half. A refusal (a smaller number without a declared reset) is logged with the
 * Host's code, because silently keeping two different budgets is exactly the
 * defect this module exists to remove.
 */
export async function writeZaicodeHostGoalBudget(
  intentId: string,
  record: ZaicodeHostGoalBudgetRecord | null,
  options: { allowReset?: boolean } = {},
): Promise<void> {
  if (!intentId) return;
  if (record) mirror.set(intentId, record);
  else mirror.delete(intentId);
  const bridge = hostBudgetBridge();
  if (!bridge?.writeHostGoalBudget) return;
  await (async () => {
    try {
      const result = await bridge.writeHostGoalBudget!({
        intentId,
        record,
        ...(options.allowReset === true ? { allowReset: true } : {}),
      });
      const durable = result?.record ?? null;
      if (durable) {
        // The Host keeps the conservative value (earliest start, highest spend),
        // so the mirror follows the authority rather than the request.
        mirror.set(intentId, durable);
      } else if (record === null) {
        mirror.delete(intentId);
      }
    } catch (error) {
      // A refusal means the durable value is the authority and this renderer's
      // number is not. Re-read instead of leaving the optimistic mirror entry in
      // place: an optimistic record that survived a refusal would report a
      // budget the Host never granted.
      logger.warn("[zaicode] host goal budget write was refused; re-reading the durable value", {
        intentId,
        error: error instanceof Error ? error.message : String(error),
      });
      hydrated = false;
      mirror.delete(intentId);
      await hydrate(true);
    }
  })();
}

/** Test seam: forget both the mirror and the hydration state. */
export function resetZaicodeHostGoalBudgetForTest(): void {
  mirror.clear();
  hydrated = false;
  hydration = null;
  retryAfterMs = 0;
}
