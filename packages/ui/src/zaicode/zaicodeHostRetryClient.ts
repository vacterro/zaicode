/**
 * Renderer projection of the Host-owned retry scheduler (SRC-372/T-520 P0-D).
 *
 * The chat AutoRetry used to arm `window.setTimeout` itself, so a hidden,
 * minimized or reloaded window owned the decision of when the retry happens and
 * Chromium's background throttling could stretch or drop it. When the desktop
 * Host offers the retry scheduler this module reports the failure, waits for the
 * Host's due event and claims it before dispatching; the renderer keeps only the
 * supported hostless timer for web/SSR/unit-test runtimes.
 */

import { logger } from "@/logger.js";
import type {
  ZaicodeHostRetryEpisode,
  ZaicodeHostRetryFailureKind,
  ZaicodeHostRetryScheduleResult,
} from "@zcode/shared";

export interface ZaicodeHostRetryBridge {
  reportHostRetryFailure?(report: {
    projectKey: string;
    sessionId: string;
    commandId: string;
    reason: string;
    failureKind: ZaicodeHostRetryFailureKind;
    retryAfterMs?: number;
    baseDelayMs?: number;
  }): Promise<ZaicodeHostRetryScheduleResult>;
  claimHostRetryEpisode?(request: { episodeId: string }): Promise<ZaicodeHostRetryEpisode>;
  settleHostRetryEpisode?(request: { episodeId: string }): Promise<ZaicodeHostRetryEpisode>;
  cancelHostRetryEpisode?(request: { episodeId: string }): Promise<ZaicodeHostRetryEpisode>;
  onHostRetryDue?(callback: (episode: ZaicodeHostRetryEpisode) => void): () => void;
}

function hostRetryBridge(): ZaicodeHostRetryBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as { zcode?: ZaicodeHostRetryBridge }).zcode;
  if (!bridge || typeof bridge.onHostRetryDue !== "function") return null;
  return typeof bridge.reportHostRetryFailure === "function" ? bridge : null;
}

/** True only when the desktop Host really owns retry deadlines. */
export function zaicodeHostRetrySchedulingAvailable(): boolean {
  const bridge = hostRetryBridge();
  return Boolean(bridge?.reportHostRetryFailure && bridge.claimHostRetryEpisode);
}

/** Stable Host episode identity for one failed episode of one session. */
export function zaicodeHostRetryEpisodeId(
  projectKey: string,
  sessionId: string,
  commandId: string,
): string {
  return `${projectKey}\u0000${sessionId}\u0000${commandId}`;
}

/** Reports the failure; the returned deadline is the Host's, not the renderer's. */
export async function reportZaicodeHostRetryFailure(report: {
  projectKey: string;
  sessionId: string;
  commandId: string;
  reason: string;
  failureKind: ZaicodeHostRetryFailureKind;
  retryAfterMs?: number;
  baseDelayMs?: number;
}): Promise<ZaicodeHostRetryScheduleResult | null> {
  const bridge = hostRetryBridge();
  if (!bridge?.reportHostRetryFailure) return null;
  try {
    return await bridge.reportHostRetryFailure(report);
  } catch (error) {
    logger.warn("[zaicode] host retry scheduling failed", {
      sessionId: report.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Subscribes to Host due events; returns a disposer. */
export function subscribeZaicodeHostRetryDue(
  handler: (episode: ZaicodeHostRetryEpisode) => void,
): () => void {
  const bridge = hostRetryBridge();
  if (!bridge?.onHostRetryDue) return () => {};
  return bridge.onHostRetryDue(handler);
}

/** Claims a due episode; false means another window got it or it is not due. */
export async function claimZaicodeHostRetryEpisode(episodeId: string): Promise<boolean> {
  const bridge = hostRetryBridge();
  if (!bridge?.claimHostRetryEpisode) return false;
  try {
    await bridge.claimHostRetryEpisode({ episodeId });
    return true;
  } catch (error) {
    logger.info?.("[zaicode] host retry claim refused", {
      episodeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export async function settleZaicodeHostRetryEpisode(episodeId: string): Promise<void> {
  const bridge = hostRetryBridge();
  if (!bridge?.settleHostRetryEpisode) return;
  try {
    await bridge.settleHostRetryEpisode({ episodeId });
  } catch {
    // the Host owns the terminal decision; a refused settle is not fatal here
  }
}

export async function cancelZaicodeHostRetryEpisode(episodeId: string): Promise<void> {
  const bridge = hostRetryBridge();
  if (!bridge?.cancelHostRetryEpisode) return;
  try {
    await bridge.cancelHostRetryEpisode({ episodeId });
  } catch (error) {
    logger.warn("[zaicode] host retry cancel failed", {
      episodeId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
