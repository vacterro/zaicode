/**
 * Composer Director controls (SRC: "Director here" + one-shot audit).
 *
 * Pure decision logic for the two strip buttons, so the click matrix is
 * unit-testable without mounting the chip:
 * - DIRECTOR: plain click toggles supervision for THIS session's project
 *   (start when none is live, stop the live one).
 * - AUDIT 1x: a single audit + repair round (BOUNDED 1). Plain click queues
 *   it behind the session's current turn -- work never stops; Ctrl+click
 *   requests the earliest safe workspace boundary.
 *
 * SAIHANDOFF §6: when saved Director preferences exist, the composer inherits their model, budgets,
 * fallback, custom instructions, project criteria -- instead of silently
 * substituting defaults. A shortcut must not broaden resource authority:
 * UNTIL_CLEAN stays a quality objective, not unlimited-spend permission.
 */

import { cloneZaicodeDirectorConfig, type ZaicodeDirectorConfig } from "@zcode/shared";
import { buildDirectorConfig, type DirectorForm, type DirectorProject } from "./director/directorConfig.js";

export type DirectorComposerClick =
  | { action: "start-supervision" }
  | { action: "stop-supervision" }
  | { action: "start-oneshot" }
  | { action: "queue-oneshot" };

/** The full click matrix for the two composer Director buttons. */
export function resolveDirectorComposerClick(input: {
  button: "supervision" | "oneshot";
  supervisionLive: boolean;
  sessionWorking: boolean;
  ctrlKey: boolean;
}): DirectorComposerClick {
  if (input.button === "supervision") {
    return input.supervisionLive
      ? { action: "stop-supervision" }
      : { action: "start-supervision" };
  }
  // Ctrl asks the Host to check the safe boundary immediately.
  if (input.ctrlKey || !input.sessionWorking) return { action: "start-oneshot" };
  return { action: "queue-oneshot" };
}

/**
 * SAIHANDOFF §4 stop scope. A campaign-wide stop is correct only when the
 * campaign's whole scope IS this project; a multi-project campaign gets a
 * project-local detach so sibling projects keep their supervision.
 */
export type DirectorComposerStop =
  | { scope: "campaign-stop"; autopilotId: string }
  | { scope: "project-detach"; autopilotId: string };

export function resolveDirectorComposerStop(input: {
  campaignProjectCount: number;
  autopilotId: string;
}): DirectorComposerStop {
  return input.campaignProjectCount > 1
    ? { scope: "project-detach", autopilotId: input.autopilotId }
    : { scope: "campaign-stop", autopilotId: input.autopilotId };
}

/** SAIHANDOFF XXVI defaults: unlimited supervision until the operator saves a limit. */
export function composerDirectorSupervisionForm(modelId: string): DirectorForm {
  return {
    modelId,
    mode: "UNTIL_CLEAN",
    maxIterations: "3",
    concurrencyMode: "unlimited",
    maxConcurrency: "4",
    maxModelCalls: "",
    unlimitedModelCalls: true,
    costCeiling: "",
    projectModels: {},
    criteria: {},
    onGoalVerifiedComplete: true,
    onTicketCompleted: true,
    onExecutorHandback: true,
    fallbackAllowed: false,
    fallbackModelId: "",
    customPolicy: false,
    customPrompt: "",
  };
}

/** One-shot form: exactly one audit + repair round, then the campaign ends. */
export function composerDirectorOneshotForm(modelId: string): DirectorForm {
  return {
    ...composerDirectorSupervisionForm(modelId),
    mode: "BOUNDED",
    maxIterations: "1",
    unlimitedModelCalls: false,
  };
}

/**
 * §6: restore a saved campaign policy into the form the composer needs.
 * `fallbackModelId` is the composer's model (preferred selection) used only
 * where the saved policy names no model.
 */
export function composerDirectorFormFromSaved(
  kind: "supervision" | "oneshot",
  saved: ZaicodeDirectorConfig,
  fallbackModelId: string,
): DirectorForm {
  const modelId = saved.modelId || fallbackModelId;
  const base = composerDirectorSupervisionForm(modelId);
  // Inherit the operator's previously authorized mission policy verbatim;
  // only the kind-specific objective (horizon vs one bounded round) is set.
  const inherited: DirectorForm = {
    ...base,
    modelId,
    mode: saved.mode,
    maxIterations: saved.budgets.maxIterations !== null ? String(saved.budgets.maxIterations) : base.maxIterations,
    maxConcurrency: String(saved.budgets.maxConcurrency ?? 1),
    maxModelCalls: saved.budgets.maxModelCalls != null ? String(saved.budgets.maxModelCalls) : "",
    unlimitedModelCalls:
      saved.budgets.unlimitedModelCalls ??
      (saved.mode === "UNTIL_CLEAN" && saved.budgets.maxModelCalls == null),
    costCeiling: saved.budgets.costCeiling !== null ? String(saved.budgets.costCeiling) : "",
    fallbackAllowed: saved.modelPolicy.fallback.mode === "fallback",
    fallbackModelId: saved.modelPolicy.fallback.modelId ?? "",
    customPolicy: saved.policy.kind === "custom",
    customPrompt: saved.policy.kind === "custom" ? saved.policy.text : "",
    onGoalVerifiedComplete: saved.triggers.onGoalVerifiedComplete,
    onTicketCompleted: saved.triggers.onTicketCompleted,
    onExecutorHandback: saved.triggers.onExecutorHandback,
  };
  if (kind === "oneshot") {
    // A one-shot is by definition one bounded audit + repair round.
    return { ...inherited, mode: "BOUNDED", maxIterations: "1" };
  }
  return inherited;
}

/**
 * The latest saved Director policy for the composer to inherit (§6), or null
 * when no campaign ever recorded one -- the composer then uses its own safe
 * defaults.
 */
export function latestSavedDirectorConfig(
  campaigns: readonly { directorConfig?: ZaicodeDirectorConfig | null; createdAt: string }[],
): ZaicodeDirectorConfig | null {
  const withConfig = campaigns
    .filter((campaign): campaign is { directorConfig: ZaicodeDirectorConfig; createdAt: string } =>
      Boolean(campaign.directorConfig?.enabled))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return withConfig[0]?.directorConfig ?? null;
}

export function composerDirectorConfig(
  kind: "supervision" | "oneshot",
  modelId: string,
  project: DirectorProject,
  saved?: ZaicodeDirectorConfig | null,
): ZaicodeDirectorConfig {
  if (!saved) {
    const form = kind === "supervision" ? composerDirectorSupervisionForm(modelId) : composerDirectorOneshotForm(modelId);
    return buildDirectorConfig([project], form);
  }
  const config = cloneZaicodeDirectorConfig(saved);
  const criteria = config.projects.find((entry) => entry.workspaceKey === project.workspaceKey)?.acceptanceCriteria ?? "";
  config.enabled = true;
  config.modelId ??= modelId;
  config.projects = [{ ...project, watching: true, acceptanceCriteria: criteria }];
  if (kind === "oneshot") {
    config.mode = "BOUNDED";
    config.budgets.maxIterations = 1;
    config.budgets.unlimitedModelCalls = false;
  }
  return config;
}

/** The top-level start mode/iterations that match the built config. */
export function composerDirectorStartMode(config: ZaicodeDirectorConfig): {
  mode: "UNTIL_CLEAN" | "BOUNDED";
  maxIterations: number | null;
} {
  return {
    mode: config.mode,
    maxIterations: config.mode === "BOUNDED" ? (config.budgets.maxIterations ?? 1) : null,
  };
}
