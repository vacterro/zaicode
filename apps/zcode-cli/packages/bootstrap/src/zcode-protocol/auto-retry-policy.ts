// T-653: the ONE Auto Retry projection, resolved in the process that decides
// when a held queue may run.
//
// The renderer's `zaicodeAutoRetryEnabled` is session override > project
// override > global. The Host must answer the same question with the same
// inputs, so this module consumes the durable snapshot the Host mirrors from
// its settings document (`workspace/updateAutoRetryPolicy`) and returns the
// queue-recovery policy shape the sweep already understands. There is no second
// retry controller here: normal autoDrain delivery is decided before this
// policy is consulted, and a failed-operation retry is never started from it.
import {
  ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY,
  type ZaicodeQueueRecoveryPolicy,
} from "@zcode/shared/zaicode-queue-failure";
import {
  zcodeProtocolMethods,
  zcodeWorkspaceUpdateAutoRetryPolicyParamsSchema,
  type ZCodeAutoRetryPolicySnapshot,
} from "@zcode/shared";
import { parseParams, type ZCodeProtocolAgentServerContext } from "./server-types.js";
import { updateQualityPolicy } from "./quality-policy.js";

/** One case in the server switch for the whole host→CLI policy mirror group. */
export async function updatePolicyMethod(
  context: ZCodeProtocolAgentServerContext,
  method: string,
  rawParams: unknown,
) {
  if (method === zcodeProtocolMethods.workspaceUpdateQualityPolicy) {
    return updateQualityPolicy(context, rawParams);
  }
  return updateAutoRetryPolicy(context, rawParams);
}

export type HostAutoRetryPolicySource = "session" | "project" | "global" | "host-default";

export interface ResolvedHostAutoRetryPolicy {
  deliveryEnabled: boolean;
  intervalSec: number;
  maxAttempts: number;
  source: HostAutoRetryPolicySource;
}

export async function updateAutoRetryPolicy(
  context: ZCodeProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(zcodeWorkspaceUpdateAutoRetryPolicyParamsSchema, rawParams);
  context.appRuntimePreferences.autoRetryPolicy = params.policy;
  context.logger?.info("auto retry policy mirrored from the host", {
    event: "zcode_protocol.auto_retry_policy_synced",
    module: "bootstrap.zcode_protocol",
    projects: Object.keys(params.policy.projects).length,
    sessions: Object.keys(params.policy.sessions).length,
    enabled: params.policy.global.enabled,
  });
  return { workspace: params.workspace, version: 1 as const };
}

/**
 * Resolve the effective answer for one session. A missing snapshot is not an
 * OFF: an older Host that never synced the preference must keep delivering
 * valid queues, so the built-in default applies and the source says so.
 */
export function resolveHostAutoRetryPolicy(input: {
  policy: ZCodeAutoRetryPolicySnapshot | null | undefined;
  projectID?: string | null;
  sessionID?: string | null;
}): ResolvedHostAutoRetryPolicy {
  const policy = input.policy;
  if (!policy) {
    return {
      deliveryEnabled: ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY.deliveryEnabled,
      intervalSec: 60,
      maxAttempts: ZAICODE_QUEUE_RECOVERY_DEFAULT_POLICY.maxDeliveryAttempts,
      source: "host-default",
    };
  }
  const sessionEntry = input.sessionID ? policy.sessions[input.sessionID] : undefined;
  if (sessionEntry) {
    return {
      deliveryEnabled: sessionEntry.enabled,
      intervalSec: policy.global.intervalSec,
      maxAttempts: policy.global.maxAttempts,
      source: "session",
    };
  }
  const projectEntry = input.projectID ? policy.projects[input.projectID] : undefined;
  if (projectEntry) {
    return {
      deliveryEnabled: projectEntry.enabled,
      intervalSec: policy.global.intervalSec,
      maxAttempts: policy.global.maxAttempts,
      source: "project",
    };
  }
  return {
    deliveryEnabled: policy.global.enabled,
    intervalSec: policy.global.intervalSec,
    maxAttempts: policy.global.maxAttempts,
    source: "global",
  };
}

/** The queue-recovery policy for one session, with its source named. */
export function resolveQueueRecoveryPolicyForSession(
  context: Pick<ZCodeProtocolAgentServerContext, "appRuntimePreferences">,
  input: { projectID?: string | null; sessionID?: string | null },
): Partial<ZaicodeQueueRecoveryPolicy> {
  const resolved = resolveHostAutoRetryPolicy({
    policy: context.appRuntimePreferences.autoRetryPolicy,
    projectID: input.projectID,
    sessionID: input.sessionID,
  });
  return {
    deliveryEnabled: resolved.deliveryEnabled,
    maxDeliveryAttempts: resolved.maxAttempts,
    source: `auto-retry:${resolved.source}`,
  };
}
