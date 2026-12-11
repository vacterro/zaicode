import type { ZCodeProtocolSessionRecord } from "./server-types.js";

export interface HostBackgroundHygieneResult {
  sessions: number;
  candidates: number;
  stopped: number;
  failed: number;
}

/**
 * Host tick owner. Reads only existing sessions and calls the runtime's
 * authority-preserving reconciliation; no inference turn and no synthetic
 * operator input is produced.
 */
export async function runHostBackgroundHygiene(
  sessions: ReadonlyMap<string, ZCodeProtocolSessionRecord>,
): Promise<HostBackgroundHygieneResult> {
  const result: HostBackgroundHygieneResult = { sessions: 0, candidates: 0, stopped: 0, failed: 0 };
  for (const [sessionId, record] of sessions) {
    const reconcile = (record.app.runtime as {
      reconcileHostBackgroundTasks?: () => Promise<{
        candidates: string[];
        stopped: string[];
        failed: string[];
      }>;
    }).reconcileHostBackgroundTasks;
    if (typeof reconcile !== "function") continue;
    result.sessions += 1;
    try {
      const settled = await reconcile.call(record.app.runtime);
      if (sessions.get(sessionId) !== record) continue;
      result.candidates += settled.candidates.length;
      result.stopped += settled.stopped.length;
      result.failed += settled.failed.length;
    } catch {
      // One runtime's failed reconciliation cannot block other sessions.
    }
  }
  return result;
}
