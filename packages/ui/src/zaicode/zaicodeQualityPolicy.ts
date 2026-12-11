import {
  authorizedElapsedMsForHours,
  deriveZaicodeQualityContinuationBudget,
  resolveZaicodeQualityPolicy,
  type ResolvedZaicodeQualityPolicy,
} from "@zcode/shared";
import { useZaicodeUiPrefs } from "./zaicodeUiPrefs.js";

/**
 * T-650 / MODE-2 §12: the renderer's view of the ONE unified quality policy.
 *
 * Host, runtime, renderer, Settings and continuation supervisor all resolve
 * through `resolveZaicodeQualityPolicy`: substantive engineering defaults to
 * QUALITY_MAX (72h), ordinary questions stay FAST, and explicit narrowest
 * overrides (task > session > project > global) always win.
 */
export function zaicodeEffectiveQualityPolicyFor(
  projectKey: string,
  sessionId?: string | null,
  taskKey?: string | null,
  objective?: string | null,
): ResolvedZaicodeQualityPolicy {
  const policy = useZaicodeUiPrefs.getState().qualityPolicy;
  return resolveZaicodeQualityPolicy({
    policy,
    projectKey,
    sessionId,
    taskKey: taskKey ?? sessionId ?? null,
    ...(objective !== undefined ? { objective } : {}),
  });
}

/**
 * The continuation safety allowance for this project/session.
 *
 * `undefined` for lightweight FAST questions (keeps legacy 20 ceiling).
 * Higher levels derive a safety ceiling from the campaign budget hours while
 * elapsed-time enforcement stays owned by `zaicodeGoalAuthorizedElapsedMsFor`.
 */
export function zaicodeGoalContinuationLimitFor(
  projectKey: string,
  sessionId?: string | null,
  taskKey?: string | null,
  objective?: string | null,
): number | undefined {
  const resolved = zaicodeEffectiveQualityPolicyFor(projectKey, sessionId, taskKey, objective);
  if (resolved.level === "FAST") return undefined;
  return deriveZaicodeQualityContinuationBudget({ hours: resolved.budgetHours });
}

/** Genuine authorized elapsed-time budget envelope (ms) for this campaign. */
export function zaicodeGoalAuthorizedElapsedMsFor(
  projectKey: string,
  sessionId?: string | null,
  taskKey?: string | null,
  objective?: string | null,
): number | undefined {
  const resolved = zaicodeEffectiveQualityPolicyFor(projectKey, sessionId, taskKey, objective);
  if (resolved.level === "FAST") return undefined;
  return authorizedElapsedMsForHours(resolved.budgetHours);
}
