import type { ZaicodeAuditAutopilotCampaign, ZaicodeDirectorConfig } from "@zcode/shared";
import {
  clampDirectorMaxConcurrency,
  directorConcurrencyMode,
  formatModelPickerValue,
  isSelectableDirectorModel,
  parseModelPickerValue,
  ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION,
  type ZaicodeDirectorConcurrencyMode,
} from "@zcode/shared";
import type { useServices } from "@/hooks/useServices.js";
import type { ZaicodeKnownProject } from "../zaicodeScheduler.js";

export type DirectorProject = { workspaceKey: string; workspacePath: string; projectName: string };
export type DirectorModelChoice = { id: string; label: string };
export type CampaignAction = "pause" | "resume" | "stop" | "archive";

export function newOperationId(): string {
  return `director-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

function projectName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function modelChoicesFrom(
  view: Awaited<ReturnType<ReturnType<typeof useServices>["modelSelectionService"]["getView"]>>,
): DirectorModelChoice[] {
  return view.providers.flatMap((provider) =>
    provider.models.flatMap((model) => {
      const id = `${provider.providerId}/${model.modelId}`;
      const config = model.config as { capabilities?: readonly string[] };
      return isSelectableDirectorModel({ id, capabilities: config.capabilities })
        ? [{ id, label: `${provider.providerName} / ${model.modelId}` }]
        : [];
    }),
  );
}

/**
 * The list entry a stored model value stands for. A stored value may carry the
 * reasoning level it was picked with (`provider/model$max`), which the list has no
 * entry for; compared as text it matched nothing and the field showed "no model"
 * every time the form opened.
 */
export function directorModelChoiceId(models: readonly DirectorModelChoice[], stored: string): string {
  if (!stored || models.some((model) => model.id === stored)) return stored;
  try {
    const { providerId, modelId } = parseModelPickerValue(stored);
    const base = formatModelPickerValue({ providerId, modelId });
    return models.some((model) => model.id === base) ? base : stored;
  } catch {
    return stored;
  }
}

/** Whether two stored model values name the same list entry, whatever reasoning level each carries. */
export function directorSameModel(models: readonly DirectorModelChoice[], left: string, right: string): boolean {
  return Boolean(left && right && directorModelChoiceId(models, left) === directorModelChoiceId(models, right));
}

/** The list for one field: a stored model the list no longer offers stays visible, never a blank field. */
export function directorModelOptions(models: readonly DirectorModelChoice[], stored: string): DirectorModelChoice[] {
  const id = directorModelChoiceId(models, stored);
  return !id || models.some((model) => model.id === id) ? [...models] : [...models, { id, label: id }];
}

export function projectChoicesFrom(
  known: readonly ZaicodeKnownProject[],
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  active: { workspaceKey: string; workspacePath: string },
): DirectorProject[] {
  const choices = new Map<string, DirectorProject>();
  for (const project of known) {
    choices.set(project.key, {
      workspaceKey: project.key,
      workspacePath: project.path,
      projectName: project.name || projectName(project.path),
    });
  }
  for (const campaign of campaigns) {
    for (const project of campaign.projects) {
      if (!choices.has(project.workspaceKey)) {
        choices.set(project.workspaceKey, {
          workspaceKey: project.workspaceKey,
          workspacePath: project.workspacePath,
          projectName: project.projectName,
        });
      }
    }
  }
  if (!choices.has(active.workspaceKey)) {
    choices.set(active.workspaceKey, {
      workspaceKey: active.workspaceKey,
      workspacePath: active.workspacePath,
      projectName: projectName(active.workspacePath),
    });
  }
  return [...choices.values()].sort((left, right) => left.projectName.localeCompare(right.projectName));
}

export function restoreConfig(config: ZaicodeDirectorConfig) {
  return {
    selected: Object.fromEntries(config.projects.map((project) => [project.workspaceKey, project.watching])),
    projectModels: { ...config.modelPolicy.projectModelIds },
    criteria: Object.fromEntries(config.projects.map((project) => [project.workspaceKey, project.acceptanceCriteria])),
    mode: config.mode,
    maxIterations: String(config.budgets.maxIterations ?? 3),
    concurrencyMode: directorConcurrencyMode(config.budgets),
    maxConcurrency: String(clampDirectorMaxConcurrency(config.budgets.maxConcurrency ?? 1)),
    maxModelCalls: config.budgets.maxModelCalls ? String(config.budgets.maxModelCalls) : "",
    unlimitedModelCalls:
      config.budgets.unlimitedModelCalls ??
      (config.mode === "UNTIL_CLEAN" && config.budgets.maxModelCalls == null),
    costCeiling: config.budgets.costCeiling !== null ? String(config.budgets.costCeiling) : "",
    onGoalVerifiedComplete: config.triggers.onGoalVerifiedComplete,
    onTicketCompleted: config.triggers.onTicketCompleted,
    onExecutorHandback: config.triggers.onExecutorHandback,
    modelId: config.modelId ?? "",
    fallbackAllowed: config.modelPolicy.fallback.mode === "fallback",
    fallbackModelId: config.modelPolicy.fallback.modelId ?? "",
    customPolicy: config.policy.kind === "custom",
    customPrompt: config.policy.kind === "custom" ? config.policy.text : "",
  };
}

export type DirectorForm = {
  modelId: string;
  mode: ZaicodeDirectorConfig["mode"];
  maxIterations: string;
  concurrencyMode: ZaicodeDirectorConcurrencyMode;
  maxConcurrency: string;
  maxModelCalls?: string;
  unlimitedModelCalls?: boolean;
  costCeiling?: string;
  projectModels: Record<string, string>;
  criteria: Record<string, string>;
  onGoalVerifiedComplete: boolean;
  onTicketCompleted: boolean;
  onExecutorHandback: boolean;
  fallbackAllowed: boolean;
  fallbackModelId: string;
  customPolicy: boolean;
  customPrompt: string;
};

/**
 * SAIHANDOFF XXVII §3/§4: the concurrency control is one global policy, so its
 * own check is separable from the model-call and cost fields. A CUSTOM limit is
 * a positive safe integer; there is no application ceiling above it.
 */
export function validateDirectorConcurrencyInput(
  concurrencyMode: ZaicodeDirectorConcurrencyMode,
  maxConcurrency: string,
): string | null {
  if (concurrencyMode !== "custom") return null;
  const concurrencyCount = Number(String(maxConcurrency).trim());
  if (!Number.isSafeInteger(concurrencyCount) || concurrencyCount < 1) {
    return "zaicode.director.config.concurrencyInvalid";
  }
  return null;
}

export function validateDirectorBudgets(input: {
  mode: ZaicodeDirectorConfig["mode"];
  maxIterations: string;
  concurrencyMode: ZaicodeDirectorConcurrencyMode;
  maxConcurrency: string;
  maxModelCalls: string;
  unlimitedModelCalls: boolean;
  costCeiling: string;
  customPolicy: boolean;
  customPrompt: string;
}): string | null {
  const boundedCount = Number(input.maxIterations.trim());
  if (input.mode === "BOUNDED" && (!Number.isInteger(boundedCount) || boundedCount < 1)) {
    return "zaicode.director.config.iterationsInvalid";
  }
  // SAIHANDOFF XXVI: only CUSTOM carries a number; unlimited/adaptive do not.
  const concurrencyError = validateDirectorConcurrencyInput(input.concurrencyMode, input.maxConcurrency);
  if (concurrencyError) return concurrencyError;
  // SAIHANDOFF XXVI §6: recursive autonomy is unlimited by default. Unchecking
  // the continuous-loop box means the operator wants an explicit ceiling.
  if (input.mode === "UNTIL_CLEAN" && !input.unlimitedModelCalls && !input.maxModelCalls.trim()) {
    return "zaicode.director.config.modelCallLimitMissing";
  }
  if (
    !input.unlimitedModelCalls &&
    input.maxModelCalls.trim() &&
    (!Number.isInteger(Number(input.maxModelCalls.trim())) || Number(input.maxModelCalls.trim()) < 1)
  ) {
    return "zaicode.director.config.modelCallsInvalid";
  }
  if (
    input.costCeiling.trim() &&
    (!Number.isFinite(Number(input.costCeiling.trim())) || Number(input.costCeiling.trim()) <= 0)
  ) {
    return "zaicode.director.config.costCeilingInvalid";
  }
  if (input.customPolicy && !input.customPrompt.trim()) {
    return "zaicode.director.config.customInstructionsEmpty";
  }
  return null;
}

export function buildDirectorConfig(projects: readonly DirectorProject[], form: DirectorForm): ZaicodeDirectorConfig {
  return {
    enabled: true,
    modelId: form.modelId,
    mode: form.mode,
    policy: form.customPolicy
      ? { kind: "custom", text: form.customPrompt, version: "custom-1" }
      : { kind: "default", version: ZAICODE_DIRECTOR_DEFAULT_POLICY_VERSION },
    modelPolicy: {
      projectModelIds: Object.fromEntries(
        projects.flatMap((project) => form.projectModels[project.workspaceKey]
          ? [[project.workspaceKey, form.projectModels[project.workspaceKey]!]]
          : []),
      ),
      reasoningEffort: null,
      fallback: {
        mode: form.fallbackAllowed && form.fallbackModelId ? "fallback" : "fail_closed",
        modelId: form.fallbackAllowed && form.fallbackModelId ? form.fallbackModelId : null,
      },
    },
    projects: projects.map((project) => ({
      ...project,
      watching: true,
      acceptanceCriteria: form.criteria[project.workspaceKey] ?? "",
    })),
    budgets: {
      auditDepth: "deep",
      concurrencyMode: form.concurrencyMode,
      maxConcurrency: clampDirectorMaxConcurrency(form.maxConcurrency),
      maxIterations: form.mode === "BOUNDED" ? Number(form.maxIterations) : null,
      maxModelCalls: form.unlimitedModelCalls
        ? null
        : form.maxModelCalls?.trim()
          ? Number(form.maxModelCalls.trim())
          : null,
      ...(form.mode === "UNTIL_CLEAN" && form.unlimitedModelCalls
        ? { unlimitedModelCalls: true }
        : {}),
      costCeiling: form.costCeiling?.trim() ? Number(form.costCeiling.trim()) : null,
    },
    triggers: {
      onGoalVerifiedComplete: form.onGoalVerifiedComplete,
      onTicketCompleted: form.onTicketCompleted,
      onExecutorHandback: form.onExecutorHandback,
      manualReaudit: true,
    },
  };
}

export type DirectorModelFields = Pick<DirectorForm, "modelId" | "projectModels" | "fallbackAllowed" | "fallbackModelId">;

/**
 * The model fields after one pick. A fallback that is the primary model is no fallback
 * (its list leaves the primary out, so the field showed blank while the policy kept it),
 * so picking the fallback as the primary drops it.
 */
export function pickDirectorModels(
  models: readonly DirectorModelChoice[],
  current: DirectorModelFields,
  picked: Partial<DirectorModelFields>,
): DirectorModelFields {
  const chosen = { ...current, ...picked };
  return directorSameModel(models, chosen.modelId, chosen.fallbackModelId) ? { ...chosen, fallbackModelId: "" } : chosen;
}

/**
 * The policy to keep once a model is picked: the saved one with only its models
 * changed, or, with none saved yet, the form itself -- null while it is not valid.
 */
export function rememberedDirectorConfig(
  saved: ZaicodeDirectorConfig | null | undefined,
  projects: readonly DirectorProject[],
  form: DirectorForm & { maxModelCalls: string; unlimitedModelCalls: boolean; costCeiling: string },
): ZaicodeDirectorConfig | null {
  if (!saved) return validateDirectorBudgets(form) ? null : buildDirectorConfig(projects, form);
  const fallbackModelId = form.fallbackAllowed ? form.fallbackModelId : "";
  return {
    ...saved,
    modelId: form.modelId || null,
    modelPolicy: {
      ...saved.modelPolicy,
      projectModelIds: Object.fromEntries(Object.entries(form.projectModels).filter(([, id]) => id)),
      fallback: { mode: fallbackModelId ? "fallback" : "fail_closed", modelId: fallbackModelId || null },
    },
  };
}
