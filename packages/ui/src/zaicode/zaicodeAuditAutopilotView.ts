import {
  zaicodeAuditAutopilotOpenFindings,
  type ZaicodeAuditAutopilotCampaign,
  type ZaicodeAuditAutopilotMode,
  type ZaicodeAuditAutopilotProject,
  type ZaicodeAuditAutopilotState,
} from "@zcode/shared";

/**
 * How the A3 autopilot reads on screen, as pure functions.
 *
 * The panel must never derive a verdict of its own: "converged", "blocked" and
 * "no progress" are the parent's recorded state, and the only thing this file
 * does is put that state into words. Anything computed here from evidence would
 * be a second opinion the operator could mistake for the engine's.
 */

export const ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL: Record<ZaicodeAuditAutopilotState, string> = {
  RUNNING: "running",
  WAITING_EXECUTOR: "waiting for the SAIPEN executor",
  PAUSED: "paused",
  STOPPED: "stopped",
  CLEAN_VERIFIED: "clean verified",
  NO_PROGRESS: "no progress",
  BLOCKED: "blocked",
};

/**
 * A state that will not move again without the operator.
 *
 * A wait is deliberately NOT in this set: the executor that owns the published
 * findings is expected to move it, and telling the operator to intervene would
 * be exactly the per-audit babysitting the autopilot exists to remove.
 */
export function zaicodeAuditAutopilotNeedsOperator(state: ZaicodeAuditAutopilotState): boolean {
  return state === "BLOCKED" || state === "NO_PROGRESS" || state === "STOPPED";
}

export interface ZaicodeAuditAutopilotRow {
  workspaceKey: string;
  projectName: string;
  state: ZaicodeAuditAutopilotState;
  stateLabel: string;
  /** `iteration 3` or `no iteration yet`. */
  iteration: string;
  /** `1 of 2 clean` — the streak that actually decides convergence. */
  cleanStreak: string;
  openFindings: number;
  /** Why it stopped, verbatim from the parent, or null while it still runs. */
  stopReason: string | null;
  /**
   * What the campaign is waiting on right now, when it is waiting rather than
   * stopped: the published layer another executor owns. Null otherwise, so the
   * panel never shows a wait that is not happening.
   */
  waitingOn: string | null;
  /** True when the operator's next action is the only way forward. */
  needsOperator: boolean;
}

export function zaicodeAuditAutopilotRow(
  project: ZaicodeAuditAutopilotProject,
  required: number,
): ZaicodeAuditAutopilotRow {
  const wait = project.state === "WAITING_EXECUTOR" ? project.executorWait : null;
  return {
    workspaceKey: project.workspaceKey,
    projectName: project.projectName,
    state: project.state,
    stateLabel: ZAICODE_AUDIT_AUTOPILOT_STATE_LABEL[project.state],
    iteration: project.iteration === 0 ? "no iteration yet" : `iteration ${project.iteration}`,
    cleanStreak: `${project.consecutiveClean} of ${required} clean`,
    openFindings: zaicodeAuditAutopilotOpenFindings(project).length,
    stopReason: project.stop?.reason ?? null,
    waitingOn: wait
      ? `${wait.layerRel}${wait.workRef ? ` (${wait.workRef})` : ""}, checked ${wait.checks} time(s)`
      : null,
    needsOperator: zaicodeAuditAutopilotNeedsOperator(project.state),
  };
}

export function zaicodeAuditAutopilotRows(campaign: ZaicodeAuditAutopilotCampaign): ZaicodeAuditAutopilotRow[] {
  return campaign.projects.map((project) =>
    zaicodeAuditAutopilotRow(project, campaign.cleanIterationsRequired),
  );
}

export interface ZaicodeAuditAutopilotGrantSummary {
  /** The projects that actually hold verified authority right now. */
  projects: { projectName: string; authoritySource: string; scope: string }[];
  /** True when any covered project is at a SAIPEN budget checkpoint. */
  checkpointDue: boolean;
}

/**
 * Which projects in this campaign hold verified authority.
 *
 * Reads the per-key map, never a campaign-wide flag: a campaign can be half
 * covered, and saying "authorized" because one project is would tell the
 * operator that repairs are possible where they are not.
 */
export function zaicodeAuditAutopilotGrantSummary(
  campaign: ZaicodeAuditAutopilotCampaign,
): ZaicodeAuditAutopilotGrantSummary | null {
  const projects: ZaicodeAuditAutopilotGrantSummary["projects"] = [];
  let checkpointDue = false;
  for (const project of campaign.projects) {
    const grant = (campaign.grants ?? {})[project.workspaceKey];
    if (!grant) continue;
    projects.push({
      projectName: project.projectName,
      authoritySource: grant.authoritySource,
      scope: grant.scope,
    });
    if (grant.checkpointDue === true) checkpointDue = true;
  }
  return projects.length > 0 ? { projects, checkpointDue } : null;
}

export interface ZaicodeAuditAutopilotStartForm {
  mode: ZaicodeAuditAutopilotMode;
  /** Only meaningful in BOUNDED mode; ignored otherwise. */
  maxIterations: string;
  projects: readonly { workspaceKey: string; workspacePath: string; projectName: string }[];
}

export type ZaicodeAuditAutopilotStartPlan =
  | {
      ok: true;
      mode: ZaicodeAuditAutopilotMode;
      maxIterations: number | null;
      projects: { workspaceKey: string; workspacePath: string; projectName: string }[];
    }
  | { ok: false; reason: string };

/**
 * Validate the operator's Start before anything is sent.
 *
 * An empty project list would create a campaign that can never do anything, and
 * a bounded run with a nonsense bound would either become until-clean or stop
 * after one iteration -- both are decisions the operator did not make, so both
 * are refused here instead of being repaired silently.
 */
export function zaicodeAuditAutopilotStartPlan(
  form: ZaicodeAuditAutopilotStartForm,
): ZaicodeAuditAutopilotStartPlan {
  if (form.projects.length === 0) {
    return { ok: false, reason: "choose at least one project to audit" };
  }
  if (form.mode === "UNTIL_CLEAN") {
    return { ok: true, mode: form.mode, maxIterations: null, projects: [...form.projects] };
  }
  const bound = Number(form.maxIterations.trim());
  if (!Number.isInteger(bound) || bound < 1) {
    return { ok: false, reason: "a bounded run needs a whole number of iterations, at least 1" };
  }
  return { ok: true, mode: form.mode, maxIterations: bound, projects: [...form.projects] };
}

/**
 * Whether the panel should offer the campaign as live. A campaign the operator
 * stopped or that converged is history: it is still readable, but starting it
 * again is a NEW Start, never a resume.
 *
 * A WAITING_EXECUTOR campaign is live even though it dispatches nothing: the
 * operator may still pause or stop it, and the campaign will resume by itself.
 */
export function zaicodeAuditAutopilotIsLive(campaign: ZaicodeAuditAutopilotCampaign): boolean {
  return (
    campaign.state === "RUNNING" ||
    campaign.state === "WAITING_EXECUTOR" ||
    campaign.state === "PAUSED"
  );
}
