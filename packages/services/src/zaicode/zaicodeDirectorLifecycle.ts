import {
  zaicodeAuditAutopilotRollUp,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeDirectorLifecycleStage,
} from "@zcode/shared";

/** The operator-facing lifecycle record: what the Director does with a project now. */
export function setDirectorProjectLifecycle(
  project: ZaicodeAuditAutopilotProject,
  stage: ZaicodeDirectorLifecycleStage,
  detail: string,
  at: string,
  extra: { nextAction?: string | null; blockerCode?: string | null } = {},
): void {
  project.directorLifecycle = {
    stage,
    detail,
    updatedAt: at,
    ...(extra.nextAction !== undefined ? { nextAction: extra.nextAction } : {}),
    ...(extra.blockerCode !== undefined ? { blockerCode: extra.blockerCode } : {}),
  };
}

/**
 * T43: the findings are with their executor. Without this the project kept the
 * stage of the audit that had already ended ("Audit iteration 1 is running").
 */
export function noteDirectorWaitsForExecutor(
  project: ZaicodeAuditAutopilotProject,
  detail: string,
  at: string,
): void {
  const now = project.directorLifecycle;
  if (now?.stage === "WAITING_FOR_EXECUTOR" && now.detail === detail) return;
  setDirectorProjectLifecycle(project, "WAITING_FOR_EXECUTOR", detail, at, {
    nextAction: "Review the changed source after the executor hands back",
  });
}

/** Expose why a dispatch gate refused, instead of a generic parked state. */
export function noteDirectorDispatchGate(
  project: ZaicodeAuditAutopilotProject,
  action: string,
  at: string,
): void {
  if (action.includes("WAITING_FOR_AUDIT_SLOT")) {
    setDirectorProjectLifecycle(
      project,
      "QUEUED_FOR_SLOT",
      "No real audit admission is available right now; the scheduler will reconsider this project when capacity permits",
      at,
      { nextAction: "Wait for the next admitted audit slot" },
    );
    return;
  }
  if (action.includes("PROVIDER_COOLDOWN")) {
    setDirectorProjectLifecycle(
      project,
      "WAITING_FOR_EXTERNAL_DEPENDENCY",
      `Provider cooling down: ${action}`,
      at,
      { nextAction: "Retry after the provider's own cooldown" },
    );
    return;
  }
  if (action.includes("WAITING_FOR_EXECUTOR")) {
    setDirectorProjectLifecycle(
      project,
      "WAITING_FOR_EXECUTOR",
      "A bound executor turn must settle before the next audit dispatch",
      at,
      { nextAction: "Reconcile the executor handback on the next tick" },
    );
  }
}

/**
 * T43: corrective handoffs on one source changed nothing. Another review could
 * only repeat itself, so the project rests until those bytes move: the dormant
 * watch reopens it on the first change.
 */
export function parkDirectorNoProgress(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  sourceIdentity: string,
  handoffs: number,
  at: string,
): string {
  const reason = `${handoffs} corrective handoffs on ${sourceIdentity} left the source unchanged`;
  project.state = "NO_PROGRESS";
  project.stop = { by: "no_progress", code: "NO_PROGRESS", reason, at };
  project.directorStopReason = "NO_PROGRESS";
  project.watchedSourceIdentity = sourceIdentity;
  project.lastSourceWatchAt = at;
  setDirectorProjectLifecycle(project, "BLOCKED", reason, at, {
    nextAction: "Change the source, or switch the Director off and on for this project",
    blockerCode: "NO_PROGRESS",
  });
  zaicodeAuditAutopilotRollUp(campaign, at);
  return reason;
}

/**
 * Corrective handoffs the Host cannot deliver: no session takes them. Parked
 * instead of paying for the identical review every tick.
 */
export function parkDirectorUndeliverable(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  reason: string,
  at: string,
): void {
  project.state = "BLOCKED";
  project.stop = { by: "blocked", code: "DIRECTOR_MISSION_BLOCKED", reason, at };
  project.directorStopReason = "DIRECTOR_MISSION_BLOCKED";
  setDirectorProjectLifecycle(project, "BLOCKED", reason, at, {
    nextAction:
      "Restore a deliverable executor session for this source, then switch the Director off and on for this project",
    blockerCode: "DIRECTOR_MISSION_BLOCKED",
  });
  zaicodeAuditAutopilotRollUp(campaign, at);
}

/** Findings are ready and only the operator's permission to repair is missing. */
export function waitForDirectorAuthority(
  campaign: ZaicodeAuditAutopilotCampaign,
  project: ZaicodeAuditAutopilotProject,
  reason: string,
  at: string,
): void {
  project.state = "WAITING_AUTHORIZATION";
  project.directorStopReason = "WAITING_AUTHORIZATION";
  setDirectorProjectLifecycle(project, "AUTHORIZATION_REQUIRED", reason, at, {
    nextAction: "The Director goes on by itself once the permission stands again",
    blockerCode: "AUTHORITY_REQUIRED",
  });
  zaicodeAuditAutopilotRollUp(campaign, at);
}

/** Ask again for every project that waits for permission; no model call is made. */
export async function resumeAuthorizedDirectorProjects(
  campaign: ZaicodeAuditAutopilotCampaign,
  verify: (project: ZaicodeAuditAutopilotProject) => Promise<{ covered: boolean; reason: string }>,
  at: string,
): Promise<string[]> {
  const actions: string[] = [];
  if (!campaign.directorConfig?.enabled) return actions;
  for (const project of campaign.projects) {
    if (project.state !== "WAITING_AUTHORIZATION" || project.autopilotEnabled === false) continue;
    const granted = await verify(project);
    if (!granted.covered) {
      if (project.directorLifecycle?.detail !== granted.reason)
        waitForDirectorAuthority(campaign, project, granted.reason, at);
      continue;
    }
    project.state = "RUNNING";
    project.directorStopReason = null;
    setDirectorProjectLifecycle(project, "INSPECTING_SOURCE", "The permission to repair stands again", at, {
      nextAction: "Deliver the findings that waited for it",
    });
    zaicodeAuditAutopilotRollUp(campaign, at);
    actions.push(`${project.projectName}: the permission to repair stands again; the Director goes on`);
  }
  return actions;
}
