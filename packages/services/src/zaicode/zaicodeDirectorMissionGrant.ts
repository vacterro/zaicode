import { createHash } from "node:crypto";
import { ZAICODE_DIRECTOR_MISSION_AUTHORITY } from "@zcode/shared";
import type { ZaicodeAuditAutopilotGrantAnswer } from "./zaicodeAuditAutopilotPorts.js";
import { projectHasSaipen0 } from "./zaicodeSaipenSwitch.js";
import { readSaipenV1 } from "./zaicodeSaipenV1.js";

/**
 * Repair authority on SAIPEN 0.x.
 *
 * SAIPEN 0.x issues no repair grant of its own, so the authority is the
 * operator's own action: switching the Director on (T43: with no reader for it
 * every repair was refused, and the Director reviewed the same source forever).
 * A finding is still evidence and never permission: without a standing mission
 * the answer is a refusal, and a SAIPEN goal the operator paused takes the
 * permission back. A store that cannot be read is not a permission either.
 */
export async function readDirectorMissionGrant(
  workspacePath: string,
  mission: { authorityId: string | null; reason: string } | null | undefined,
  deps: {
    governed?: (workspacePath: string) => boolean;
    read?: typeof readSaipenV1;
  } = {},
): Promise<ZaicodeAuditAutopilotGrantAnswer> {
  const refused = (detail: string): ZaicodeAuditAutopilotGrantAnswer => ({ granted: false, detail });
  if (!mission?.authorityId) {
    return refused(mission?.reason ?? "no Director mission is switched on for this project");
  }
  let goalId = "";
  if ((deps.governed ?? projectHasSaipen0)(workspacePath)) {
    const { snapshot, reason } = await (deps.read ?? readSaipenV1)(workspacePath);
    if (!snapshot) return refused(`the project's SAIPEN state could not be read (${reason ?? "no answer"})`);
    const goal = snapshot.goal;
    if (goal && goal.status !== "done") {
      if (!goal.auto) return refused(`the operator paused the project's SAIPEN goal ${goal.id}`);
      goalId = goal.id;
    }
  }
  const detail = goalId
    ? `the operator switched the Director on; SAIPEN goal ${goalId} is open`
    : "the operator switched the Director on";
  return {
    granted: true,
    grant: {
      authoritySource: ZAICODE_DIRECTOR_MISSION_AUTHORITY,
      scope: "goal_complete",
      // One identity per mission and SAIPEN goal: a corrective handoff written
      // for an earlier goal is not delivered against a new one.
      goalIngress: `goal-${createHash("sha256").update(`${mission.authorityId}\n${goalId}`).digest("hex").slice(0, 16)}`,
      checkpointDue: false,
      detail,
    },
    detail,
  };
}
