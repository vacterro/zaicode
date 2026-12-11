/**
 * Director model binding (T-596 / SRC-439 R003).
 *
 * Translates the Director's model policy into the existing audit batch model
 * policy so the already-tested `resolveAuditAgentForModel` path remains the
 * single model-resolution engine. No new model client and no silent fallback.
 */

import {
  isSelectableDirectorModel,
  type ZaicodeAuditBatchModelPolicy,
  type ZaicodeDirectorConfig,
} from "@zcode/shared";
export { isSelectableDirectorModel } from "@zcode/shared";

export interface DirectorModelResolution {
  modelId: string | null;
  policy: ZaicodeAuditBatchModelPolicy;
  failClosed: boolean;
}

/** Resolve the effective model for one project through the shared audit policy. */
export function resolveDirectorModel(
  config: ZaicodeDirectorConfig,
  workspaceKey: string,
): DirectorModelResolution {
  const override = config.projects.find(
    (project) => project.workspaceKey === workspaceKey && project.watching,
  );
  const selected =
    config.modelPolicy.projectModelIds[workspaceKey] ?? config.modelId ?? null;
  const fallback = config.modelPolicy.fallback;
  const allowFallback = fallback.mode === "fallback" && Boolean(fallback.modelId);
  const selectable = !selected || isSelectableDirectorModel({ id: selected });

  return {
    modelId: selected,
    policy: {
      defaultModel: selected,
      allowFallback,
      fallbackModel: allowFallback ? fallback.modelId : null,
    },
    // A watched project with no resolvable model and no allowed fallback must
    // fail closed; the audit service then refuses instead of substituting one.
    failClosed: !selectable || (Boolean(override) && !selected && !allowFallback),
  };
}

