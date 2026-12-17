import {
  ZAICODE_AUDIT_AUTOPILOT_GRANT_SCOPES,
  zaicodeAuditAutopilotProject,
  type ZaicodeAuditAutopilotCampaign,
} from "./zaicode-audit-autopilot.js";

/** Authority source of a repair grant the operator gave by switching the Director on. */
export const ZAICODE_DIRECTOR_MISSION_AUTHORITY = "DIRECTOR-ON";

/**
 * The operator action that authorizes this project's Director to repair.
 *
 * DIRECTOR ON is that action: the operator starts a mission that audits,
 * remediates and re-audits. It stands only while the operator keeps it
 * standing, so OFF for the project, Pause, Stop, a revoked mission and a passed
 * deadline each end it. A campaign without a Director mission has none.
 */
export function zaicodeDirectorMissionAuthority(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  at: string | null = null,
): { authorityId: string | null; reason: string } {
  const project = zaicodeAuditAutopilotProject(campaign, workspaceKey);
  const policy = campaign.missionPolicy;
  const refused = (reason: string) => ({ authorityId: null, reason });
  if (!project) return refused("no such project in this campaign");
  if (!campaign.directorConfig?.enabled || !policy?.authorityId) {
    return refused("no Director mission is switched on for this project");
  }
  if (project.autopilotEnabled === false) return refused("the Director is off for this project");
  if (campaign.state === "STOPPED" || campaign.state === "PAUSED") {
    return refused(`the Director campaign is ${campaign.state}`);
  }
  if (policy.revokedAt) return refused("the Director mission is revoked");
  const untilMs = policy.until ? Date.parse(policy.until) : Number.NaN;
  if (at && Number.isFinite(untilMs) && Date.parse(at) >= untilMs) {
    return refused(`the Director mission ended at ${policy.until}`);
  }
  return { authorityId: policy.authorityId, reason: "the operator switched the Director on" };
}

/**
 * Whether the recorded grant covers this project. Purely a read: an absent or
 * unmatched grant covers nothing, and no caller may treat this answer as
 * permission to widen a scope.
 *
 * A SAIPEN grant carries a SCOPE, not a deadline: its standing authority ends
 * by SAIPEN no longer verifying it, which the reader reports as no grant at
 * all. A DIRECTOR-ON grant stands on the mission, so it ends with the mission's
 * own deadline when the caller says what time it is.
 */
export function zaicodeAuditAutopilotGrantCovers(
  campaign: ZaicodeAuditAutopilotCampaign,
  workspaceKey: string,
  at: string | null = null,
): { covered: boolean; reason: string } {
  if (!zaicodeAuditAutopilotProject(campaign, workspaceKey)) {
    return { covered: false, reason: "no such project in this campaign" };
  }
  // Read defensively: this record comes from disk, so `grants` may be absent in
  // a file written before authority became per-project. An absent map means no
  // project is covered, which fails closed instead of throwing inside repair.
  const grant = (campaign.grants ?? {})[workspaceKey];
  if (!grant) return { covered: false, reason: "this campaign recorded no persistent grant" };
  if (!/^goal-[0-9a-f]{16}$/.test(grant.goalIngress)) {
    return { covered: false, reason: "the recorded grant carries no valid goal ingress" };
  }
  if (grant.authoritySource === ZAICODE_DIRECTOR_MISSION_AUTHORITY) {
    // This source is the campaign's own mission, so a record that outlived the
    // mission (or was written into another campaign) covers nothing.
    const mission = zaicodeDirectorMissionAuthority(campaign, workspaceKey, at);
    if (!mission.authorityId) return { covered: false, reason: mission.reason };
  } else if (!/^(?:E|SRC)-0*[1-9][0-9]*$/.test(grant.authoritySource)) {
    return {
      covered: false,
      reason: `the recorded authority source ${grant.authoritySource || "(none)"} is not an event id`,
    };
  }
  if (!(ZAICODE_AUDIT_AUTOPILOT_GRANT_SCOPES as readonly string[]).includes(grant.scope)) {
    // SAIPEN has exactly two grant scopes. Anything else is a value this module
    // does not understand, which cannot be read as permission.
    return {
      covered: false,
      reason: `the recorded grant scope ${grant.scope || "(none)"} is not a SAIPEN grant scope`,
    };
  }
  return { covered: true, reason: `covered by ${grant.authoritySource} (${grant.scope})` };
}
