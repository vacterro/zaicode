import { zaicodeAuditAutopilotHoldsWorkspace, type ZaicodeAuditAutopilotCampaign } from "@zcode/shared";

/**
 * T-607 / SAIHANDOFF-25 §16: what the sidebar can truthfully say about a
 * Director-watched project. Fixed vocabulary derived strictly from durable
 * Host campaign projections (never fake RUNNING, zero renderer state machine).
 */
export type ZaicodeDirectorWatchingKind =
  | "WATCHING"
  | "AUDITING"
  | "PREPARING_HANDOFF"
  | "FEEDBACK_QUEUED"
  | "EXECUTOR_WORKING"
  | "WAITING_EXECUTOR"
  | "REVIEWING_REPLY"
  | "WAITING_RESOURCE"
  | "WAITING_AUTHORIZATION"
  | "BLOCKED"
  | "PAUSED"
  | "CLEAN_VERIFIED"
  | "EXECUTION_UNCONFIRMED"
  | "NONE";

export interface ZaicodeDirectorWatching {
  kind: ZaicodeDirectorWatchingKind;
  label: string;
  detail: string;
  /** Open audit iterations across every watched project on this row. */
  openAudits: number;
}

export function zaicodeDirectorWatchingFor(
  campaigns: readonly ZaicodeAuditAutopilotCampaign[],
  workspacePath: string,
): ZaicodeDirectorWatching | null {
  const director = campaigns.filter(
    (campaign) =>
      campaign.directorConfig?.enabled &&
      campaign.projects.some((project) => project.workspacePath === workspacePath),
  );
  if (director.length === 0) return null;
  const projects = director.flatMap((campaign) =>
    campaign.projects
      .filter((project) => project.workspacePath === workspacePath)
      .map((project) => ({ campaign, project })),
  );
  // Only campaigns currently holding a workspace represent an active (ON)
  // Director. A campaign whose own state is BLOCKED/STOPPED/NO_PROGRESS/CLEAN
  // does not hold the workspace (Director is OFF), so it must not leave stale
  // DIRECTOR BLOCKED chips hanging in the sidebar.
  const activePairs = projects.filter(
    ({ campaign, project }) =>
      zaicodeAuditAutopilotHoldsWorkspace(campaign.state) && project.state !== "STOPPED",
  );
  if (activePairs.length === 0) return null;

  const openAudits = activePairs.filter(({ project }) => project.campaignId !== null).length;
  if (openAudits > 0) {
    return {
      kind: "AUDITING",
      label: `DIRECTOR ${openAudits} AUDIT${openAudits === 1 ? "" : "S"}`,
      detail: `${openAudits} independent Quick3 audit iteration(s) open on current sources.`,
      openAudits,
    };
  }
  if (activePairs.some(({ project }) => project.state === "PUBLISHING")) {
    return {
      kind: "PREPARING_HANDOFF",
      label: "DIRECTOR HANDOFF",
      detail: "Synthesizing and persisting verified SAIHANDOFF package.",
      openAudits,
    };
  }
  if (activePairs.some(({ project }) => project.state === "RE_AUDITING")) {
    return {
      kind: "REVIEWING_REPLY",
      label: "DIRECTOR REVIEW",
      detail: "Reviewing executor handback and preparing independent re-audit.",
      openAudits,
    };
  }
  if (
    activePairs.some(
      ({ project }) =>
        project.state === "WAITING_EXECUTOR" && Boolean(project.pendingFeedbackRetry && !project.pendingFeedbackRetry.disabled),
    )
  ) {
    return {
      kind: "FEEDBACK_QUEUED",
      label: "DIRECTOR QUEUED",
      detail: "SAIHANDOFF feedback queued for durable delivery retry to executor session.",
      openAudits,
    };
  }
  if (
    activePairs.some(
      ({ project }) =>
        project.state === "WAITING_EXECUTOR" && Boolean(project.lastExecutorSessionId && project.latestHandoffId),
    )
  ) {
    return {
      kind: "EXECUTOR_WORKING",
      label: "EXECUTOR WORKING",
      detail: "SAIHANDOFF handed to executor session; Director will re-audit on completion.",
      openAudits,
    };
  }
  if (activePairs.some(({ project }) => project.state === "WAITING_EXECUTOR")) {
    return {
      kind: "WAITING_EXECUTOR",
      label: "DIRECTOR WAITING",
      detail: "Findings were handed to the executor; the Director re-audits when the source moves.",
      openAudits,
    };
  }
  if (
    activePairs.some(
      ({ project }) =>
        project.directorStopReason === "WAITING_FOR_AUDIT_SLOT" ||
        project.directorStopReason === "MODEL_CALL_LIMIT" ||
        project.directorStopReason === "COST_CEILING",
    )
  ) {
    return {
      kind: "WAITING_RESOURCE",
      label: "DIRECTOR SLOT WAIT",
      detail: "Waiting for an audit slot: the configured concurrency limit or a resource budget is binding.",
      openAudits,
    };
  }
  if (
    activePairs.some(
      ({ campaign, project }) =>
        campaign.state === "WAITING_AUTHORIZATION" || project.state === "WAITING_AUTHORIZATION",
    )
  ) {
    return {
      kind: "WAITING_AUTHORIZATION",
      label: "DIRECTOR AUTH WAIT",
      detail: "Waiting for verified canonical SAIPEN authority before remediation.",
      openAudits,
    };
  }
  if (
    activePairs.some(
      ({ campaign, project }) =>
        campaign.state === "BLOCKED" ||
        project.state === "BLOCKED" ||
        project.state === "NO_PROGRESS",
    )
  ) {
    return {
      kind: "BLOCKED",
      label: "DIRECTOR BLOCKED",
      // T-631: name the way out, not just the symptom. BLOCKED only leaves this
      // state through RUNNING or STOPPED, and the embedded Director console owns
      // both. Without this the operator reads the chip as a permanent hang.
      detail: "Blocked or no progress. Open the AI Director console to Resume this campaign or Stop it.",
      openAudits,
    };
  }
  if (
    activePairs.some(({ campaign, project }) => campaign.state === "PAUSED" || project.state === "PAUSED")
  ) {
    return {
      kind: "PAUSED",
      label: "DIRECTOR PAUSED",
      detail: "Director campaign is paused for this workspace.",
      openAudits,
    };
  }
  if (
    activePairs.some(
      ({ project }) => project.state === "CLEAN_VERIFIED" || project.state === "QUIESCENT",
    )
  ) {
    return {
      kind: "CLEAN_VERIFIED",
      label: "DIRECTOR CLEAN",
      detail: "Verified clean convergence; watching for next eligible goal or completion.",
      openAudits,
    };
  }
  const live = activePairs.some(
    ({ campaign }) => campaign.state === "RUNNING" || campaign.state === "WAITING_EXECUTOR",
  );
  if (!live) return null;

  // Handoff 33 (§5): never conceal initialization, source verification, model
  // unavailability or pending Director consultation behind generic WATCHING.
  const lifecycles = activePairs
    .map(({ project }) => project.directorLifecycle)
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  const modelUnavailable = lifecycles.find((entry) => entry.stage === "MODEL_UNAVAILABLE");
  if (modelUnavailable) {
    return {
      kind: "BLOCKED",
      label: "DIRECTOR MODEL UNAVAILABLE",
      detail: modelUnavailable.detail,
      openAudits,
    };
  }
  const deciding = lifecycles.find((entry) => entry.stage === "REQUESTING_DIRECTOR_DECISION");
  if (deciding) {
    return {
      kind: "REVIEWING_REPLY",
      label: "DIRECTOR DECIDING",
      detail: deciding.detail,
      openAudits,
    };
  }
  const checkingSource = lifecycles.find((entry) => entry.stage === "CHECKING_SOURCE");
  if (checkingSource) {
    return {
      kind: checkingSource.blockerCode ? "BLOCKED" : "AUDITING",
      label: checkingSource.blockerCode ? "DIRECTOR SOURCE CHECK FAILED" : "DIRECTOR CHECKING SOURCE",
      detail: checkingSource.detail,
      openAudits,
    };
  }
  const observing = lifecycles.find((entry) => entry.stage === "OBSERVING_EXECUTOR");
  if (observing) {
    return {
      kind: "EXECUTOR_WORKING",
      label: "DIRECTOR OBSERVING",
      detail: observing.detail,
      openAudits,
    };
  }
  const initializing = lifecycles.find(
    (entry) => entry.stage === "INITIALIZING" || entry.stage === "RESOLVING_SESSION",
  );
  if (initializing) {
    return {
      kind: "WATCHING",
      label: "DIRECTOR INITIALIZING",
      detail: initializing.detail,
      openAudits,
    };
  }
  if (
    activePairs.every(
      ({ project }) =>
        project.iteration === 0 &&
        !project.lastSupervisoryDecision &&
        !project.directorDirectReview &&
        !project.latestHandoffId,
    )
  ) {
    return {
      kind: "WATCHING",
      label: "DIRECTOR INITIALIZING",
      detail: "Campaign admitted; waiting for initial source verification and Director decision.",
      openAudits,
    };
  }
  return {
    kind: "WATCHING",
    label: "DIRECTOR WATCHING",
    detail: "The Director is watching this project; no audit is currently in flight.",
    openAudits,
  };
}
