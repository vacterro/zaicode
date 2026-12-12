// T-650: the durable quality policy, mirrored into the process that owns
// execution. The CLI never invents a level: it stores the operator's snapshot
// and resolves it per task/session/project, so a completion claim can name the
// effective policy it was judged by.
import {
  resolveZaicodeQualityPolicy,
  type ResolvedZaicodeQualityPolicy,
  type ZaicodeQualityPolicySnapshot,
} from "@zcode/shared";
import { zcodeWorkspaceUpdateQualityPolicyParamsSchema } from "@zcode/shared";
import { parseParams, type ZCodeProtocolAgentServerContext } from "./server-types.js";

export async function updateQualityPolicy(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeWorkspaceUpdateQualityPolicyParamsSchema, rawParams);
  context.appRuntimePreferences.qualityPolicy = params.policy;
  if (params.independentReview !== undefined) {
    // T-813: the session lookup below matches by path or by key, so both name it.
    const byWorkspace = { ...context.appRuntimePreferences.independentReviewByWorkspace };
    byWorkspace[params.workspace.workspaceKey] = params.independentReview;
    byWorkspace[params.workspace.workspacePath] = params.independentReview;
    context.appRuntimePreferences.independentReviewByWorkspace = byWorkspace;
  }
  // Q25: propagate live policy changes onto already-resident sessions so active
  // sessions obey the updated policy immediately without waiting for restart.
  for (const record of context.sessions?.values() ?? []) {
    record.app.runtime?.updateConfig?.({
      qualityPolicy: resolveQualityPolicyForSession(context, {
        sessionID: record.app.sessionId,
        projectID: record.workspace.workspaceKey,
        workspacePath: record.workspace.workspacePath,
        taskKey: record.app.sessionId,
      }),
    });
  }
  context.logger?.info("quality policy mirrored from the host", {
    event: "zcode_protocol.quality_policy_synced",
    module: "bootstrap.zcode_protocol",
    level: params.policy?.global.level ?? null,
    budgetHours: params.policy?.global.budgetHours ?? null,
    independentReview: params.independentReview ?? null,
  });
  return { workspace: params.workspace, version: 1 as const };
}

/** The effective policy for one task, with its source and policy identity. */
export function resolveQualityPolicyForSession(
  context: Pick<ZCodeProtocolAgentServerContext, "appRuntimePreferences">,
  input: {
    projectID?: string | null;
    workspacePath?: string | null;
    sessionID?: string | null;
    taskKey?: string | null;
    objective?: string | null;
  },
): ResolvedZaicodeQualityPolicy {
  const policy: ZaicodeQualityPolicySnapshot | null =
    context.appRuntimePreferences.qualityPolicy;
  // Match project override whether keyed by workspacePath (renderer) or CLI projectID.
  const matchedProjectKey =
    (input.workspacePath && policy?.projects[input.workspacePath] ? input.workspacePath : null) ??
    (input.projectID && policy?.projects[input.projectID] ? input.projectID : null) ??
    input.workspacePath ??
    input.projectID ??
    null;
  const resolved = resolveZaicodeQualityPolicy({
    policy,
    projectKey: matchedProjectKey,
    sessionId: input.sessionID ?? null,
    taskKey: input.taskKey ?? input.sessionID ?? null,
    ...(input.objective !== undefined ? { objective: input.objective } : {}),
  });
  // T-813: REV OFF for this workspace drops the independent reviewer.
  const reviewers = context.appRuntimePreferences.independentReviewByWorkspace ?? {};
  const reviewerKey = [input.workspacePath, input.projectID].find(
    (key): key is string => typeof key === "string" && Object.hasOwn(reviewers, key),
  );
  return reviewerKey !== undefined && reviewers[reviewerKey] === false
    ? { ...resolved, independentReview: false }
    : resolved;
}
