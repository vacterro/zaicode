// The refusal of the goal/compact commands and the one in-place resume of a goal they share.
import type { SessionGoal } from "@zcode/contracts";
import type { SteerTurnOptions } from "../../app/types.js";
import { continueGoalAfterChange } from "./continue-command.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "./types.js";

/** goal/compact 组的裁决拒绝（gateway 捕获后进 ACK failed，message 透传给客户端）。 */
export class V4GoalCompactRejectedError extends Error {
  constructor(
    readonly reasonCode:
      | "activeTurn"
      | "compactOperationLock"
      | "restoreWarning"
      | "guard.planGoalMutuallyExclusive"
      | "emptyObjective"
      | "guard.goalGenerationTerminal"
      | "guard.goalPausedByOperator",
    message: string,
  ) {
    super(message);
    this.name = "V4GoalCompactRejectedError";
  }
}

/**
 * One compare-and-apply resume of the goal generation the caller decided against, then
 * its continuation. The row changed in between: nothing is written and nothing runs.
 */
export async function resumeGoalInPlace(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  current: SessionGoal,
  params: { foregroundPromotionLeaseId?: string; inputId: string; intent?: SteerTurnOptions["intent"] },
): Promise<void> {
  const target = await record.app.updateTargetStatus("active", undefined, {
    targetID: current.targetID,
    status: current.status,
    updatedAt: current.time.updated,
  });
  if (target?.targetID !== current.targetID || target.status !== "active") {
    throw new V4GoalCompactRejectedError(
      "guard.goalGenerationTerminal",
      "the durable goal changed before resume: resend the command explicitly",
    );
  }
  await continueGoalAfterChange(host, record, {
    foregroundPromotionLeaseId: params.foregroundPromotionLeaseId,
    inputId: params.inputId,
    intent: params.intent,
    reason: "goal_resumed",
  });
}
