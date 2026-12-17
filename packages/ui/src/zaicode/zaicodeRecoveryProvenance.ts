import type { InputProvenanceClaim } from "@zcode/shared/zcode-protocol-v4";
import type { ZaicodeContinueCommand } from "./zaicodeContinue.js";
import { zaicodeGoalIntentId } from "./zaicodeGoalSupervisor.js";
import { zaicodeCommandForSaipenSwitch } from "./zaicodeSaipenSwitch.js";

/**
 * T49: a recovery that takes a goal up again says it is the runtime's own send. Undeclared,
 * the host read it as the operator's fresh `/goal` and wrote a new goal generation over the
 * one the crash cut: a new id, the budget and the accounting reset.
 *
 * A text continuation stays undeclared: its `cc` belongs to the project's hooks, which the
 * host hands only an operator's submission.
 */
export function zaicodeRecoveryProvenance(
  command: ZaicodeContinueCommand,
  scope: { goalTargetId?: string | undefined; projectKey: string; sessionId: string; producerId: string },
): { inputProvenance?: InputProvenanceClaim } {
  // What the project's handle will really send: with SAIPEN off a `cc` becomes the goal.
  const sent = zaicodeCommandForSaipenSwitch(command, { workspaceKey: scope.projectKey, sessionId: scope.sessionId });
  if (sent.kind !== "goal") return {};
  const intentId = zaicodeGoalIntentId(scope.projectKey, scope.sessionId, sent.objective);
  return {
    inputProvenance: {
      origin: "agent_runtime",
      source: "background_automation",
      ...(scope.goalTargetId ? { recoveryTargetId: scope.goalTargetId } : {}),
      producerId: scope.producerId,
      originalUserIntentId: intentId,
      goalIntentId: intentId,
    },
  };
}
