import { create } from "zustand";
import { useZaicodeAutoGoal, zaicodeAutoGoalEnabled } from "./zaicodeAutoGoal.js";
import {
  clearZaicodeAutoRetryStoppedForSession,
  isZaicodeAutoRetryStoppedForSession,
  resetZaicodeAutoRetryAttempt,
} from "./zaicodeAutoRetry.js";
import { planZaicodeReplayRecovery } from "./zaicodeReplayRecovery.js";
import { useZaicodeRetryLedger, zaicodeEffectiveAutoRetryFor, zaicodeRetryDelayMs } from "./zaicodeRetryPolicy.js";
import { clearZaicodeInvalidRequestFailure } from "./zaicodeRetrySafety.js";
import type { ZaicodeSessionBrief } from "./zaicodeSessionBrief.js";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";

export type ZaicodeRecoveryHold = "stopped" | "auto-retry-off" | "crash-resume-off" | "cut-too-old";

const HOUR_MS = 3_600_000;

/**
 * Which of the operator's switches keeps the background host off this session, or null.
 *
 * The retry watch asked them on every sweep. When one supervisor took over its work (T-505) the
 * question stayed behind: with Auto Retry off the window said "nothing retries by itself" while a
 * failed turn was sent again fifteen seconds later, and a session a crash had cut off weeks ago
 * was continued in spite of "only within N hours".
 *
 * An open goal in a project with Auto Goal on answers to that switch and not to the crash ones,
 * as `zaicodeGoalOwnsCrashResume` has it.
 */
export function zaicodeRecoveryHold(
  brief: ZaicodeSessionBrief,
  now = Date.now(),
): ZaicodeRecoveryHold | null {
  if (brief.manuallyStopped || isZaicodeAutoRetryStoppedForSession(brief.sessionId)) return "stopped";
  if (!zaicodeEffectiveAutoRetryFor(brief.projectKey, brief.sessionId).enabled) return "auto-retry-off";
  if (brief.failed) return null;
  const goalOwns =
    brief.goalStatus === "active" &&
    Boolean(brief.goalObjective?.trim()) &&
    zaicodeAutoGoalEnabled(useZaicodeAutoGoal.getState(), brief.projectKey);
  if (goalOwns) return null;
  const { resumeAfterCrash, resumeAfterCrashHours } = useZaicodeUiPrefs.getState();
  if (!resumeAfterCrash) return "crash-resume-off";
  return now - brief.updatedAt > resumeAfterCrashHours * HOUR_MS ? "cut-too-old" : null;
}

/**
 * When the next automatic step for a recoverable session is due.
 *
 * Sending the same request to the same model again waits the interval the operator set, as an open
 * chat does. A corrected request or another model is a different question and need not wait.
 */
export function zaicodeRecoveryDueAt(brief: ZaicodeSessionBrief): number {
  if (brief.failed) {
    const action = planZaicodeReplayRecovery(brief)?.action;
    if (action === "repair" || action === "switch-route") return brief.updatedAt;
  }
  const endedAt = brief.failed ? (brief.failure?.at ?? brief.updatedAt) : brief.updatedAt;
  return endedAt + zaicodeRetryDelayMs(useZaicodeUiPrefs.getState().autoRetryIntervalSec);
}

/**
 * Failed episodes no connected model could take over: session -> the episode's `updatedAt`.
 * The sweep looks again every time, so a model connected later is used by itself; until then
 * the window must say what it waits for instead of promising a retry.
 */
export const useZaicodeNoRoute = create<{ episodes: Readonly<Record<string, number>> }>(() => ({
  episodes: {},
}));

export function noteZaicodeNoRoute(sessionId: string, updatedAt: number): void {
  const { episodes } = useZaicodeNoRoute.getState();
  if (episodes[sessionId] !== updatedAt) {
    useZaicodeNoRoute.setState({ episodes: { ...episodes, [sessionId]: updatedAt } });
  }
}

export function clearZaicodeNoRoute(sessionId: string): void {
  const { episodes } = useZaicodeNoRoute.getState();
  if (!(sessionId in episodes)) return;
  const { [sessionId]: _gone, ...rest } = episodes;
  useZaicodeNoRoute.setState({ episodes: rest });
}

export function isZaicodeNoRoute(sessionId: string, updatedAt: number): boolean {
  return useZaicodeNoRoute.getState().episodes[sessionId] === updatedAt;
}

/**
 * The routes that refused this session's request since its last clean end. A refusal is about the
 * request, so going back to a route that gave one only earns it again: two models that both refuse
 * it used to hand the session to each other on every sweep.
 */
const refusedRoutes = new Map<string, Set<string>>();

export function noteZaicodeRouteRefused(sessionId: string, providerId: string, modelId: string): void {
  const routes = refusedRoutes.get(sessionId) ?? new Set<string>();
  routes.add(`${providerId}/${modelId}`);
  refusedRoutes.set(sessionId, routes);
}

export function withoutZaicodeRefusedRoutes<
  V extends { providers?: readonly { providerId: string; models: readonly { modelId: string }[] }[] },
>(view: V, sessionId: string): V {
  const routes = refusedRoutes.get(sessionId);
  if (!routes || !view.providers) return view;
  return {
    ...view,
    providers: view.providers.map((provider) => ({
      ...provider,
      models: provider.models.filter((model) => !routes.has(`${provider.providerId}/${model.modelId}`)),
    })),
  };
}

/**
 * A clean end pays the session's debts. Attempts, the spent repair and the missing route belong
 * to the failure they were counted for; without this ten passing faults in a month used up the
 * budget of a hidden session for good. A run that started retires the operator's earlier Stop.
 */
export function forgetSettledZaicodeFailures(briefs: readonly ZaicodeSessionBrief[]): void {
  const { pending, clear } = useZaicodeRetryLedger.getState();
  for (const brief of briefs) {
    const waits = !brief.running && (brief.failed || brief.interrupted || brief.crashCut);
    if (!waits && pending[brief.sessionId]?.source === "background") clear(brief.sessionId);
    if (brief.failed) continue;
    if (brief.running) clearZaicodeAutoRetryStoppedForSession(brief.sessionId);
    if (brief.running || brief.waiting || brief.interrupted || brief.crashCut) continue;
    resetZaicodeAutoRetryAttempt(brief.sessionId);
    clearZaicodeInvalidRequestFailure(brief.sessionId);
    clearZaicodeNoRoute(brief.sessionId);
    refusedRoutes.delete(brief.sessionId);
  }
}
